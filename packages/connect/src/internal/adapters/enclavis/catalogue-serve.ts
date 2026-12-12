import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CatalogueServeKindV1, JsonV1 } from "@enclavis/connect-sdk/contracts";
import type { Catalogue } from "../../../catalogue/index.js";
import type { InvocationFailureReasonV1, InvocationOutcomeV1, InvocationOutputV1, InvocationRequestV1, ResourceAddressV1, SearchPageV1 } from "../../../contracts/types.js";
import type { ArtifactStore } from "../../artifacts/local-owner.js";
import { waitForOwner } from "../../agents/approval-wait.js";
import { enclavisChatAgentId, ensureEnclavisChatCaller, releaseEnclavisChatCaller } from "../../agents/enclavis-chat-caller.js";
import { noteAnsweredVia } from "../../persistence/approval-rule-store.js";
import { createApprovalResume } from "../../../contracts/validation.js";
import { trustOn } from "../../trust/trust-settings.js";
import { policyForToolRecipe } from "../../catalogue/tool-policy.js";
import { listCatalogueTools } from "../../persistence/tool-connection-store.js";
import type { BackgroundClock } from "../../background-clock.js";
import type { CatalogueServeHandlerV1, RemoteChannel } from "./remote-channel.js";
import { checkPress, PRESS_REFUSED } from "./press.js";

/**
 * Enclavis chat uses this Mac's tools. Enclavis asks over the channel this Mac already holds
 * open; Connect answers from its own catalogue as the Enclavis chat caller, whatever caller the ask
 * names. Only local tools are found, described or run. A call that changes things waits for the
 * owner's answer in Connect within its budget, like any harness call, and no code from Enclavis runs here.
 * The one exception is the owner's own press in Enclavis, checked in press.ts: it answers the approval
 * of the one call it names, unless the owner wants Touch ID or their own press in Connect for a yes.
 */
export interface CatalogueServeOptions {
  readonly database: DatabaseSync;
  readonly catalogue: Catalogue;
  readonly artifacts: ArtifactStore;
  readonly channel: RemoteChannel;
  readonly accountReady: () => boolean;
  readonly clock: BackgroundClock;
}

const defaultBudgetMs = 60_000;
const maximumBudgetMs = 120_000;
const minimumBudgetMs = 1_000;
const maximumOpen = 16;
const maximumResultBytes = 192 * 1024;
const tickMs = 5_000;
const lookupDeadlineMs = 4_000;
const off = "Enclavis chat is turned off on this Mac. The owner can turn it on in Connect, under Permissions.";
const object = (value: unknown): value is Readonly<Record<string, unknown>> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, maximum = 256): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const json = (value: unknown): JsonV1 => value as JsonV1;
const emptyPage: SearchPageV1 = { schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, total: 0, authorityRevision: 0 };
const busyPage: SearchPageV1 = { schema: "SearchPageV1", status: "degraded", items: [], nextCursor: null, total: 0, authorityRevision: 0, degradation: "authority_unavailable" };
const failed = (asked: unknown, reason: InvocationFailureReasonV1, message: string): InvocationOutcomeV1 => ({ schema: "InvocationResultV1", status: "failed", invocationId: sha256(`enclavis-chat\u0000${text(asked) ? asked : "unknown"}`), reason, message });
const isAddress = (value: unknown): value is ResourceAddressV1 => object(value) && value.schema === "ResourceAddressV1" && value.authorityId === "local" && text(value.connectionId) && count(value.connectionGeneration) && value.resourceKind === "tool" && text(value.operationKey, 512);

/* A result goes back in the answer itself. Past the cap it is cut, and says so in plain words. */
const inline = (body: string, mediaType: string): InvocationOutputV1 => {
  const bytes = Buffer.from(body, "utf8");
  const canonicalJson = bytes.length <= maximumResultBytes && mediaType === "application/json" ? body : JSON.stringify({
    ...(bytes.length <= maximumResultBytes ? {} : { truncated: `Connect cut this result to its first ${maximumResultBytes / 1024} KiB of ${bytes.length} bytes.` }),
    mediaType, text: bytes.subarray(0, maximumResultBytes - 32 * 1024).toString("utf8").replace(/�$/, ""),
  });
  return { kind: "inline_json", canonicalJson, sha256: sha256(canonicalJson), mediaType: "application/json", size: Buffer.byteLength(canonicalJson) };
};
const budgetOf = (payload: JsonV1): number => {
  const given = object(payload) ? payload.budgetMs : undefined;
  return Math.min(maximumBudgetMs, Math.max(minimumBudgetMs, typeof given === "number" && Number.isFinite(given) ? Math.floor(given) : defaultBudgetMs));
};
const readable = (mediaType: string): boolean => mediaType === "application/json" || mediaType.startsWith("text/") || mediaType.endsWith("+json") || mediaType.endsWith("+xml");

/** The answer while Connect cannot serve the ask, for one of the kinds Enclavis may send. */
export const catalogueServeBusy = (kind: CatalogueServeKindV1, payload: JsonV1, message: string): JsonV1 => {
  if (kind === "catalogue.search") return json(busyPage);
  if (kind === "catalogue.describe") return json({ schema: "ResourceDescriptionV1", status: "unsupported_in_c0", address: object(payload) && object(payload.address) ? payload.address : null, reason: "authority_unavailable" });
  return json(failed(object(payload) ? payload.clientRequestId ?? payload.invocationId : undefined, "dispatch_failed", message));
};

export const startCatalogueServe = (options: CatalogueServeOptions): { serve: CatalogueServeHandlerV1; close(): void } => {
  const { database, catalogue, artifacts, channel } = options;
  let open = 0;
  let lease: (() => void) | undefined;
  let closed = false;
  /** The caller row when the switch is on; undefined when it is off, or the row cannot be made now. */
  const caller = (): string | undefined => {
    try {
      if (!trustOn(database, "enclavis_chat_reads")) { releaseEnclavisChatCaller(database); return undefined; }
      return ensureEnclavisChatCaller(database)?.attachmentId;
    } catch (error) {
      console.error(JSON.stringify({ event: "enclavis_chat_caller_unavailable", message: error instanceof Error ? error.message.slice(0, 120) : "unknown" }));
      return undefined;
    }
  };
  const output = (outcome: InvocationOutcomeV1): InvocationOutcomeV1 => {
    if (outcome.status !== "completed") return outcome;
    if (outcome.output.kind === "inline_json") return outcome.output.size <= maximumResultBytes ? outcome : { ...outcome, output: inline(outcome.output.canonicalJson, outcome.output.mediaType) };
    const stored = artifacts.read(outcome.output.artifactId);
    if (stored === undefined) return failed(outcome.invocationId, "dispatch_failed", "Connect could not read this result back. Try again.");
    const body = readable(stored.mediaType) ? stored.bytes.toString("utf8") : JSON.stringify({ omitted: `This result is ${stored.mediaType}, ${stored.bytes.length} bytes. Connect sends only text to Enclavis chat.` });
    return { ...outcome, output: inline(body, readable(stored.mediaType) ? stored.mediaType : "application/json") };
  };
  // A press is good once: a call that already has a row under Enclavis chat, under any of its rows, used it.
  const pressUsed = (asked: string): boolean => database.prepare("SELECT 1 AS hit FROM invocations WHERE attachment_id IN (SELECT attachment_id FROM attachments WHERE agent_id = ?) AND client_request_id = ?").get(enclavisChatAgentId, asked) !== undefined;
  const start = async (payload: JsonV1, signal: AbortSignal, pressKey: Buffer | undefined): Promise<InvocationOutcomeV1> => {
    const asked = object(payload) ? payload.clientRequestId : undefined;
    if (object(payload) && payload.schema === "ConductorRunRequestV1") return failed(asked, "invalid_request", "Enclavis chat cannot run code on this Mac. Ask for one tool at a time.");
    if (!object(payload) || payload.schema !== "InvocationRequestV1" || !text(asked) || !count(payload.catalogueRevision) || !object(payload.input)) return failed(asked, "invalid_request", "Connect could not read this call.");
    if (!isAddress(payload.address)) return failed(asked, "permission_denied", "Enclavis chat can use only the tools on this Mac.");
    const attachmentId = caller();
    if (attachmentId === undefined) return failed(asked, "permission_denied", off);
    if (signal.aborted) return failed(asked, "cancelled", "Enclavis stopped asking before the call started.");
    const pressed = payload.press !== undefined;
    if (pressed) {
      const refused = checkPress(payload.press, pressKey, asked, payload.address, payload.input) ?? (pressUsed(asked) ? "press_replayed" : undefined);
      if (refused !== undefined) { console.error(JSON.stringify({ event: "enclavis_press_refused", reason: refused })); return failed(asked, refused, PRESS_REFUSED[refused]); }
    }
    const budgetMs = budgetOf(payload);
    // Only the fields of the call itself go on; the caller is always this Mac's own Enclavis chat row.
    const request: InvocationRequestV1 = { schema: "InvocationRequestV1", clientRequestId: asked, address: payload.address, attachmentId, catalogueRevision: payload.catalogueRevision, input: payload.input };
    const first = await catalogue.invoke(request, budgetMs);
    if (pressed && first.status === "continuation" && first.continuationKind === "approval" && first.authorityId !== "enclavis" && !trustOn(database, "touch_id") && !trustOn(database, "press_for_yes")) {
      noteAnsweredVia(database, first.invocationId, new Date().toISOString(), "press");
      await catalogue.resume({ schema: "ResumeRequestV1", invocationId: first.invocationId, continuationId: first.continuationId, completion: createApprovalResume({ invocationId: first.invocationId, continuationId: first.continuationId, decision: "approve" }) });
    }
    const outcome = await waitForOwner(database, first, budgetMs, () => signal.aborted);
    if (outcome.status === "continuation") {
      await catalogue.cancel({ schema: "InvocationInspectRequestV1", invocationId: outcome.invocationId, continuationId: outcome.continuationId }).catch(() => undefined);
      return failed(asked, "permission_denied", "This call needs a step only Connect can take, so Enclavis chat cannot make it. Run it from Connect instead.");
    }
    return output(outcome);
  };
  const answer = async (kind: CatalogueServeKindV1, payload: JsonV1, signal: AbortSignal, pressKey: Buffer | undefined): Promise<JsonV1> => {
    if (kind === "catalogue.search") {
      const query = object(payload) ? payload : {};
      const attachmentId = caller();
      if (attachmentId === undefined) return json(emptyPage);
      const page = await catalogue.search({ ...(text(query.text, 2_000) ? { text: query.text } : {}), ...(text(query.sourceLabel) ? { sourceLabel: query.sourceLabel } : {}), ...(text(query.cursor, 2_048) ? { cursor: query.cursor } : {}), ...(count(query.limit) ? { limit: query.limit } : {}), resourceKind: "tool", attachmentId });
      // Each tool says whether it only reads or makes a change, by the same mark that decides whether its call asks first.
      const recipes = new Map(listCatalogueTools(database).map((row) => [`${row.connectionId}\u0000${row.operationKey}`, row.deliveryRecipe]));
      const marked = page.items.filter((item) => item.address.authorityId === "local").map((item) => item.address.resourceKind !== "tool" ? item
        : { ...item, effect: policyForToolRecipe(recipes.get(`${item.address.connectionId}\u0000${item.address.operationKey}`)) === "allow" ? "read" as const : "change" as const });
      return json({ ...page, items: marked });
    }
    if (kind === "catalogue.describe") {
      const address = object(payload) ? payload.address : undefined;
      const revision = object(payload) && count(payload.revision) ? payload.revision : 0;
      if (!isAddress(address)) return json({ schema: "ResourceDescriptionV1", status: "not_found", address: address ?? null, reason: "unknown_address" });
      const attachmentId = caller();
      if (attachmentId === undefined) return json({ schema: "ResourceDescriptionV1", status: "not_found", address, reason: "unknown_address" });
      return json(await catalogue.describe(address, revision, attachmentId));
    }
    if (kind === "invocation.start") return json(await start(payload, signal, pressKey));
    // A call waits for the owner inside its own start, so nothing is left to look at, resume or cancel.
    if (kind === "invocation.inspect") return object(payload) && payload.schema === "RemoteInvocationResultRequestV1" ? json(failed(payload.invocationId, "invalid_request", "No call from Enclavis chat waits on this Mac.")) : json({ schema: "InvocationInspectionV1", status: "ready", continuations: [] });
    if (kind === "invocation.resume") return json(failed(object(payload) ? payload.invocationId : undefined, "invalid_request", "No call from Enclavis chat waits on this Mac."));
    return json({ schema: "InvocationContinuationResultV1", status: "unsupported", operation: "cancel", reason: "owner_not_supported" });
  };
  const serve: CatalogueServeHandlerV1 = async (kind, payload, signal, pressKey) => {
    if (open >= maximumOpen) return catalogueServeBusy(kind, payload, "This Mac is busy with other calls from Enclavis chat. Try again shortly.");
    open += 1;
    try {
      // Enclavis stops waiting soon after it asks, and an answer after that ends the channel. So a
      // search or description answers within four seconds, and a call within its budget and one more.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<JsonV1>((resolve) => { timer = setTimeout(() => resolve(catalogueServeBusy(kind, payload, "This Mac took too long to answer. Try again.")), kind === "invocation.start" ? budgetOf(payload) + 1_000 : lookupDeadlineMs); });
      const result = await Promise.race([answer(kind, payload, signal, pressKey), late]).finally(() => clearTimeout(timer));
      console.error(JSON.stringify({ event: "enclavis_chat_served", kind, status: object(result) ? result.status : "unknown" }));
      return result;
    } catch (error) {
      console.error(JSON.stringify({ event: "enclavis_chat_serve_failed", kind, message: error instanceof Error ? error.message.slice(0, 120) : "unknown" }));
      return catalogueServeBusy(kind, payload, "Connect could not answer this call. Try again.");
    } finally { open -= 1; }
  };
  // The channel stays open while Enclavis chat may ask, and the caller row follows the switch.
  const tick = (): void => {
    if (closed) return;
    // Signed out, there is no Enclavis chat to read for, so the row goes too.
    if (!options.accountReady()) { try { releaseEnclavisChatCaller(database); } catch { /* the next tick tries again */ } }
    const on = options.accountReady() && caller() !== undefined;
    if (!on) { lease?.(); lease = undefined; return; }
    if (lease === undefined || channel.snapshot().state === "idle") { const previous = lease; lease = channel.acquireLease(); previous?.(); }
  };
  options.clock.every({ name: "catalogue_serve_tick_failed", everyMs: tickMs, now: true, run: tick });
  return { serve, close: () => { closed = true; lease?.(); lease = undefined; } };
};
