import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ConductorRunRequestV1, InvocationFailedV1, InvocationOutcomeV1, InvocationRequestV1, ResourceAddressV1, ResourceSummaryV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { heldLabel } from "../internal/persistence/connect-hold-store.js";
import type { ToolConnectionRow } from "../internal/persistence/tool-connection-store.js";
import { endedWithoutAnswer } from "../internal/persistence/invocation-store.js";
import { toolPath } from "./tool-path.js";

/* Naming, failure and search ordering helpers of the local catalogue owner, kept apart so the owner stays under the file line cap. */
/** The largest answer this build can hand back whole, as canonical JSON. */
export const maximumInlineBytes = 256 * 1024;
export const maximumRequestIdLength = 128;
export const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

// Object identity distinguishes this resume's committed refusal from a replay of the same failure.
// Nothing is attached to the public result or kept alive by the marker.
export const freshHarnessRefusals = new WeakSet<InvocationFailedV1>();

/** The one text that names a resource, used wherever an address must be compared or hashed. */
export const addressText = (address: ResourceAddressV1): string =>
  [address.authorityId, address.resourceKind, address.connectionId, String(address.connectionGeneration), address.operationKey].join(" ");

/**
 * The name of one call, derived from what the call is rather than from a clock.
 *
 * The same request asked twice is the same invocation, so the same name comes
 * back. This build holds no invocation table yet, so the name is an identity
 * and a durable row: a repeat returns its first settled answer rather than
 * reaching the source twice.
 */
export const invocationName = (request: InvocationRequestV1, inputDigest: string): string =>
  digest([request.attachmentId, request.clientRequestId, addressText(request.address), String(request.catalogueRevision), inputDigest].join(" "));
/**
 * The same request again, unless its earlier call ended before it ran with no
 * answer from the person. Then it is the next attempt of that request, under
 * a request id of its own, so it asks again and Activity keeps both.
 */
export const nextAttempt = (db: DatabaseSync, request: InvocationRequestV1, inputDigest: string): { readonly request: InvocationRequestV1; readonly invocationId: string } => {
  let next = request;
  let invocationId = invocationName(next, inputDigest);
  for (let attempt = 2; typeof request.clientRequestId === "string" && endedWithoutAnswer(db, invocationId); attempt += 1) {
    const base = request.clientRequestId.length > 100 ? digest(request.clientRequestId) : request.clientRequestId;
    next = { ...request, clientRequestId: `${base}~attempt-${attempt}` };
    invocationId = invocationName(next, inputDigest);
  }
  return { request: next, invocationId };
};

export const conductorAddress = canonicalJson({ schema: "ConductorAddressV1", authorityId: "local", operationKey: "run" });
export const conductorInvocationName = (request: ConductorRunRequestV1, codeDigest: string): string =>
  digest([request.attachmentId, request.clientRequestId, "conductor", codeDigest].join(" "));
export const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;

/** The name a tool source, or the Package it came with, was removed under while its Undo waits. A removal the owner can still undo is already a removal for every harness. */
export const removedUnder = (database: DatabaseSync, connection: { readonly connectionId: string; readonly packageId?: string }): string | undefined =>
  heldLabel(database, ["provider", "connection"], connection.connectionId) ?? (connection.packageId === undefined ? undefined : heldLabel(database, ["skill", "package"], connection.packageId));
/** Why a call to a source that is off or removed, or a tool its Toolkit leaves out, did not run. The code leads for the harness; the name is for the person. */
export const sourceOff = (label: string): string => `source_off: ${label} is turned off in Connect, so this call did not run. Do not retry until the owner turns it back on.`;
export const sourceRemoved = (label: string): string => `source_removed: ${label} was removed in Connect, so this call did not run. Do not retry.`;
export const TOOLKIT_BLOCKS = "toolkit_blocks: this harness's Toolkit does not allow this tool, so this call did not run. Do not retry.";
export const failed = (invocationId: string, reason: InvocationFailedV1["reason"], message: string): InvocationFailedV1 =>
  ({ schema: "InvocationResultV1", status: "failed", invocationId, reason, message });
/** Why a call to a source that is not ready did not run, and what to do, in plain words. */
export const notReady = (source: Pick<ToolConnectionRow, "label" | "lifecycleState" | "revision"> | undefined, searchedAt: number): string => {
  if (source?.lifecycleState === "verification_required") return `${source.label} is not answering, so Connect did not run this tool. Start its server or check its address, then call the tool again. Connect keeps checking it, and its tools work again once it answers.`;
  if (source?.lifecycleState === "connected" && source.revision > searchedAt) return `The tools of ${source.label} changed since this search. Search again, then call the tool from the new result.`;
  return "This tool source is no longer connected, so Connect did not run this tool. Search again for a tool that is connected.";
};

export type StoredInlineOutput = { readonly status: "valid"; readonly value: unknown } | { readonly status: "not_inline" } | { readonly status: "invalid" };
export const storedInlineOutput = (database: DatabaseSync, outcome: InvocationOutcomeV1): StoredInlineOutput => {
  if (outcome.status !== "completed" || outcome.output.kind !== "inline_json") return { status: "not_inline" };
  const canonical = outcome.output.canonicalJson;
  const persisted = database.prepare("SELECT result_media_type FROM invocations WHERE invocation_id = ?").get(outcome.invocationId) as { readonly result_media_type?: unknown } | undefined;
  if (persisted?.result_media_type !== "application/json" || outcome.output.mediaType !== "application/json" || outcome.output.size !== Buffer.byteLength(canonical) || outcome.output.sha256 !== digest(canonical)) return { status: "invalid" };
  let value: unknown;
  try { value = JSON.parse(canonical) as unknown; } catch { return { status: "invalid" }; }
  return canonicalJson(value) === canonical ? { status: "valid", value } : { status: "invalid" };
};

/* A harness asks in a sentence ("get an XKCD comic by comic number"), not in the words a tool happens to use.
   Each word of three letters or more that an item holds counts once; the whole text found as it was typed
   counts above every word. An item matches when it holds any of them, and the best match comes first. */
export const relevance = (item: ResourceSummaryV1, text: string): number => {
  const held = [item.label, item.description, item.sourceLabel ?? "", item.sourceDescription ?? "", item.address.operationKey].join("\n").toLowerCase();
  const words = [...new Set(text.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2))];
  return (held.includes(text) ? words.length + 1 : 0) + words.filter((word) => held.includes(word)).length;
};

export const ordered = (items: readonly ResourceSummaryV1[], text: string): readonly ResourceSummaryV1[] => {
  const scored = items.map((item) => ({ item, score: text.length === 0 ? 1 : relevance(item, text) })).filter(({ score }) => score > 0);
  return scored.sort((left, right) => right.score - left.score || addressText(left.item.address).localeCompare(addressText(right.item.address))).map(({ item }) => item);
};
export const compactSearchSummary = (item: ResourceSummaryV1): ResourceSummaryV1 => ({
  ...item, ...(item.address.resourceKind === "tool" ? { path: toolPath(item) } : {}), ...(item.description.length <= 320 ? {} : { description: `${item.description.slice(0, 317)}...` }) });
