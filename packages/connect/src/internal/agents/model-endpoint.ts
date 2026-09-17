import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { readConnectionCredential } from "../credentials/connection-secret.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import type { OAuthOperations } from "../credentials/oauth-operations.js";
import { listCatalogueModels, listModelConnections, type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { listCurrentModelRoutes, readDefaultModelRoute } from "../persistence/model-route-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { findLiveAttachment, liveAttachments } from "../persistence/attachment-store.js";
import { resolveCurrentAttachmentCredential } from "./attachment-credentials.js";
import { mayCarryCredential, OutboundTransportError, sendOutbound, type OutboundDispatchState, type OutboundRequest } from "../upstream/http-request.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { InvocationOutcomeV1 } from "../../contracts/types.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { deliverArtifact, issueArtifactTicket, redeemArtifactTicket } from "./artifact-delivery.js";
import { allowedContentType, carriesSecret, createStreamGuard } from "./egress-guard.js";
import type { EndpointWitness } from "./canary-witness.js";
import { answerMcpMessage, mcpProtocolVersion, type McpAnswer } from "./mcp-resource.js";
import { chatRequestToResponses, chatToMessage, chatToMessages, chatToResponse, chatToResponses, completedCodexResponse, createResponsesToChatCompletionsStreamRewriter, hasAdditionalTools, hasResponsesTerminal, lowerOllamaAdditionalTools, messagesToChat, needsChatCompatibility, responsesToChat, responsesToChatCompletions, type ModelConversionFailure, type ModelConversionState, type ModelStreamRewriter } from "./opencode-responses-compat.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireObject, parseWireValue, type WireObject, type WireValue } from "./wire-value.js";
import { createOllamaAdditionalToolsStreamRewriter } from "./ollama-additional-tools.js";
import { chatCompletionToSse, chatToGemini, createGeminiToChatStreamRewriter, geminiToChatCompletion, geminiTokenCount } from "./gemini-native.js";
import { createModelStreamRefusalWatch } from "./model-stream-refusal-watch.js";
import { createIncrementalModelEventParser, normalizeModelRequest } from "./model-contract.js";
import { grantLifetimeMs, type GrantRegister } from "./grants.js";
import { claudeOAuthIdentity, codexUserAgent } from "../upstream/model-probe.js";
import { createMcpOAuthIssuer } from "./mcp-oauth.js";
import { canonicalJson } from "../canonical-json.js";
import { ModelDispatchabilityError, ModelInvocationConflictError, type ModelDeliveryOwnerV1, type ModelOutputObserverV1, type ModelPhysicalResultV1, type ModelUsageV1, type ProviderNoEffectEvidenceV1 } from "../../catalogue/model-delivery.js";
import { currentModelAttempt } from "../persistence/invocation-store.js";
import { externalMcpScopedPath, isExternalMcpAttachment } from "./external-mcp-client.js";

import { EndpointRefusal, asks, toolNamed, refuses, bodyRefuses, providerErrorCode, providerRequestId, retryAfterMs, usageFromBody, usageFromEventValue, mergeUsage, toolPath, maximumRequestBytes, maximumAnswerBytes, maximumStreamBytes, upstreamTimeoutMs, streamIdleMs, grantWatchMs, maximumCallsAtOnce, maximumRequestsAtOnce, credentialReadMs, claudeLocalModelAlias, affinityPattern, hasChatCompletionTerminal, headers, send, sendRaw, sendArtifact, failure, carriedFrom, passShape, bearer, readBody, beforeDeadline, waitForRoom, upstreamUrl, relayedPaths, anthropicDialect, supportsConnectionDialect, subscriptionKind, normalizeCodexSubscriptionRequest, countsTokensOnly, rememberedPort, rememberPort, bindLoopback, type AuthenticatedPrincipal, type ModelEndpoint, type ModelEndpointOptions, type Relay, type RelayAnswer, type UpstreamCallV1 } from "./model-endpoint-primitives.js";
export type { ModelEndpoint, ModelEndpointOptions } from "./model-endpoint-primitives.js";

const requestHeader = (request: IncomingMessage, name: string): string | undefined => {
  const value = request.headers[name];
  return typeof value === "string" && affinityPattern.test(value) ? value : undefined;
};

const invocationOutcomeClass = (outcome: InvocationOutcomeV1): string => outcome.status === "completed"
  ? "completed"
  : outcome.status === "continuation"
    ? `continuation_${outcome.continuationKind}`
    : outcome.status === "effect_unknown"
      ? `effect_unknown_${outcome.reason}`
      : `failed_${outcome.reason}`;

/**
 * OpenCode uses generic session-affinity headers for custom providers such as
 * Connect. Its own Zen service requires the same identity under the native
 * x-opencode-session name, so translate it only for that exact approved
 * upstream. Other agents receive one delivery-local fallback.
 */
const openCodeSessionHeaders = (connection: ModelConnectionRow, request: IncomingMessage, invocationId: string): Readonly<Record<string, string>> => {
  let endpoint: URL;
  try { endpoint = new URL(connection.endpoint); } catch { return {}; }
  const provider = connection.provider.trim().toLowerCase();
  if (!["opencode", "opencode-zen", "opencode-go"].includes(provider)
    || endpoint.protocol !== "https:"
    || endpoint.hostname !== "opencode.ai"
    || !/^\/zen\/(?:go\/)?v1\/?$/.test(endpoint.pathname)) return {};
  const session = requestHeader(request, "x-opencode-session")
    ?? requestHeader(request, "x-session-id")
    ?? requestHeader(request, "x-session-affinity")
    ?? `enclavis-connect-${invocationId}`;
  return { "x-opencode-session": session };
};

const codexFailureStatus = (failure: ModelConversionFailure | undefined): number => {
  const code = failure?.code?.toLowerCase();
  const type = failure?.type.toLowerCase();
  if (code === "rate_limit_exceeded" || code === "insufficient_quota" || type === "rate_limit_error") return 429;
  if (code === "authentication_error" || code === "invalid_api_key" || type === "authentication_error") return 401;
  if (code === "permission_denied" || type === "permission_error") return 403;
  if (code === "invalid_request_error" || type === "invalid_request_error") return 400;
  if (code === "server_error" || code === "overloaded_error" || type === "server_error" || type === "overloaded_error") return 503;
  return 502;
};

const codexFailureEvidence = (connection: ModelConnectionRow, failure: ModelConversionFailure | undefined): ProviderNoEffectEvidenceV1 | undefined => {
  const code = failure?.code;
  if (connection.subscriptionProfile !== "codex_subscription" || connection.endpoint !== "https://chatgpt.com/backend-api/codex" || code === undefined || code.length === 0 || code.length > 64 || !/^[\x21-\x7e]+$/.test(code)) return undefined;
  return { schema: "ProviderNoEffectEvidenceV1", provider: "OpenAI", dialect: "openai_responses", code, source: "structured_error_code" };
};

export const startModelEndpoint = async ({ database, credentials, oauth, grants, catalogue, enclavis, modelDelivery, artifacts, witness, addressFile, isAgentCurrent, observeExternalMcpHandshake }: ModelEndpointOptions): Promise<ModelEndpoint> => {
  /**
   * The owner's own name for each tool source.
   *
   * Read at the moment it is needed, never held, because the owner may connect
   * or end a source between one message and the next, and a held copy would
   * name a source that is gone or miss one that is there.
   */
  const sourceNames = (): ReadonlyMap<string, string> => new Map(listToolConnections(database).map((row) => [row.connectionId, row.label]));

  let origin = "";
  let carrying = 0;
  let reading = 0;
  const mcpOAuth = createMcpOAuthIssuer(database, credentials, () => origin);
  const hostedModels = async () => {
    if (enclavis === undefined) return { revision: 0, items: [] as const };
    const items: import("../../contracts/types.js").ResourceSummaryV1[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let revision = 0;
    while (items.length < 10_000) {
      const page = await enclavis.catalogue.search({ resourceKind: "model", ...(cursor === undefined ? {} : { cursor }) });
      if (page.status === "catalogue_changed" || revision !== 0 && page.authorityRevision !== revision) return { revision: page.authorityRevision, items: [] as readonly import("../../contracts/types.js").ResourceSummaryV1[] };
      revision = page.authorityRevision;
      items.push(...page.items.filter((item) => item.address.authorityId === "enclavis"));
      if (page.nextCursor === null || cursors.has(page.nextCursor)) break;
      cursors.add(page.nextCursor); cursor = page.nextCursor;
    }
    return { revision, items };
  };
  const hostedModelNamed = async (modelId: string) => {
    const requested = modelId.startsWith("enclavis/") ? modelId.slice("enclavis/".length) : undefined;
    if (requested === undefined) return undefined;
    const page = await hostedModels();
    const item = page.items.find((candidate) => candidate.address.operationKey === requested);
    return item === undefined ? undefined : { item, revision: page.revision };
  };

  const relayHostedModel = async (response: ServerResponse, principal: AuthenticatedPrincipal, requestPath: string, search: string, asked: WireObject, modelId: string, token: string | undefined, idempotencyKey: string, signal: AbortSignal): Promise<void> => {
    if (enclavis === undefined) { send(response, 404, failure("No hosted model of that name.", "unknown_model")); return; }
    const hosted = await hostedModelNamed(modelId);
    if (hosted === undefined) { send(response, 404, failure("No hosted model of that name.", "unknown_model")); return; }
    const attachmentId = principal.kind === "attachment" ? principal.attachmentId : `grant:${principal.agentId ?? "local"}`;
    const body = JSON.stringify({ ...asked, model: hosted.item.address.operationKey });
    const invocationId = createHash("sha256").update(idempotencyKey.length > 0 ? `${attachmentId}:${idempotencyKey}` : `${attachmentId}:${Date.now()}:${randomBytes(16).toString("hex")}`).digest("hex");
    const inputDigest = createHash("sha256").update(body).digest("hex");
    let started = false;
    let streamedBytes = 0;
    const terminal = await enclavis.streamModel({
      schema: "RemoteAuthorityModelInvocationV1",
      identity: { schema: "RemoteAuthorityInvocationIdentityV1", invocationId, attachmentId, clientRequestId: idempotencyKey.length > 0 ? idempotencyKey : invocationId, resourceAddress: hosted.item.address, catalogueRevision: hosted.revision, inputDigest },
      attachmentGeneration: principal.kind === "attachment" ? principal.generation : 0,
      request: { path: requestPath, search, body },
      stream: asked.stream === true,
    } as unknown as import("@enclavis/connect-sdk/contracts").JsonV1, (event) => {
      if (!principal.isCurrent()) throw new Error("Hosted model authority ended");
      if (!isWireObject(event) || !isWireText(event.contentBase64)) throw new Error("Hosted model stream event is invalid");
      const bytes = Buffer.from(event.contentBase64, "base64");
      streamedBytes += bytes.byteLength;
      if (streamedBytes > maximumStreamBytes) throw new Error("Hosted model stream exceeded its bound");
      if (!started) { response.writeHead(200, { ...headers, "content-type": asked.stream === true ? "text/event-stream" : "application/json" }); started = true; }
      response.write(bytes);
    }, signal);
    if (!isWireObject(terminal)) throw new Error("Hosted model terminal is invalid");
    const status = isWireNumber(terminal.status) && Number.isSafeInteger(terminal.status) && terminal.status >= 100 && terminal.status <= 599 ? terminal.status : 200;
    const terminalBody = isWireText(terminal.bodyBase64) ? Buffer.from(terminal.bodyBase64, "base64") : Buffer.alloc(0);
    if (terminalBody.byteLength + streamedBytes > maximumStreamBytes) throw new Error("Hosted model answer exceeded its bound");
    if (!started) {
      const contentType = isWireText(terminal.contentType) && allowedContentType(terminal.contentType) !== undefined ? terminal.contentType : "application/json";
      response.writeHead(status, { ...headers, "content-type": contentType, "content-length": terminalBody.byteLength });
    }
    if (terminalBody.byteLength > 0) response.write(terminalBody);
    response.end();
    witness?.saw(token, "model", modelId);
  };

  /** The settled connection that serves this model, and the model's own name. */
  const forward = async (call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, relay?: Relay, bufferedSse = false, assertDispatchable?: () => void): Promise<{ status: number; headers: Readonly<Record<string, string>>; body: string }> => {
    const connection = call.connection;
    if (!supportsConnectionDialect(connection, call.requestPath)) {
      throw new EndpointRefusal(400, "This model connection does not support the requested model dialect.", "unsupported_model_dialect", "not_sent");
    }
    // The pass is read again here, immediately before the owner's key is. A
    // pass that was live when the request arrived may have ended while the
    // request was still being sent, and the key must not be spent on an
    // authority that has already run out.
    const lease = principal.budgetMs;
    if (!principal.isCurrent()) throw new EndpointRefusal(401, "This attachment is no longer current.", "invalid_grant", "not_sent");
    if (lease <= 0) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent");
    const stale = new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent");
    // A locally stalled credential read is not a lapsed agent grant. Keeping
    // those failures distinct means the user is not sent to reattach or sign
    // in when the macOS credential store is the thing that needs attention.
    const credentialUnavailable = new EndpointRefusal(503, "Connect could not read this model's credential in time.", "credential_unavailable", "not_sent");
    const subscriptionUnavailable = new EndpointRefusal(503, "Connect could not refresh this model subscription in time.", "subscription_unavailable", "not_sent");
    if (isOAuthAccountLabel(connection.accountLabel) && connection.credentialLocator !== undefined) {
      if (oauth === undefined) throw new EndpointRefusal(502, "This model subscription cannot be maintained in this Connect runtime, so Connect did not call it.", "subscription_unavailable", "not_sent");
      const maintained = await beforeDeadline(oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator } }), Math.min(credentialReadMs, lease), subscriptionUnavailable);
      if (maintained.status === "unavailable") throw new EndpointRefusal(401, "This model subscription needs you to sign in again before Connect can call it.", "subscription_unavailable", "not_sent");
    }
    const credential = await beforeDeadline(readConnectionCredential(credentials, connection), Math.min(credentialReadMs, lease), credentialUnavailable);
    const secret = credential.secret;
    // Reading the key took time out of the same pass. What is left of it now,
    // not what was left before, is what this call may have.
    const left = principal.kind === "grant" ? grants.remainingMs(token) : principal.budgetMs;
    if (!principal.isCurrent()) throw stale;
    if (left <= 0) throw stale;
    // A key only travels where nothing in between can read it or answer in the
    // upstream's name. On this machine that is loopback; anywhere else it is
    // HTTPS, or the call does not go.
    if (secret !== undefined && !mayCarryCredential(connection.endpoint)) {
      throw new EndpointRefusal(502, "This model address cannot carry your key safely, so Connect did not call it.", "insecure_endpoint", "not_sent");
    }
    // Nothing the upstream says reaches the agent unread. An upstream that
    // echoes the request it received would hand the owner's key straight back
    // through the one place built to keep it.
    const guard = createStreamGuard(secret);
    let fault: string | undefined;
    let streamed = false;
    let upstreamStatus = 0;
    let outboundStarted: OutboundDispatchState = "not_sent";
    let answer;
    // A pass can be given back before it runs out, and an upstream that has
    // gone quiet gives Connect nothing to notice that on. So the pass is read
    // on a clock of its own for as long as the call is out, and a call whose
    // authority has gone ends then, not when the next byte happens to arrive.
    const watch = setInterval(() => { if (!principal.isCurrent() || (principal.kind === "grant" ? grants.remainingMs(token) : principal.budgetMs) <= 0) { fault = "grant"; stop.abort(); } }, grantWatchMs);
    watch.unref();
    try {
      const outboundBase = {
        url: upstreamUrl(connection.endpoint, call.path, call.search),
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: relay === undefined && !bufferedSse ? "application/json" : "text/event-stream",
          // The agent's own named headers go first, so nothing it sends can
          // stand in place of the credential Connect adds.
          ...call.carried,
          ...(secret === undefined ? {} : connection.wireProfile === "gemini_api" ? { "x-goog-api-key": secret, "x-goog-api-client": "enclavis-connect/0.1" } : call.anthropic || connection.wireProfile === "anthropic_api" ? subscriptionKind(connection) === "claude" ? { authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20,extended-cache-ttl-2025-04-11", ...claudeOAuthIdentity, "x-claude-code-session-id": randomBytes(16).toString("hex"), "x-client-request-id": randomBytes(16).toString("hex") } : { "x-api-key": secret, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${secret}` }),
          ...(subscriptionKind(connection) === "codex" ? { ...(credential.accountId === undefined ? {} : { "chatgpt-account-id": credential.accountId }), originator: "codex-tui", "user-agent": codexUserAgent } : {}),
        },
        body: call.body,
        timeoutMs: relay === undefined ? upstreamTimeoutMs : streamIdleMs,
        // Authority bounds duration. No call outlives the pass that began it,
        // however much the upstream keeps sending.
        overallTimeoutMs: Math.max(1, Math.min(relay === undefined ? upstreamTimeoutMs : grantLifetimeMs, left)),
        maximumBytes: relay === undefined ? maximumAnswerBytes : maximumStreamBytes,
        stop: stop.signal,
        incremental: relay === undefined ? undefined : {
          head: (status, upstream) => {
            upstreamStatus = status;
            const requestId = providerRequestId(upstream);
            // Error responses are reported with their status and a generic
            // Connect-owned body. Their MIME is not part of the successful
            // model contract, so it must not decide whether their body is
            // passed through or cause the honest upstream status to be lost.
            if (status < 200 || status > 299) { relay.head(status, "application/json", requestId); return; }
            const type = allowedContentType(upstream["content-type"])
              ?? (upstream["content-type"] === undefined && connection.subscriptionProfile === "codex_subscription" && call.path === "/responses"
                ? "text/event-stream"
                : undefined);
            // Only these two forms are passed on, and only by name. A type the
            // upstream chooses is a type the upstream controls.
            if (type === undefined) {
              relay.head(status, undefined, requestId);
              console.error(JSON.stringify({
                event: "model_upstream_form_refused",
                profile: connection.subscriptionProfile ?? "api_key",
                requestPath: call.requestPath,
                upstreamPath: call.path,
                status,
                contentTypeState: upstream["content-type"] === undefined ? "missing" : "unsupported",
              }));
              fault = "form";
              stop.abort();
              return;
            }
            // An upstream may answer a request to stream with the whole answer
            // at once, and several do. That is a whole answer, not a stream cut
            // short, so the end marker is looked for only when a stream is what
            // arrived. An agent given a broken connection here simply asks
            // again, and again, and never gets an answer at all.
            streamed = type.startsWith("text/event-stream");
            relay.head(status, type, requestId);
          },
          chunk: (bytes) => {
            // The pass is read again with every piece that arrives. A stream
            // admitted on a live pass must not keep spending the owner's key
            // after that pass has gone: a launcher killed part way through an
            // answer ends its agent's authority at that moment, not five
            // minutes later.
            if (!principal.isCurrent() || (principal.kind === "grant" && grants.remainingMs(token) <= 0)) { fault = "grant"; stop.abort(); return true; }
            if (!guard.accepts(bytes)) { fault = "key"; stop.abort(); return true; }
            return relay === undefined ? true : relay.chunk(bytes);
          },
          drain: relay?.drain,
          // An upstream may hold a finished stream open. The answer is whole,
          // so nothing is gained by waiting for a close that may never come.
          // Responses must still deliver its terminal event and [DONE] trailer
          // to the agent before the upstream read is closed.
          done: () => upstreamStatus >= 200 && upstreamStatus <= 299 && (relay?.done?.() ?? guard.complete()),
        },
      } satisfies Omit<OutboundRequest, "complete">;
    const outbound: OutboundRequest = bufferedSse
        ? { ...outboundBase, complete: call.path === "/responses" ? hasResponsesTerminal : hasChatCompletionTerminal }
        : outboundBase;
      assertDispatchable?.();
      outboundStarted = "possibly_sent";
      answer = await sendOutbound(outbound);
    } catch (error) {
      if (fault === "grant") throw new EndpointRefusal(401, "This request's Connect grant ended while the model was answering.", "invalid_grant", outboundStarted);
      if (fault === "key") throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect stopped it.", "upstream_unsafe", outboundStarted);
      if (fault === "form") throw new EndpointRefusal(502, "The model answered in a form Connect does not pass on.", "upstream_unsafe", outboundStarted);
      throw error;
    } finally {
      clearInterval(watch);
    }
    if (relay === undefined) {
      if (carriesSecret(answer.body, secret)) throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect withheld it.", "upstream_unsafe");
      return answer;
    }
    // A stream that stops early and closes tidily reads as a whole answer, so
    // the end has to be said, not merely reached.
    if (streamed && !guard.complete()) throw new EndpointRefusal(502, "The model stopped part way through its answer.", "upstream_incomplete");
    return answer;
  };

  /** Relays a stream progressively while Catalogue captures its durable result. */
  const relayAnswer = async (response: ServerResponse, call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, rewrite?: ModelStreamRewriter, buffer = false, output?: ModelOutputObserverV1, assertDispatchable?: () => void): Promise<RelayAnswer> => {
    // The status the upstream gave, and nothing else, is what this reports. A
    // model that refuses in a tidy stream of events is still a model that
    // refused, and calling that an answer would let Connect tell an owner
    // their agent is working when it is not.
    let given: number | undefined;
    let rejected = false;
    let started = false;
    let contentType: string | undefined;
    let committed = false;
    let malformed = false;
    let doneMarker = false;
    let responseCompleted = false;
    type StreamEventClass = "none" | "response_created" | "output_item_added" | "reasoning_delta" | "output_text_delta" | "refusal_delta" | "function_arguments_delta" | "function_arguments_done" | "output_item_done" | "response_completed" | "response_done" | "response_incomplete" | "response_failed" | "response_error" | "error" | "other";
    let validForwardedEventCount = 0;
    let lastEventClass: StreamEventClass = "none";
    let lastEventContractValid = false;
    let responseDoneObserved = false;
    let explicitFailure: "response_incomplete" | "response_failed" | "response_error" | "error" | undefined;
    let savedProviderRequestId: string | undefined;
    let usage: ModelUsageV1 | undefined;
    const chunks: Buffer[] = [];
    const bodyChunks: Buffer[] = [];
    const framed: Buffer[] = [];
    const converted: Buffer[] = [];
    let eventStream = false;
      const incoming = createIncrementalModelEventParser((event) => {
      if (event.kind === "comment") return;
      if (event.kind === "malformed") { malformed = true; return; }
      if (event.kind === "data" || event.kind === "terminal") {
        const named = event.event ?? (isWireText(event.payload?.type) ? event.payload.type : undefined);
        if (named === "response.done") responseDoneObserved = true;
        const outputIndex = event.payload?.output_index;
        const item = event.payload?.item;
        const responseValue = event.payload?.response;
        lastEventClass = named === "response.created" ? "response_created"
          : named === "response.output_item.added" ? "output_item_added"
            : named === "response.reasoning_summary_text.delta" || named === "response.reasoning_text.delta" ? "reasoning_delta"
              : named === "response.output_text.delta" ? "output_text_delta"
                : named === "response.refusal.delta" ? "refusal_delta"
                  : named === "response.function_call_arguments.delta" ? "function_arguments_delta"
                    : named === "response.function_call_arguments.done" ? "function_arguments_done"
                      : named === "response.output_item.done" ? "output_item_done"
                        : named === "response.completed" ? "response_completed"
                          : named === "response.done" ? "response_done"
                            : named === "response.incomplete" ? "response_incomplete"
                            : named === "response.failed" ? "response_failed"
                              : named === "response.error" ? "response_error"
                                : named === "error" ? "error" : "other";
        lastEventContractValid = named === "response.created" ? isWireObject(responseValue) && isWireText(responseValue.id)
          : named === "response.output_item.added" || named === "response.output_item.done" ? isWireNumber(outputIndex) && isWireObject(item) && isWireText(item.type)
            : named === "response.function_call_arguments.done" ? isWireNumber(outputIndex) && isWireText(event.payload?.arguments)
              : named?.endsWith(".delta") === true ? isWireNumber(outputIndex) && isWireText(event.payload?.delta)
                : named === "response.completed" || named === "response.done" || named === "response.incomplete" || named === "response.failed" ? isWireObject(responseValue)
                  : named === "error" || named === "response.error" ? true
                    : named !== undefined;
      }
      if ((event.kind === "data" || event.kind === "terminal") && event.payload !== undefined) usage = mergeUsage(usage, usageFromEventValue(event.payload));
      if (event.kind === "terminal" && event.event === "response.completed") responseCompleted = true;
      if (event.kind === "data" || event.kind === "terminal") {
        const named = event.event ?? (isWireText(event.payload?.type) ? event.payload.type : undefined);
        if (named === "response.incomplete") explicitFailure = "response_incomplete";
        else if (named === "response.failed") explicitFailure = "response_failed";
        else if (named === "response.error") explicitFailure = "response_error";
        else if (named === "error") explicitFailure = "error";
        else if (event.payload?.error !== undefined) explicitFailure = "error";
        if (event.event === "error" || event.event === "response.incomplete" || event.event === "response.failed" || event.event === "response.error" || event.payload?.error !== undefined) malformed = true;
      }
      if (event.kind === "terminal" && event.event === undefined) doneMarker = true;
      if (!malformed) {
        validForwardedEventCount += 1;
        if (rewrite !== undefined) converted.push(rewrite.pushEvent(event));
        else framed.push(event.raw);
      }
    });
    const write = (bytes: Buffer): boolean => {
      if (bytes.byteLength === 0) return true;
      if (buffer) { chunks.push(bytes); return true; }
      const commit = (): void => {
        if (!committed) {
          response.writeHead(given ?? 200, { "content-type": contentType ?? "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          committed = true;
        }
      };
      if (output === undefined) { commit(); return response.write(bytes); }
      return output.emit(bytes, () => { commit(); return response.write(bytes); });
    };
    let settlementReported = false;
    const reportSettlement = (settlementClass: "response_completed" | "response_incomplete" | "response_failed" | "response_error" | "error" | "malformed_frame" | "upstream_eof_incomplete" | "transport_error" | "downstream_closed" | "guard_refusal" | "authority_expired" | "unexpected"): void => {
      if (settlementReported) return;
      settlementReported = true;
      console.error(JSON.stringify({
        event: "model_stream_settlement",
        settlementClass,
        outputStarted: started,
        responseHeadObserved: given !== undefined,
        responseCompletedObserved: responseCompleted,
        doneMarkerObserved: doneMarker,
        downstreamClosed: response.destroyed,
        validForwardedEventCount,
        responseDoneObserved,
        lastEventClass,
        lastEventContractValid,
      }));
    };
    try {
      const answer = await forward(call, token, principal, stop, {
        head: (status, upstreamContentType, providerRequestId) => {
          given = status;
          savedProviderRequestId = providerRequestId;
          rejected = status < 200 || status > 299;
          if (rejected) return;
          if (upstreamContentType === undefined) return;
          contentType = upstreamContentType;
          eventStream = upstreamContentType.startsWith("text/event-stream");
        },
        chunk: (bytes) => {
          if (rejected) return true;
          const outgoingParts: Buffer[] = [];
          const sse = contentType?.startsWith("text/event-stream") === true;
          if (sse) {
            incoming.push(bytes);
            if (malformed) { stop.abort(); return true; }
            // The shared parser frames input; compatibility conversion owns its
            // own conversion state and receives only complete frames.
            outgoingParts.push(...converted.splice(0));
            // Native relay uses the framed bytes captured by the parser. The
            // parser callback does not retain a second output queue, so native
            // streams continue to use the original bytes only when the chunk is
            // already a complete frame; partial frames wait for conversion.
            if (rewrite === undefined) outgoingParts.push(...framed.splice(0));
          } else {
            bodyChunks.push(bytes);
            return true;
          }
          const outgoing = Buffer.concat(outgoingParts);
          // A partial SSE record is intentionally held until its delimiter
          // arrives. That consumes no downstream capacity, so it must not
          // tell the upstream to pause waiting for a drain event that cannot
          // happen before this very record is completed.
          if (outgoing.byteLength === 0) return true;
          const accepted = write(outgoing);
          started = true;
          return accepted;
        },
        drain: () => waitForRoom(response),
          done: () => call.path === "/responses" || call.path === "/responses/compact" ? responseCompleted && doneMarker : rewrite?.done() ?? doneMarker,
      }, buffer, assertDispatchable);
      if (rejected) {
        if (output === undefined) send(response, given ?? 502, failure("The model upstream rejected the request.", "upstream_rejected"));
        return { status: given, outputStarted: started, completed: false, body: Buffer.from(answer.body), providerRequestId: savedProviderRequestId ?? providerRequestId(answer.headers), usage: mergeUsage(usage, usageFromBody(answer.body)), retryAfterMs: retryAfterMs(answer.headers) };
      }
      incoming.finish();
      if (malformed) {
        reportSettlement(explicitFailure ?? "malformed_frame");
        return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
      }
      if (!eventStream && bodyChunks.length > 0) {
        const body = Buffer.concat(bodyChunks);
        if (bodyRefuses(body.toString("utf8"))) return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
        const outgoing = rewrite === undefined ? body : rewrite.push(body);
        if (outgoing.byteLength > 0) {
          const accepted = write(outgoing);
          started = true;
          if (!accepted) await waitForRoom(response);
        }
      }
      if (rewrite === undefined && framed.length > 0) {
        const accepted = write(Buffer.concat(framed.splice(0)));
        started = true;
        if (!accepted) await waitForRoom(response);
      }
      const final = rewrite?.finish();
      if (final !== undefined && final.byteLength > 0) {
        if (buffer) chunks.push(final);
        else {
          const accepted = write(final);
          started = true;
          if (!accepted) await waitForRoom(response);
        }
      }
      if (!buffer && output !== undefined) output.finishStream(contentType ?? "text/event-stream");
      if ((call.path === "/responses" || call.path === "/responses/compact") && (explicitFailure !== undefined || !responseCompleted)) reportSettlement(explicitFailure ?? "upstream_eof_incomplete");
      const completed: RelayAnswer = { status: given, outputStarted: started, completed: true, providerRequestId: savedProviderRequestId ?? providerRequestId(answer.headers), usage, retryAfterMs: retryAfterMs(answer.headers) };
      if (buffer) {
        completed.body = Buffer.concat(chunks);
        completed.contentType = contentType;
      }
      return completed;
    } catch (error) {
      // Preserve failures proven before dispatch for Catalogue's bounded
      // retry grammar. Once output has started, or once the request may have
      // left Connect, the outer transport maps the error to effect_unknown.
      if (!started && (error instanceof OutboundTransportError && error.dispatch === "not_sent" || error instanceof ModelDispatchabilityError || error instanceof EndpointRefusal && error.dispatch === "not_sent")) throw error;
      const settlementClass = explicitFailure
        ?? (malformed ? "malformed_frame"
          : error instanceof EndpointRefusal && error.kind === "upstream_incomplete" ? "upstream_eof_incomplete"
            : error instanceof EndpointRefusal && error.kind === "invalid_grant" ? "authority_expired"
              : error instanceof EndpointRefusal && error.kind === "upstream_unsafe" ? "guard_refusal"
                : response.destroyed ? "downstream_closed"
                  : error instanceof OutboundTransportError ? "transport_error"
                    : "unexpected");
      reportSettlement(settlementClass);
      if (started && !buffer) response.destroy();
      else if (output === undefined && error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind));
      else if (output === undefined) send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
      return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
    }
  };

  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, async (request, response) => {
    // Counted here, before a single byte of the body is read. A caller who
    // opens more requests than this endpoint will serve is told so straight
    // away rather than after Connect has held a megabyte for each of them.
    if (reading >= maximumRequestsAtOnce) { send(response, 503, failure("Connect is reading as many requests as it can. Ask again in a moment.", "too_many_calls")); return; }
    reading += 1;
    let requestFinished = false;
    let responseFinished = false;
    const releaseReading = (): void => { if (requestFinished && responseFinished) reading -= 1; };
    const finishRequest = (): void => { if (!requestFinished) { requestFinished = true; releaseReading(); } };
    request.once("end", finishRequest);
    request.once("error", finishRequest);
    request.once("close", finishRequest);
    response.once("close", () => { responseFinished = true; releaseReading(); });
    void (async () => {
      // Only the address this endpoint listens on may reach it. A page in a
      // browser that resolves some other name to this port is not this endpoint.
      if (request.headers.host !== new URL(origin).host) { send(response, 400, failure("This is not the address Connect serves.", "invalid_host")); return; }
      const askedUrl = new URL(request.url ?? "/", origin);
      const path = askedUrl.pathname;
      const scopedToolkitMatch = /^\/mcp\/toolkits\/([A-Za-z0-9_-]{1,128})$/.exec(path);
      const scopedToolkitId = scopedToolkitMatch?.[1];
      const isMcpRequest = path === toolPath || scopedToolkitId !== undefined;

      if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
        const issued = mcpOAuth.protectedResource(); send(response, issued.status, issued.body); return;
      }
      if (path === "/.well-known/oauth-authorization-server") {
        const issued = mcpOAuth.metadata(); send(response, issued.status, issued.body); return;
      }
      if (path === "/oauth/authorize" && request.method === "GET") {
        let issued; try { issued = await mcpOAuth.authorize(askedUrl); } catch { send(response, 503, { error: "temporarily_unavailable" }); return; }
        if (issued.redirect !== undefined) { response.writeHead(issued.status, { location: issued.redirect, "cache-control": "no-store" }); response.end(); }
        else send(response, issued.status, issued.body);
        return;
      }
      if (path === "/oauth/token" && request.method === "POST") {
        let raw: string; try { raw = await readBody(request); } catch { send(response, 400, { error: "invalid_request" }); return; }
        let issued; try { issued = await mcpOAuth.token(raw); } catch { send(response, 503, { error: "temporarily_unavailable" }); return; }
        send(response, issued.status, issued.body); return;
      }

      // Claude Code checks an Anthropic gateway with this unauthenticated HEAD
      // before it asks its configured key helper for a model request. It is a
      // liveness response only: no state, catalogue, or credential is exposed.
      if (path === "/api/hello" && request.method === "HEAD") {
        response.writeHead(200, { "content-length": 0 });
        response.end();
        return;
      }

      const ticketedArtifact = /^\/artifacts\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})$/.exec(path);
      if (ticketedArtifact !== null && request.method === "GET") {
        if (!redeemArtifactTicket(ticketedArtifact[2], ticketedArtifact[1], (grant) => grants.holds(grant), artifacts)) { send(response, 401, failure("This artifact link is invalid or expired.", "invalid_grant")); return; }
        deliverArtifact(response, artifacts, ticketedArtifact[1]);
        return;
      }
      const token = bearer(request);
      const watchedStagingCredential = token !== undefined && witness !== undefined && typeof (witness as { isWatched?: unknown }).isWatched === "function" && (witness as import("./canary-witness.js").CanaryWitness).isWatched(token);
      let attachment = token === undefined ? undefined : await resolveCurrentAttachmentCredential(database, credentials, token, () => liveAttachments(database), true);
      if (attachment?.lifecycleState === "staging" && !isExternalMcpAttachment(attachment) && !watchedStagingCredential) attachment = undefined;
      // A settled attachment must still point at this endpoint. A staging
      // attachment is different: its exact credential is admitted only while
      // the canary witness watches it, so the current-route probe must not
      // veto the canary before the agent can prove that route.
      if (attachment?.lifecycleState === "attached" && !(await isAgentCurrent(attachment.agentId))) {
        send(response, 401, failure("This attachment no longer reaches the current Connect endpoint.", "invalid_grant"));
        return;
      }
      if (attachment !== undefined && isExternalMcpAttachment(attachment)) {
        if (!isMcpRequest || scopedToolkitId !== attachment.toolkitId || path !== externalMcpScopedPath(attachment.toolkitId)) {
          send(response, 403, failure("This external client credential is valid only at its Toolkit-scoped MCP address.", "invalid_scope"));
          return;
        }
      } else if (scopedToolkitId !== undefined) {
        send(response, 403, failure("This Toolkit-scoped MCP address requires its external client attachment.", "invalid_scope"));
        return;
      }
      const principal: AuthenticatedPrincipal | undefined = attachment === undefined
          ? (grants.holds(token) ? { kind: "grant", agentId: grants.ownerOf(token), budgetMs: grants.remainingMs(token), isCurrent: () => grants.holds(token) } : undefined)
        : { kind: "attachment", agentId: attachment.agentId, attachmentId: attachment.attachmentId, generation: attachment.generation, budgetMs: 120_000, isCurrent: () => liveAttachments(database).some((row) => row.attachmentId === attachment.attachmentId && row.generation === attachment.generation && (row.lifecycleState === "attached" || row.lifecycleState === "staging")) };
      if (principal === undefined) {
        if (token !== undefined && witness !== undefined && typeof (witness as { isWatched?: unknown }).isWatched === "function" && (witness as import("./canary-witness.js").CanaryWitness).isWatched(token)) console.error(JSON.stringify({ event: "agent_canary_mcp_stage", agentId: "unknown", canaryStage: "authentication", authenticated: false, answered: false, failureClass: "invalid_grant" }));
        // A tool client is told where to ask, in the words its protocol uses.
        const advertise = isMcpRequest ? { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } : {};
        const body = JSON.stringify(failure("This request carried no live Connect grant.", "invalid_grant"));
        response.writeHead(401, { ...headers, ...advertise, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      const artifact = /^\/artifacts\/([0-9a-f-]{36})$/.exec(path);
      if (artifact !== null && request.method === "GET") {
        deliverArtifact(response, artifacts, artifact[1]);
        return;
      }

      if (isMcpRequest && request.method === "POST") {
        let message: unknown;
        try { message = JSON.parse(await readBody(request)) as unknown; }
        catch { send(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Connect could not read that message." } }); return; }
        // The pass is read again now the body is here. A request may be sent
        // slowly enough that the pass it arrived with has since ended, and work
        // done after that is work nobody authorized.
        if (!principal.isCurrent()) { send(response, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "This request's Connect authority ended before its message arrived." } }); return; }
        if (attachment?.lifecycleState === "staging" && isExternalMcpAttachment(attachment)
          && !asks(message, "initialize") && !asks(message, "notifications/initialized") && !asks(message, "tools/list")) {
          const errorId = typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null;
          send(response, 403, { jsonrpc: "2.0", id: errorId, error: { code: -32003, message: "Complete this external MCP attachment's initialization and tools/list handshake before calling tools." } });
          return;
        }
        // A tool call holds a socket to the source while it runs, exactly as a
        // model call does, so the same bound answers both.
        if (carrying >= maximumCallsAtOnce) { send(response, 503, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect is carrying as many calls as it can. Ask again in a moment." } }); return; }
        carrying += 1;
        let answer: McpAnswer;
        let completedInvocation = false;
        let invocationOutcome: string | undefined;
        try {
          // Every agent at this address is one caller for now. Telling them
          // apart is the attachment's job, and no part of a pass belongs in a
          // call's stored identity. What is left of that pass is the time the
          // call has: authority ends when the pass does.
          const agentId = principal.agentId;
        const currentAttachment = principal.kind === "attachment" ? attachment : (agentId === undefined ? undefined : findLiveAttachment(database, agentId));
          if (principal.kind === "attachment" && currentAttachment?.credentialToolKey !== "invoke") { send(response, 403, { jsonrpc: "2.0", id: null, error: { code: -32003, message: "This attachment is not authorised for MCP tools." } }); return; }
          // The grant owner is the endpoint's authenticated agent identity. Use
          // its current durable attachment for Toolkit policy resolution; the
          // old literal was only a pre-Toolkit compatibility fallback.
          answer = await answerMcpMessage(catalogue, sourceNames(), currentAttachment?.attachmentId ?? "local-agent", message, principal.budgetMs, (artifactId) => { const ticket = token === undefined ? undefined : issueArtifactTicket(artifacts, artifactId, token, principal.budgetMs); return ticket === undefined ? `${origin}/artifacts/${artifactId}` : `${origin}/artifacts/${artifactId}/${ticket}`; }, artifacts, () => { completedInvocation = true; }, (outcome) => { invocationOutcome = invocationOutcomeClass(outcome); });
        } catch {
          // A malformed source result or a local implementation fault must not
          // tear down the HTTP request.  Agents receive one valid JSON-RPC
          // internal error and can safely decide whether to retry.
          const errorId = typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null;
          answer = { status: 200, value: { jsonrpc: "2.0", id: errorId, error: { code: -32603, message: "Connect could not complete this tool operation." } } };
        } finally {
          carrying -= 1;
        }
        // A listing proves only that the agent can reach Connect and discover
        // the catalogue. It must never satisfy the attachment tool canary:
        // that claim means this exact tool actually ran upstream.
        const answered = answer.status >= 200 && answer.status <= 299 && !refuses(answer.value);
        const calledTool = asks(message, "tools/call") ? toolNamed(message) : undefined;
        if (attachment?.lifecycleState === "staging") {
          // SAFETY: MCP answers are locally constructed JSON values; the tag check establishes the wire-object representation used below.
          const answerValue = Object.prototype.toString.call(answer.value) === "[object Object]" ? answer.value as WireObject : undefined;
          const resultValue = isWireObject(answerValue?.result) ? answerValue.result : undefined;
          const tools = isWireArray(resultValue?.tools) ? resultValue.tools : [];
          const canaryStage = asks(message, "initialize") ? "initialize" : asks(message, "tools/list") ? "tools_list" : asks(message, "tools/call") ? "tools_call" : "other";
          const advertisedInvoke = canaryStage === "tools_list" && tools.some((tool) => isWireObject(tool) && tool.name === "invoke");
          const failureClass = canaryStage !== "tools_call" ? answered ? "none" : "refused" : completedInvocation ? "none" : answered ? "incomplete" : "refused";
          console.error(JSON.stringify({ event: "agent_canary_mcp_stage", agentId: attachment.agentId, canaryStage, authenticated: true, answered, advertisedInvoke, toolName: calledTool, completedInvocation, responseStatus: answer.status, failureClass, invocationOutcome }));
          const externalStage = canaryStage === "initialize" && answered ? "initialize" : canaryStage === "tools_list" && answered && advertisedInvoke ? "tools_list" : undefined;
          if (externalStage !== undefined && isExternalMcpAttachment(attachment) && observeExternalMcpHandshake !== undefined) {
            try { await observeExternalMcpHandshake(attachment.attachmentId, attachment.generation, externalStage); }
            catch { console.error(JSON.stringify({ event: "external_mcp_handshake_settlement_failed", generation: attachment.generation, stage: externalStage })); }
          }
        }
        if (answered && completedInvocation && calledTool === "invoke") witness?.saw(token, "tool", calledTool);
        if (answer.value === undefined) { response.writeHead(202, { ...headers, "mcp-protocol-version": mcpProtocolVersion, "content-length": 0 }); response.end(); return; }
        const body = JSON.stringify(answer.value);
        response.writeHead(answer.status, { ...headers, "mcp-protocol-version": mcpProtocolVersion, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      // Every answer here comes back on the call that asked for it. A client
      // that opens a stream to wait for messages Connect never sends is told
      // so, in the words its protocol uses, rather than told there is nothing
      // at this address.
      if (isMcpRequest && (request.method === "GET" || request.method === "DELETE")) {
        const body = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect answers on the request that asked. It holds no stream open." } });
        response.writeHead(405, { ...headers, allow: "POST", "mcp-protocol-version": mcpProtocolVersion, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      const requestedModel = /^\/(?:v1\/)?models\/([^/]+)$/.exec(path);
      if (requestedModel !== null && request.method === "GET") {
        let modelId: string;
        try { modelId = decodeURIComponent(requestedModel[1]); } catch { send(response, 404, failure("That model is not available through Connect.", "unknown_model")); return; }
        const hosted = await hostedModelNamed(modelId);
        if (hosted !== undefined) { send(response, 200, { id: modelId, object: "model", owned_by: "enclavis", name: hosted.item.label }); return; }
        const model = listCatalogueModels(database).find((entry) => entry.operationKey === modelId);
        if (model === undefined) { send(response, 404, failure("That model is not available through Connect.", "unknown_model")); return; }
        send(response, 200, { id: model.operationKey, object: "model", owned_by: "enclavis-connect", name: model.operationKey });
        return;
      }

      if (path === "/v1/models" && request.method === "GET") {
        // Native Codex accepts the OpenAI list envelope, but its provider
        // catalogue uses a compact model card. These are presentation defaults
        // for Connect's existing operation keys; they do not change upstream
        // routing or advertise a second model identity.
        const reasoningLevels = [
          { effort: "low", description: "Faster responses with lighter reasoning." },
          { effort: "medium", description: "Balanced speed and reasoning." },
          { effort: "high", description: "More reasoning for complex work." },
        ];
        const codexCardDefaults = {
          apply_patch_tool_type: "freeform",
          web_search_tool_type: "text_and_image",
          supports_image_detail_original: false,
          tool_mode: "conductor_only",
          multi_agent_version: "v1",
          include_skills_usage_instructions: false,
          auto_review_model_override: null,
          auto_compact_token_limit: null,
          comp_hash: "connect",
          base_instructions: "You are Codex operating through Enclavis Connect.",
          availability_nux: null,
          upgrade: null,
          experimental_supported_tools: [],
          available_in_plans: [],
          default_service_tier: null,
          additional_speed_tiers: [],
        };
        const hosted = await hostedModels();
        const modelRows = [
          ...listCatalogueModels(database).map((row) => ({ id: row.operationKey, label: row.operationKey, owner: "enclavis-connect" })),
          ...hosted.items.map((item) => ({ id: `enclavis/${item.address.operationKey}`, label: item.label, owner: "enclavis" })),
        ];
        const models = modelRows.map((row, priority) => ({
          ...codexCardDefaults,
          id: row.id,
          slug: row.id,
          object: "model",
          owned_by: row.owner,
          display_name: row.label,
          description: "Available through Enclavis Connect.",
          default_reasoning_level: "medium",
          supported_reasoning_levels: reasoningLevels,
          service_tiers: [],
          prefer_websockets: false,
          support_verbosity: true,
          default_verbosity: "low",
          input_modalities: ["text"],
          truncation_policy: { mode: "tokens", limit: 10_000 },
          supports_parallel_tool_calls: true,
          use_responses_lite: false,
          context_window: 272_000,
          max_context_window: 272_000,
          reasoning_summary_format: "experimental",
          default_reasoning_summary: "none",
          shell_type: "shell_command",
          visibility: "list",
          minimal_client_version: "0.124.0",
          supported_in_api: true,
          supports_search_tool: false,
          supports_reasoning_summary_parameter: true,
          supports_reasoning_summaries: true,
          priority: priority + 1,
        }));
        // Codex reads its catalogue from `models`; OpenAI-compatible clients
        // read `data`. Both name the same immutable local catalogue.
        send(response, 200, { object: "list", data: models, models });
        return;
      }

      const upstreamPath = relayedPaths[path];
      if (upstreamPath !== undefined && request.method === "POST") {
        let raw: string;
        try { raw = await readBody(request); }
        catch (error) { if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind)); else send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        let asked: ReturnType<typeof parseWireObject>;
        try { asked = parseWireObject(JSON.parse(raw)); }
        catch { send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        if (asked === undefined) { send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        const normalized = normalizeModelRequest(path, asked);
        if (normalized === undefined) { send(response, 400, failure("Name the model to use.", "invalid_request")); return; }
        const counted = countsTokensOnly(path);
        const affinityHeader = request.headers["x-enclavis-affinity-key"];
        const affinityKey = affinityHeader === undefined ? undefined : Array.isArray(affinityHeader) ? undefined : affinityPattern.test(affinityHeader) && principal.kind === "attachment" ? affinityHeader : undefined;
        if (affinityHeader !== undefined && affinityKey === undefined) { send(response, 400, failure("The affinity key is invalid.", "invalid_request")); return; }
        // Pi selects a custom provider as `provider/model`, but OpenAI wire
        // requests must name the model that Connect catalogued.  The provider
        // prefix is Connect-owned and has no upstream meaning.
        const requestedModel = normalized.model;
        const routedModel = requestedModel.startsWith("enclavis-connect/") ? requestedModel.slice("enclavis-connect/".length) : requestedModel;
        const model = requestedModel === claudeLocalModelAlias && principal.agentId === "claude-code" && principal.kind === "attachment"
          ? attachment?.credentialModelKey ?? requestedModel
          : routedModel;
        if (model === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        if (model.startsWith("enclavis/")) {
          if (counted) { send(response, 400, failure("Hosted token counting is not available through this contract.", "unsupported_model_dialect")); return; }
          if (carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
          const idempotencyKeyHeader = request.headers["idempotency-key"];
          const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
          const stop = new AbortController();
          const halt = (): void => { if (!response.writableEnded) stop.abort(); };
          response.once("close", halt);
          carrying += 1;
          try { await relayHostedModel(response, principal, path, askedUrl.search, asked, model, token, idempotencyKey, stop.signal); }
          catch { if (!response.headersSent) send(response, 502, failure("The hosted model did not answer.", "upstream_unavailable")); else if (!response.writableEnded) response.destroy(); }
          finally { response.off("close", halt); carrying -= 1; }
          return;
        }
        const connection = countsTokensOnly(path) ? (() => {
          const offeredModels = listCatalogueModels(database).filter((row) => row.operationKey === model);
          const legacyRoute = readDefaultModelRoute(database);
          const offered = legacyRoute === undefined
            ? (offeredModels.length === 1 ? offeredModels[0] : undefined)
            : offeredModels.find((row) => row.connectionId === legacyRoute.connectionId && row.connectionGeneration === legacyRoute.connectionGeneration) ?? (offeredModels.length === 1 ? offeredModels[0] : undefined);
          return offered === undefined ? undefined : listModelConnections(database).find((row) => row.connectionId === offered.connectionId && row.generation === offered.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
        })() : undefined;
        const route = listCurrentModelRoutes(database).find((candidate) => candidate.modelId === model);
        if (route === undefined && connection === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        if (model !== requestedModel) asked = { ...asked, model };
        if (counted && connection === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        if (carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
        // An agent that walks away must not leave a call running upstream in
        // its name, so its going stops the call it started.
        const stop = new AbortController();
        const halt = (): void => { if (!response.writableEnded) stop.abort(); };
        response.once("close", halt);
        if (!counted) {
          let observedCodexFailure: ModelConversionFailure | undefined;
          const idempotencyKeyHeader = request.headers["idempotency-key"];
          const attachmentId = principal.kind === "attachment" ? principal.attachmentId : `grant:${principal.agentId ?? "local"}`;
          const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
          const invocationId = createHash("sha256").update(idempotencyKey.length > 0 ? `${attachmentId}:${idempotencyKey}` : `${attachmentId}:${Date.now()}:${randomBytes(16).toString("hex")}`).digest("hex");
          const body = JSON.stringify(asked);
          if (Buffer.byteLength(body) > maximumRequestBytes) { response.off("close", halt); send(response, 413, failure("Connect accepts model requests up to 1 MiB.", "invalid_request")); return; }
          const delivery: Parameters<ModelDeliveryOwnerV1["deliver"]>[0] = {
            identity: { invocationId, request: { attachmentId, clientRequestId: idempotencyKey.length > 0 ? idempotencyKey : invocationId, catalogueRevision: route!.revision }, resourceAddress: JSON.stringify({ schema: "ModelRouteAddressV1", authorityId: "local", routeId: route!.routeId, routeGeneration: route!.generation, modelId: model }), inputDigest: createHash("sha256").update(body).digest("hex"), requestInline: body, policyContext: JSON.stringify({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "allow", sourceMinimum: "allow" }) },
            modelId: model,
            routeId: route!.routeId,
            routeGeneration: route!.generation,
            attachmentId,
            attachmentGeneration: principal.kind === "attachment" ? principal.generation : 0,
            affinityKey,
            transport: async (lease, output): Promise<ModelPhysicalResultV1> => {
              const targetConnection = listModelConnections(database).find((candidate) => candidate.connectionId === lease.target.connectionId && candidate.generation === lease.target.connectionGeneration && candidate.lifecycleState === "connected" && candidate.enabled);
              if (targetConnection === undefined) return { outcome: "proved_not_dispatched", reason: "target_stale_before_send" };
              const assertDispatchable = (): void => { if (!principal.isCurrent() || (principal.kind === "grant" ? grants.remainingMs(token) <= 0 : principal.budgetMs <= 0)) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent"); lease.assertDispatchable(); };
              const codexChatCompatibility = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/chat/completions";
              const codexMessagesCompatibility = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/messages" && principal.agentId === "claude-code";
              const codexCompatibility = codexChatCompatibility || codexMessagesCompatibility;
              const nativeGemini = targetConnection.wireProfile === "gemini_api";
              const outboundAsked = { ...asked, model: lease.target.upstreamModelId };
              const compatibility = codexCompatibility || needsChatCompatibility(targetConnection.provider, path, outboundAsked);
              const directCodexResponses = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/responses" && !compatibility;
              const upstreamRequest = codexCompatibility ? normalizeCodexSubscriptionRequest(codexMessagesCompatibility ? { ...chatRequestToResponses(messagesToChat(outboundAsked)), stream: true } : chatRequestToResponses(outboundAsked)) : directCodexResponses ? normalizeCodexSubscriptionRequest(outboundAsked) : targetConnection.provider === "ollama" ? lowerOllamaAdditionalTools(outboundAsked) : outboundAsked;
              let geminiRequest: WireObject | undefined;
              if (nativeGemini) {
                try {
                  const chat = path === "/v1/messages" ? messagesToChat(outboundAsked) : path === "/v1/chat/completions" ? outboundAsked : responsesToChat(outboundAsked);
                  geminiRequest = chatToGemini(chat);
                } catch { return { outcome: "proved_not_dispatched", reason: "unsupported_dialect_before_send" }; }
                if (geminiRequest === undefined) return { outcome: "proved_not_dispatched", reason: "unsupported_dialect_before_send" };
              }
              const nativeGeminiStreaming = nativeGemini && asked.stream === true && path === "/v1/chat/completions";
              const call: UpstreamCallV1 = { connection: targetConnection, requestPath: path, path: nativeGemini ? `/models/${encodeURIComponent(lease.target.upstreamModelId)}:${nativeGeminiStreaming ? "streamGenerateContent" : "generateContent"}` : codexCompatibility ? "/responses" : compatibility ? "/chat/completions" : upstreamPath, search: nativeGeminiStreaming ? "?alt=sse" : nativeGemini ? "" : askedUrl.search, body: JSON.stringify(nativeGemini ? geminiRequest : codexCompatibility ? upstreamRequest : compatibility ? path === "/v1/messages" ? messagesToChat(outboundAsked) : responsesToChat(outboundAsked) : upstreamRequest), carried: nativeGemini ? {} : { ...(compatibility ? {} : carriedFrom(request)), ...openCodeSessionHeaders(targetConnection, request, invocationId) }, anthropic: !nativeGemini && !compatibility && anthropicDialect(path) };
              carrying += 1;
              try {
              if (nativeGemini) {
                if (nativeGeminiStreaming) {
                  const rewrite = createGeminiToChatStreamRewriter(model);
                  const relayed = await relayAnswer(response, call, token, principal, stop, rewrite, false, output, assertDispatchable);
                  if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) return { outcome: "provider_rejected", status: relayed.status, retryAfterMs: relayed.retryAfterMs, providerRequestId: relayed.providerRequestId, usage: relayed.usage, noEffectEvidence: providerErrorCode(targetConnection, call.path, relayed.body?.toString("utf8") ?? "") };
                  if (relayed.completed && relayed.outputStarted && rewrite.succeeded()) { witness?.saw(token, "model", model); return { outcome: "completed", completion: "stream", providerRequestId: relayed.providerRequestId, usage: relayed.usage }; }
                  return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: relayed.providerRequestId, usage: relayed.usage };
                }
                const answer = await forward(call, token, principal, stop, undefined, false, assertDispatchable);
                const answerProviderRequestId = providerRequestId(answer.headers);
                const answerUsage = usageFromBody(answer.body);
                const answerRetryAfterMs = retryAfterMs(answer.headers);
                if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
                const chat = geminiToChatCompletion(answer.body, model);
                const stream = chat === undefined ? undefined : chatCompletionToSse(chat);
                if (chat === undefined || stream === undefined) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                if (asked.stream === true) {
                  const body = path === "/v1/chat/completions" ? stream : path === "/v1/messages" ? chatToMessages(stream, asked) : chatToResponses(stream, asked);
                  response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
                  output.emit(Buffer.from(body), () => response.write(body));
                  output.finishStream("text/event-stream");
                  witness?.saw(token, "model", model);
                  return { outcome: "completed", completion: "stream", providerRequestId: answerProviderRequestId, usage: answerUsage };
                }
                const value = path === "/v1/chat/completions" ? chat : path === "/v1/messages" ? chatToMessage(stream, asked) : chatToResponse(stream, asked);
                if (refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                const canonical = canonicalJson(value);
                if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                output.completeJson(canonical);
                witness?.saw(token, "model", model);
                return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
              }
              if (compatibility) {
                const answer = await forward(call, token, principal, stop, undefined, true, assertDispatchable);
                const answerProviderRequestId = providerRequestId(answer.headers);
                const answerUsage = usageFromBody(answer.body);
                const answerRetryAfterMs = retryAfterMs(answer.headers);
                if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
                const conversion: ModelConversionState = { done: false, succeeded: false, failed: false };
                const chatBody = codexCompatibility ? responsesToChatCompletions(answer.body, asked, conversion) : answer.body;
                if (asked.stream === true) {
                  const body = codexChatCompatibility ? chatBody : codexMessagesCompatibility ? chatToMessages(chatBody, asked) : path === "/v1/messages" ? chatToMessages(chatBody, asked) : chatToResponses(chatBody, asked, conversion);
                  const bytes = Buffer.from(body);
                  if ((codexCompatibility || path === "/v1/responses" || path === "/v1/responses/compact") && (conversion.failed || !conversion.done || !conversion.succeeded)) {
                    // The converter's bounded error is a controlled response,
                    // not a successful model output. End this buffered call
                    // before Catalogue's output observer or canary sees it.
                    observedCodexFailure = conversion.failure;
                    const status = codexFailureStatus(conversion.failure);
                    return { outcome: "provider_rejected", status, retryAfterMs: answerRetryAfterMs ?? conversion.failure?.retryAfterMs, noEffectEvidence: codexFailureEvidence(targetConnection, conversion.failure), providerRequestId: answerProviderRequestId, usage: answerUsage };
                  }
                  response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
                  output.emit(bytes, () => response.write(bytes));
                  output.finishStream("text/event-stream");
                  witness?.saw(token, "model", model);
                  return { outcome: "completed", completion: "stream", providerRequestId: answerProviderRequestId, usage: answerUsage };
                }
                const value = codexChatCompatibility ? chatToResponse(chatBody, asked) : codexMessagesCompatibility ? chatToMessage(chatBody, asked) : path === "/v1/messages" ? chatToMessage(answer.body, asked) : chatToResponse(answer.body, asked);
                if (refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                const canonical = canonicalJson(value);
                if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                output.completeJson(canonical);
                witness?.saw(token, "model", model);
                return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
              }
              if (asked.stream === true) {
                  const rewrite = codexChatCompatibility ? createResponsesToChatCompletionsStreamRewriter(asked) : targetConnection.provider === "ollama" && hasAdditionalTools(asked) ? createOllamaAdditionalToolsStreamRewriter(asked) : undefined;
                  const relayed = await relayAnswer(response, call, token, principal, stop, rewrite, false, output, assertDispatchable);
                  if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) return { outcome: "provider_rejected", status: relayed.status, retryAfterMs: relayed.retryAfterMs, providerRequestId: relayed.providerRequestId, usage: relayed.usage, noEffectEvidence: providerErrorCode(targetConnection, call.path, relayed.body?.toString("utf8") ?? "") };
                  if (relayed.completed && relayed.outputStarted && (rewrite === undefined || rewrite.succeeded())) { witness?.saw(token, "model", model); return { outcome: "completed", completion: "stream", providerRequestId: relayed.providerRequestId, usage: relayed.usage }; }
                  return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: relayed.providerRequestId, usage: relayed.usage };
                }
                const answer = await forward(call, token, principal, stop, undefined, false, assertDispatchable);
                const answerProviderRequestId = providerRequestId(answer.headers);
                const answerUsage = usageFromBody(answer.body);
                const answerRetryAfterMs = retryAfterMs(answer.headers);
                if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
                let value: ReturnType<typeof parseWireObject>;
                try { value = directCodexResponses ? completedCodexResponse(answer.body) : parseWireObject(JSON.parse(answer.body)); }
                catch { return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage }; }
                if (value === undefined || refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                const canonical = canonicalJson(value);
                if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                output.completeJson(canonical);
                witness?.saw(token, "model", model);
                return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
              } catch (error) {
                if (error instanceof OutboundTransportError) return error.dispatch === "not_sent" ? { outcome: "proved_not_dispatched", reason: "transport_not_sent" } : { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
                if (error instanceof ModelDispatchabilityError) return { outcome: "proved_not_dispatched", reason: error.reason };
                if (error instanceof EndpointRefusal && error.dispatch === "not_sent") return { outcome: "proved_not_dispatched", reason: error.kind === "invalid_grant" ? "authority_changed_before_send" : error.kind === "credential_unavailable" || error.kind === "subscription_unavailable" ? "credential_unavailable_before_send" : error.kind === "unsupported_model_dialect" ? "unsupported_dialect_before_send" : "unsafe_endpoint_before_send" };
                return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
              } finally { carrying -= 1; }
            },
          };
          const outcome = await modelDelivery.deliver(delivery);
          if (asked.stream === true && response.headersSent && !response.writableEnded) {
            if (outcome.status === "completed") response.end();
            else response.destroy();
          }
          if (outcome.status === "completed" && !response.headersSent) {
            if (outcome.output.kind === "inline_json") sendRaw(response, 200, outcome.output.canonicalJson);
            else sendArtifact(response, artifacts, outcome.output.artifactId, outcome.output.sha256, outcome.output.size);
          } else if (outcome.status === "failed" && !response.headersSent) {
            const settled = currentModelAttempt(database, outcome.invocationId);
            const status = settled?.providerStatus ?? 503;
            const retry = settled?.providerRetryAfterMs;
            const observed = observedCodexFailure;
            const body = JSON.stringify(observed === undefined ? failure(outcome.message, outcome.reason) : { error: { message: observed.message, type: observed.type, ...(observed.code === undefined ? {} : { code: observed.code }), ...(retry === undefined ? {} : { retry_after_ms: retry }) } });
            if (retry === undefined) response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
            else response.writeHead(status, { ...headers, "retry-after": String(Math.ceil(retry / 1000)), "content-length": Buffer.byteLength(body) });
            response.end(body);
          }
          else if (outcome.status === "effect_unknown" && !response.headersSent) send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
        } else if (connection !== undefined) {
          let call: UpstreamCallV1;
          if (connection.wireProfile === "gemini_api") {
            let geminiRequest: WireObject | undefined;
            try { geminiRequest = chatToGemini(messagesToChat(asked)); } catch { geminiRequest = undefined; }
            if (geminiRequest === undefined) { send(response, 400, failure("This token-count request uses fields the Gemini connection does not support.", "unsupported_model_dialect")); response.off("close", halt); return; }
            call = { connection, requestPath: path, path: `/models/${encodeURIComponent(model)}:countTokens`, search: "", body: JSON.stringify(geminiRequest), carried: {}, anthropic: false };
          } else {
            call = { connection, requestPath: path, path: upstreamPath, search: askedUrl.search, body: JSON.stringify(asked), carried: carriedFrom(request), anthropic: anthropicDialect(path) };
          }
          try {
            const answer = await forward(call, token, principal, stop);
            if (answer.status < 200 || answer.status > 299) send(response, answer.status, failure("The model upstream rejected the request.", "upstream_rejected"));
            else if (connection.wireProfile !== "gemini_api") sendRaw(response, answer.status, answer.body);
            else {
              const total = geminiTokenCount(answer.body);
              if (total === undefined) send(response, 502, failure("The model answered with an invalid token count.", "upstream_unavailable"));
              else sendRaw(response, answer.status, JSON.stringify({ input_tokens: total }));
            }
          } catch (error) { if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind)); else send(response, 502, failure("The model did not answer.", "upstream_unavailable")); }
        }
        response.off("close", halt);
        return;
      }

      send(response, 404, failure("Connect does not serve that.", "not_found"));
    })().catch((error) => { if (!response.headersSent) send(response, error instanceof ModelInvocationConflictError ? 409 : 500, failure(error instanceof ModelInvocationConflictError ? "That idempotency key was already used for different model input." : "Connect could not answer that.", error instanceof ModelInvocationConflictError ? "invocation_conflict" : "internal")); else if (!response.writableEnded) response.destroy(); });
  });
  server.headersTimeout = 10_000;
  // Loopback, one owner, a handful of agents. A caller opening more sockets
  // than this is not doing work this endpoint exists for.
  server.maxConnections = 128;
  server.requestTimeout = upstreamTimeoutMs + 20_000;
  server.maxHeadersCount = 64;
  // The address an agent was attached to comes first, so a restart leaves every
  // attached agent talking to the same place. A free port is the fallback, not
  // the habit.
  const record = rememberedPort(addressFile);
  const wanted = record.kind === "port" ? record.port : undefined;
  const kept = wanted !== undefined && await bindLoopback(server, wanted);
  const giveBack = async (): Promise<void> => { await new Promise<void>((resolve) => server.close(() => resolve())); };
  if (!kept && liveAttachments(database).length > 0) {
    await giveBack();
    throw new Error("Connect could not recover the remembered agent endpoint while live attachments still exist; detach and reattach those agents to recover safely");
  }
  if (!kept && !(await bindLoopback(server, 0))) throw new Error("connectd could not open the agent model endpoint");
  const address = server.address();
  if (address === null || typeof address === "string") { await giveBack(); throw new Error("connectd could not open the agent model endpoint"); }
  try {
    rememberPort(addressFile, address.port);
  } catch (error) {
    // An address that cannot be written down is an address no later start will
    // ask for, so every agent attached from now on would be cut off by the next
    // restart without a word. The socket is given back instead of served on.
    await giveBack();
    throw error;
  }
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    // Moved means an agent attached before now names an address this daemon is
    // not at. A record it cannot read counts the same as one naming another
    // port: neither can be shown to match the address now being served.
    moved: record.kind === "lost" || (wanted !== undefined && address.port !== wanted),
    close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close((error) => (error ? reject(error) : resolve())); }),
  };
};
