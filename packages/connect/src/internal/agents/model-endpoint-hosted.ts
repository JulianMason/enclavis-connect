import { createHash, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { JsonV1 } from "@enclavis/connect-sdk/contracts";
import type { Catalogue } from "../../catalogue/index.js";
import type { ResourceSummaryV1 } from "../../contracts/types.js";
import type { EnclavisAuthorityAdapter } from "../adapters/enclavis/enclavis-authority-adapter.js";
import { RemoteRefusalError } from "../adapters/enclavis/remote-channel.js";
import type { EndpointWitness } from "./canary-witness.js";
import { allowedContentType } from "./egress-guard.js";
import { isWireNumber, isWireObject, isWireText, parseWireObject, type WireObject, type WireValue } from "./wire-value.js";
import { openAttemptMs } from "../upstream/http-request.js";
import { allowStep } from "../control/control-client.js";
import { EndpointRefusal, failure, headers, maximumStreamBytes, send, streamIdleMs, upstreamTimeoutMs, type AuthenticatedPrincipal } from "./model-endpoint-primitives.js";

/** Every Enclavis model the catalogue lists, paged in full. None while the account is not ready. */
export const listHostedModels = async (catalogue: Pick<Catalogue, "search"> | undefined) => {
  if (catalogue === undefined) return { revision: 0, items: [] as const };
  const items: ResourceSummaryV1[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let revision = 0;
  while (items.length < 10_000) {
    const page = await catalogue.search({ resourceKind: "model", ...(cursor === undefined ? {} : { cursor }) });
    if (page.status === "catalogue_changed" || revision !== 0 && page.authorityRevision !== revision) return { revision: page.authorityRevision, items: [] as readonly ResourceSummaryV1[] };
    revision = page.authorityRevision;
    items.push(...page.items.filter((item) => item.address.authorityId === "enclavis"));
    if (page.nextCursor === null || cursors.has(page.nextCursor)) break;
    cursors.add(page.nextCursor); cursor = page.nextCursor;
  }
  return { revision, items };
};

const unreachableModel = "Enclavis could not reach the model. Try again.";
const hostedErrorWords = new Map([
  ["hosted_model_request_invalid", "Enclavis did not accept this request."],
  ["hosted_model_refused", "Enclavis refused this model call."],
  ["hosted_model_rate_limited", "Enclavis is rate limiting this account. Try again soon."],
  ["hosted_model_unavailable", unreachableModel],
  ["hosted_model_dispatch_failed", unreachableModel],
]);
const hostedErrorSaid = (code: string): string => code === "hosted_grant_required" ? `Enclavis waits for your Allow. ${allowStep()}` : hostedErrorWords.get(code) ?? "Enclavis could not finish this model call.";
// Harnesses retry a 403 and most other 4xx, but stop at a 400, so a final hosted refusal reaches them as 400.
const hostedErrorStatus = (status: number, code: string): number => status >= 400 && status < 500 && status !== 429 && (code === "hosted_grant_required" || hostedErrorWords.has(code)) ? 400 : status;
/** The code in an Enclavis {"error": code} body, or nothing when the body is any other shape. */
const hostedErrorCode = (body: Buffer): string | undefined => {
  let error: WireValue | undefined;
  try { error = parseWireObject(JSON.parse(body.toString("utf8")))?.error; } catch { return undefined; }
  return isWireText(error) && /^[a-z0-9_]{1,64}$/.test(error) ? error : undefined;
};

export const createHostedModelRelay = (enclavis: EnclavisAuthorityAdapter | undefined, witness: EndpointWitness | undefined) => {
  const hostedModels = () => listHostedModels(enclavis?.catalogue);
  const hostedModelNamed = async (modelId: string) => {
    const requested = modelId.startsWith("enclavis/") ? modelId.slice("enclavis/".length) : undefined;
    if (requested === undefined) return undefined;
    const page = await hostedModels();
    const item = page.items.find((candidate) => candidate.address.operationKey === requested);
    return item === undefined ? undefined : { item, revision: page.revision };
  };

  const relayHostedModel = async (response: ServerResponse, principal: AuthenticatedPrincipal, requestPath: string, search: string, asked: WireObject, modelId: string, token: string | undefined, idempotencyKey: string, signal: AbortSignal): Promise<void> => {
    if (enclavis === undefined) { send(response, 404, failure("No hosted model of that name.", "unknown_model")); return; }
    // Until Enclavis answers a step of the call, a silent or unreachable line gets the open clock.
    // Once it has, a quiet gap gets the rule other upstreams have. Either ends the wait, as the caller leaving does.
    const ending = new AbortController();
    const ended = new Promise<never>((_resolve, reject) => { ending.signal.addEventListener("abort", () => reject(new Error("Enclavis did not answer in time")), { once: true }); });
    ended.catch(() => undefined);
    const end = (): void => ending.abort();
    let clock = setTimeout(end, openAttemptMs);
    const heard = (quietMs = asked.stream === true ? streamIdleMs : upstreamTimeoutMs): void => { clearTimeout(clock); clock = setTimeout(end, quietMs); };
    if (signal.aborted) end(); else signal.addEventListener("abort", end, { once: true });
    try {
      const hosted = await Promise.race([hostedModelNamed(modelId), ended]);
      if (hosted === undefined) { send(response, 404, failure("No hosted model of that name.", "unknown_model")); return; }
      heard(openAttemptMs);
      const attachmentId = principal.kind === "attachment" ? principal.attachmentId : `grant:${principal.agentId ?? "local"}`;
      const body = JSON.stringify({ ...asked, model: hosted.item.address.operationKey });
      const invocationId = createHash("sha256").update(idempotencyKey.length > 0 ? `${attachmentId}:${idempotencyKey}` : `${attachmentId}:${Date.now()}:${randomBytes(16).toString("hex")}`).digest("hex");
      const inputDigest = createHash("sha256").update(body).digest("hex");
      let started = false;
      let streamedBytes = 0;
      const terminal = await Promise.race([ended, enclavis.streamModel({
        schema: "RemoteAuthorityModelInvocationV1",
        identity: { schema: "RemoteAuthorityInvocationIdentityV1", invocationId, attachmentId, clientRequestId: idempotencyKey.length > 0 ? idempotencyKey : invocationId, resourceAddress: hosted.item.address, catalogueRevision: hosted.revision, inputDigest },
        attachmentGeneration: principal.kind === "attachment" ? principal.generation : 0,
        request: { path: requestPath, search, body },
        stream: asked.stream === true,
      } as unknown as JsonV1, (event) => {
        heard();
        if (!principal.isCurrent()) throw new Error("Hosted model authority ended");
        if (!isWireObject(event) || !isWireText(event.contentBase64)) throw new Error("Hosted model stream event is invalid");
        const bytes = Buffer.from(event.contentBase64, "base64");
        streamedBytes += bytes.byteLength;
        if (streamedBytes > maximumStreamBytes) throw new Error("Hosted model stream exceeded its bound");
        if (!started) { response.writeHead(200, { ...headers, "content-type": asked.stream === true ? "text/event-stream" : "application/json" }); started = true; }
        response.write(bytes);
      }, ending.signal, () => heard()).catch((error: unknown) => {
        if (!(error instanceof RemoteRefusalError)) throw error;
        if (error.code === "hosted_grant_required") throw new EndpointRefusal(hostedErrorStatus(403, error.code), hostedErrorSaid(error.code), error.code, "not_sent");
        const status = error.code === "input_too_large" ? 413 : error.code === "input_busy" ? 503 : 502;
        throw new EndpointRefusal(status, error.message, status === 413 ? "invalid_request" : "upstream_unavailable", "not_sent");
      })]);
      // Only a model answer carries a status. Any other terminal, such as a reconcile that found no answer, is a failure.
      if (!isWireObject(terminal) || !isWireNumber(terminal.status) || !Number.isSafeInteger(terminal.status) || terminal.status < 100 || terminal.status > 599) throw new EndpointRefusal(502, "Enclavis did not finish this request. Ask again.", "upstream_unavailable");
      const status = terminal.status;
      const terminalBody = isWireText(terminal.bodyBase64) ? Buffer.from(terminal.bodyBase64, "base64") : Buffer.alloc(0);
      if (terminalBody.byteLength + streamedBytes > maximumStreamBytes) throw new Error("Hosted model answer exceeded its bound");
      // Enclavis names a failed call with {"error": code}; the harness gets owner words, the code and the status hostedErrorStatus picks.
      const code = !started && status >= 400 ? hostedErrorCode(terminalBody) : undefined;
      if (code !== undefined) { send(response, hostedErrorStatus(status, code), failure(hostedErrorSaid(code), code)); return; }
      if (!started) {
        const contentType = isWireText(terminal.contentType) && allowedContentType(terminal.contentType) !== undefined ? terminal.contentType : "application/json";
        response.writeHead(status, { ...headers, "content-type": contentType, "content-length": terminalBody.byteLength });
      }
      if (terminalBody.byteLength > 0) response.write(terminalBody);
      response.end();
      if (status >= 200 && status < 300) witness?.saw(token, "model", modelId);
    } finally { clearTimeout(clock); signal.removeEventListener("abort", end); }
  };

  return { hostedModels, hostedModelNamed, relayHostedModel };
};
