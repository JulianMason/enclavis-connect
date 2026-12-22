import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ModelRouteGenerationRow } from "./model-route-store.js";
import { currentModelRoute } from "./model-switch-store.js";
import { durableLifecycle } from "./durable-lifecycle.js";
import { clearSteps } from "./built-tool-step-store.js";
import { toolResult } from "./tool-result.js";
import { flushLoginPages } from "./login-pages-flush.js";
import { modelRouteTargetIsEligible, noteModelRouteAdmission, selectModelRouteTarget } from "../agents/model-route-selection.js";
import type { ModelRouteTargetV1 } from "../../contracts/types.js";
import type { InvocationArtifactOutputV1, InvocationContinuationV1, InvocationFailedV1, InvocationOutcomeV1, InvocationOutputV1, InvocationResultV1, OwnerDecisionV1, PendingInvocationApprovalV1 } from "../../contracts/types.js";
import { isWireArray, isWireBoolean, isWireNumber, isWireObject, isWireText, parseWireValue, type WireObject, type WireValue } from "../agents/wire-value.js";
import { canonicalJson } from "../canonical-json.js";
import { traceMark } from "../upstream/call-trace.js";
import { durationWords, trustAmount, trustValue } from "../trust/trust-settings.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { parseStoredHostedProviderEffect, type HostedProviderEffectV1 } from "../../connections/hosted-provider-effect.js";
import type { ModelDialectV1 } from "../agents/model-contract.js";
import { priceAttempt, type AttemptPriceV1 } from "./model-prices.js";
import { isGoKey, isPlan } from "../credentials/oauth-profile.js";

type LifecycleState = "accepted" | "approval_pending" | "dispatching" | "succeeded" | "failed" | "effect_unknown";
interface InvocationRow {
  readonly invocation_id: string; readonly attachment_id: string; readonly client_request_id: string; readonly resource_address: string; readonly catalogue_revision: number; readonly input_digest: string; readonly route_id: string | null; readonly route_generation: number | null; readonly selected_connection_id: string | null; readonly selected_connection_generation: number | null; readonly selected_upstream_model_id: string | null; readonly model_attempts_json: string; readonly model_attempt_format: "legacy" | "lease_v1";
  readonly policy_context: string;
  readonly parent_invocation_id: string | null; readonly child_ordinal: number | null; readonly lifecycle_state: LifecycleState;
  readonly continuation_id: string | null; readonly continuation_kind: "approval" | "authorization" | null; readonly continuation_digest: string | null; readonly continuation_prompt: string | null; readonly approval_decision: OwnerDecisionV1 | null;
  readonly result_inline: string | null; readonly result_artifact_id: string | null; readonly result_sha256: string | null; readonly result_media_type: string | null; readonly result_size: number | null;
  readonly failure_reason: InvocationFailedV1["reason"] | null; readonly failure_message: string | null; readonly reconciliation_id: string | null; readonly effect_reason: "provider_timeout" | "connection_lost" | "process_crash" | null;
  readonly provider_effect_context: string;
}
export interface InvocationIdentity {
  readonly invocationId: string; readonly request: { readonly attachmentId: string; readonly clientRequestId: string; readonly catalogueRevision: number };
  readonly resourceAddress: string; readonly inputDigest: string; /** Bounded request input/program source needed for durable resume. A model request is null: nothing sends it again, and the digest proves a retry is the same request. */ readonly requestInline: string | null;
  readonly policyContext: string;
  readonly parentInvocationId?: string; readonly childOrdinal?: number;
}
export interface ModelInvocationAdmissionInput {
  readonly identity: InvocationIdentity;
  readonly modelId: string;
  readonly routeId: string;
  readonly routeGeneration: number;
  readonly attachmentGeneration?: number;
  readonly affinityKey?: string;
}
export interface ModelAttemptFactV1 {
  readonly schema: "ModelAttemptFactV1";
  readonly attempt: number;
  readonly attemptId: string;
  readonly status: "admitted" | "settled";
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly upstreamModelId: string;
  readonly admittedAt: string;
  readonly settledAt?: string;
  readonly outputStarted: boolean;
  readonly outputStartedAt?: string;
  readonly terminalClass?: ModelAttemptSettlement["terminalClass"];
  readonly providerRequestId?: string;
  readonly usage?: ModelUsageV1;
  /** The price the attempt's cost was estimated from when it settled; it never changes after. */
  readonly price?: AttemptPriceV1;
  /** How the connection was paid for when the attempt was admitted, so a later edit to it does not rewrite history. */
  readonly billing?: "plan" | "pay_per_token";
  readonly providerStatus?: number;
  readonly providerRetryAfterMs?: number;
  readonly providerNoEffect?: ProviderNoEffectFactV1;
  /** Why a settled attempt did not answer, in the words the owner reads. */
  readonly failure?: ModelAttemptFailureV1;
  readonly affinityDigest?: string;
  readonly affinityExpiresAt?: string;
}
export interface ProviderNoEffectFactV1 {
  readonly schema: "ProviderNoEffectEvidenceV1";
  readonly provider: string;
  readonly dialect: ModelDialectV1;
  readonly code: string;
  readonly source: "structured_error_code";
}
export interface ModelAttemptFailureV1 { readonly reason: string; readonly message: string }
export interface ModelUsageV1 { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number; readonly cacheReadTokens?: number; readonly cacheWriteTokens?: number; readonly cacheWriteLongTokens?: number; readonly reasoningTokens?: number; readonly costUsd?: number; readonly audioSeconds?: number; readonly inputCharacters?: number }
export type ModelAdmissionResult =
  | Exclude<BeginInvocation, { readonly status: "accepted" }>
  | { readonly status: "accepted"; readonly invocationId: string; readonly route: ModelRouteGenerationRow; readonly target: ModelRouteTargetV1 }
  | { readonly status: "refused"; readonly reason: "stale_route" | "target_unavailable" };
export interface ModelAttemptSettlement { readonly outputStarted: boolean; readonly terminalClass: "success" | "provider_refusal" | "provider_failure" | "local_failure" | "partial_stream" | "effect_unknown"; readonly result?: { readonly canonicalJson: string; readonly mediaType: "application/json" }; readonly artifact?: InvocationArtifactOutputV1; readonly providerRequestId?: string; readonly usage?: ModelUsageV1; readonly providerStatus?: number; readonly providerRetryAfterMs?: number; readonly providerNoEffect?: ProviderNoEffectFactV1; readonly effectReason?: "provider_timeout" | "connection_lost" | "process_crash"; readonly failureMessage?: string; readonly failure?: ModelAttemptFailureV1; readonly price?: AttemptPriceV1 | null }
export type BeginInvocation = { readonly status: "accepted"; readonly invocationId: string } | { readonly status: "replay"; readonly outcome: InvocationOutcomeV1 } | { readonly status: "conflict"; readonly invocationId: string };
export interface ApprovalRequest { readonly continuationId: string; readonly continuationDigest: string; readonly prompt: string }
export type ApprovalState = { readonly status: "approved" } | { readonly status: "pending"; readonly continuation: InvocationContinuationV1 } | { readonly status: "settled"; readonly outcome: InvocationOutcomeV1 } | { readonly status: "invalid" };
export interface HostedProviderReconciliationInvocation {
  readonly invocationId: string;
  readonly attachmentId: string;
  readonly resourceAddress: string;
  readonly effect: HostedProviderEffectV1;
}

const columns = "invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, model_attempt_format, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, continuation_id, continuation_kind, continuation_digest, continuation_prompt, approval_decision, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, provider_effect_context";
const maximumInlineResultBytes = 256 * 1024;
const row = (db: DatabaseSync, invocationId: string): InvocationRow | undefined => db.prepare(`SELECT ${columns} FROM invocations WHERE invocation_id = ?`).get(invocationId) as InvocationRow | undefined;
const storedRequest = (db: DatabaseSync, invocationId: string): string | null => (db.prepare("SELECT request_inline FROM invocation_requests WHERE invocation_id = ?").get(invocationId) as { request_inline: string } | undefined)?.request_inline ?? null;
const storeRequest = (db: DatabaseSync, invocationId: string, request: string | null): void => { if (request !== null) db.prepare("INSERT INTO invocation_requests (invocation_id, request_inline) VALUES (?, ?)").run(invocationId, request); };
const conductorAddress = (resourceAddress: string): boolean => {
  try {
    const address = parseWireValue(JSON.parse(resourceAddress) as unknown);
    return address !== undefined && isWireObject(address) && (address.schema === "ConductorAddressV1" || address.schema === "ConductorCallbackAddressV1");
  } catch { return false; }
};
/** A remote catalogue summary is authority truth and must never enter local invocation storage. */
const containsHostedSummary = (canonical: string): boolean => {
  let parsed: WireValue | undefined;
  try { parsed = parseWireValue(JSON.parse(canonical) as unknown); } catch { return true; }
  if (parsed === undefined) return true;
  const pending: WireValue[] = [parsed];
  let remaining = 100_000;
  while (pending.length > 0 && remaining-- > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) { pending.push(...value); continue; }
    if (!isWireObject(value)) continue;
    const address = value.address;
    if (isWireText(value.label) && isWireText(value.description) && isWireObject(address) && address.schema === "ResourceAddressV1" && address.authorityId === "enclavis") return true;
    pending.push(...Object.values(value).filter((item): item is WireValue => item !== undefined));
  }
  return remaining < 0;
};
const rejectHostedConductorProjection = (db: DatabaseSync, outcome: InvocationResultV1): void => {
  if (outcome.status !== "completed" || outcome.output.kind !== "inline_json") return;
  const invocation = row(db, outcome.invocationId);
  if (invocation !== undefined && conductorAddress(invocation.resource_address) && containsHostedSummary(outcome.output.canonicalJson)) throw new Error("connectd refused to persist hosted catalogue summaries in a Conductor invocation");
};
// An ended call keeps a note in place of its request (v126, v130), so its input digest alone proves a retry is the same work.
const same = (value: InvocationRow, identity: InvocationIdentity, stored: string | null): boolean => value.attachment_id === identity.request.attachmentId && value.client_request_id === identity.request.clientRequestId && value.resource_address === identity.resourceAddress && value.catalogue_revision === identity.request.catalogueRevision && value.input_digest === identity.inputDigest && value.parent_invocation_id === (identity.parentInvocationId ?? null) && value.child_ordinal === (identity.childOrdinal ?? null) && (stored === null || identity.requestInline === null || stored === identity.requestInline || ended.has(value.lifecycle_state));
const continuation = (value: InvocationRow): InvocationContinuationV1 | undefined => value.lifecycle_state === "approval_pending" && value.continuation_id !== null && value.continuation_kind === "approval" && value.continuation_digest !== null && value.continuation_prompt !== null ? { schema: "InvocationContinuationV1", status: "continuation", invocationId: value.invocation_id, continuationId: value.continuation_id, continuationKind: "approval", decisionDigest: value.continuation_digest, prompt: value.continuation_prompt } : undefined;
const replay = (value: InvocationRow): InvocationOutcomeV1 => {
  const pending = continuation(value); if (pending !== undefined) return pending;
  if (value.lifecycle_state === "succeeded" && value.result_sha256 !== null && value.result_media_type !== null && value.result_size !== null) {
    const output = value.result_inline !== null ? { kind: "inline_json" as const, canonicalJson: value.result_inline, sha256: value.result_sha256, mediaType: "application/json" as const, size: value.result_size } : value.result_artifact_id !== null ? { kind: "artifact" as const, artifactId: value.result_artifact_id, sha256: value.result_sha256, mediaType: value.result_media_type, size: value.result_size } : undefined;
    if (output !== undefined) return { schema: "InvocationResultV1", status: "completed", invocationId: value.invocation_id, output };
  }
  if (value.lifecycle_state === "failed" && value.failure_reason !== null && value.failure_message !== null) return { schema: "InvocationResultV1", status: "failed", invocationId: value.invocation_id, reason: value.failure_reason, message: value.failure_message };
  return { schema: "InvocationResultV1", status: "effect_unknown", invocationId: value.invocation_id, reconciliationId: value.reconciliation_id ?? value.invocation_id, reason: value.effect_reason ?? "process_crash" };
};

/**
 * Every way a call's lifecycle_state may change after beginInvocation writes it
 * as accepted, and who may cause it. This module is the only writer of the
 * column, and every write is one guarded compare and swap through `move`.
 */
const transitions = {
  /** A caller takes accepted work to send it. */
  claim: [["accepted", "dispatching"]],
  /** A call, or a program for its step, waits for the person. */
  ask: [["accepted", "approval_pending"], ["dispatching", "approval_pending"]],
  /** The person answers Allow or Deny. */
  answer: [["approval_pending", "accepted"], ["approval_pending", "failed"]],
  /** A call ends: refused before it was sent, or with what sending it did. */
  settle: [["accepted", "failed"], ["dispatching", "succeeded"], ["dispatching", "failed"], ["dispatching", "effect_unknown"]],
  /** A wait nobody can answer any more ends: expiry, cancel, a rule change, a detached harness. */
  refuse: [["approval_pending", "failed"]],
  /** The start-up sweep: a run between saved steps goes on; what cannot run again ends. */
  restart: [["dispatching", "accepted"], ["accepted", "failed"], ["approval_pending", "failed"]],
  /** A trusted provider adapter learns what an unknown effect did. */
  reconcile: [["effect_unknown", "succeeded"], ["effect_unknown", "failed"]],
} as const satisfies Record<string, readonly (readonly [LifecycleState, LifecycleState])[]>;
const lifecycle = durableLifecycle<LifecycleState, keyof typeof transitions>({ table: "invocations", key: "invocation_id", state: "lifecycle_state", noun: "an invocation", transitions });
const ended = new Set<LifecycleState>(["succeeded", "failed", "effect_unknown"]);
const move: typeof lifecycle.move = (db, cause, from, to, ...rest) => {
  const moved = lifecycle.move(db, cause, from, to, ...rest);
  if (ended.has(to)) flushLoginPages(db, moved);
  // Only a winning settlement can retire the step journal and its send barriers.
  if (cause === "settle") for (const id of moved) clearSteps(db, id);
  return moved;
};
/** Resolves when the call's lifecycle next moves, or after `ms`, whichever comes first. */
export const invocationMoved = lifecycle.moved;

/** What a harness hears when the owner pressed Undo on its call. */
/** The most canonical input a harness's tool call may carry, so it can be resumed after a restart. */
export const TOOL_INPUT_BYTES = 64 * 1024;
/** A run Connect's own schedule runner starts may carry up to the inline request column's 1 MiB, so a call the hosted webhook door took runs. A larger call is refused before it waits. */
export const RUN_INPUT_BYTES = 1_048_576;
export const UNDONE_TEXT = "The owner cancelled this call in Connect, so it did not run.";
const OWNER_DENIED_TEXT = "the owner denied this invocation";
/**
 * A call that ended before it ran without the person's own No holds no answer:
 * nobody answered, the harness stopped waiting, it expired or was cancelled,
 * Connect restarted or paused, or the rules changed. A later identical call
 * asks again. Only a call that ran, or one the person denied or undid, answers again.
 */
export const endedWithoutAnswer = (db: DatabaseSync, invocationId: string): boolean => {
  const value = row(db, invocationId);
  return value?.lifecycle_state === "failed" && value.parent_invocation_id === null && (value.failure_reason === "permission_denied" || value.failure_reason === "cancelled" || value.failure_reason === "policy_changed")
    && value.failure_message !== OWNER_DENIED_TEXT && value.failure_message !== UNDONE_TEXT;
};

/** Creates the call as accepted, the one lifecycle write outside `move`, or returns its one durable successor. */
export const beginInvocation = (db: DatabaseSync, identity: InvocationIdentity, at: string): BeginInvocation => {
  const sameRequest = db.prepare("SELECT invocation_id FROM invocations WHERE attachment_id = ? AND client_request_id = ?").get(identity.request.attachmentId, identity.request.clientRequestId) as { invocation_id?: string } | undefined;
  if (sameRequest?.invocation_id !== undefined && sameRequest.invocation_id !== identity.invocationId) return { status: "conflict", invocationId: identity.invocationId };
  const existing = row(db, identity.invocationId);
  if (existing !== undefined) {
    const stored = storedRequest(db, identity.invocationId);
    if (!same(existing, identity, stored)) return { status: "conflict", invocationId: identity.invocationId };
    // A V18 accepted row may learn its exact request only from a retry which
    // proved its identity. It can never learn one after dispatch.
    if (existing.lifecycle_state === "accepted" && stored === null) storeRequest(db, identity.invocationId, identity.requestInline);
    return existing.lifecycle_state === "accepted" ? { status: "accepted", invocationId: identity.invocationId } : { status: "replay", outcome: replay(existing) };
  }
  db.exec("SAVEPOINT begin_invocation");
  try {
    db.prepare("INSERT INTO invocations (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?)").run(identity.invocationId, identity.request.attachmentId, identity.request.clientRequestId, identity.resourceAddress, identity.request.catalogueRevision, identity.inputDigest, identity.policyContext, identity.parentInvocationId ?? null, identity.childOrdinal ?? null, at, at);
    storeRequest(db, identity.invocationId, identity.requestInline);
    db.exec("RELEASE begin_invocation");
  } catch (error) { db.exec("ROLLBACK TO begin_invocation"); db.exec("RELEASE begin_invocation"); throw error; }
  traceMark(identity.invocationId, "begun");
  return { status: "accepted", invocationId: identity.invocationId };
};

const attemptId = (invocationId: string, attempt: number): string => createHash("sha256").update(`${invocationId}:${attempt}`).digest("hex");
/** How long a conversation keeps its account when its route names no lifetime. */
const defaultAffinitySeconds = 3600;
const affinityDigest = (key: string, input: ModelInvocationAdmissionInput): string => createHash("sha256").update(JSON.stringify({ key, attachmentId: input.identity.request.attachmentId, attachmentGeneration: input.attachmentGeneration ?? 0, routeId: input.routeId, routeGeneration: input.routeGeneration })).digest("hex");
const affinitySeconds = (route: ModelRouteGenerationRow): number | undefined => route.policy.affinity?.enabled === false ? undefined : route.policy.affinity?.ttlSeconds ?? defaultAffinitySeconds;
const boundTarget = (db: DatabaseSync, route: ModelRouteGenerationRow, digest: string, at: string): ModelRouteTargetV1 | undefined => {
  // SAFETY: the query reads one primary-key row and projects three typed columns.
  const bound = db.prepare("SELECT connection_id, connection_generation, upstream_model_id FROM model_route_affinity WHERE affinity_digest = ? AND expires_at > ?").get(digest, at) as { connection_id: string; connection_generation: number; upstream_model_id: string } | undefined;
  return bound === undefined ? undefined : route.targets.find((target) => target.connectionId === bound.connection_id && target.connectionGeneration === bound.connection_generation && target.upstreamModelId === bound.upstream_model_id);
};
/** Binds the conversation to the account it now uses; every turn pushes the expiry forward. */
const bindAffinity = (db: DatabaseSync, digest: string, target: ModelRouteTargetV1, at: string, seconds: number): string => {
  const expiresAt = new Date(Date.parse(at) + seconds * 1000).toISOString();
  db.prepare("DELETE FROM model_route_affinity WHERE expires_at <= ?").run(at);
  db.prepare("INSERT INTO model_route_affinity (affinity_digest, connection_id, connection_generation, upstream_model_id, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (affinity_digest) DO UPDATE SET connection_id = excluded.connection_id, connection_generation = excluded.connection_generation, upstream_model_id = excluded.upstream_model_id, expires_at = excluded.expires_at").run(digest, target.connectionId, target.connectionGeneration, target.upstreamModelId, expiresAt);
  return expiresAt;
};

type MutableModelUsageFact = { -readonly [Key in keyof ModelUsageV1]: ModelUsageV1[Key] };
type MutableModelAttemptFact = { -readonly [Key in keyof ModelAttemptFactV1]: ModelAttemptFactV1[Key] };

const parseModelUsage = (value: WireObject): ModelUsageV1 | undefined => {
  const fields = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "cacheWriteLongTokens", "reasoningTokens", "costUsd", "audioSeconds", "inputCharacters"] as const;
  const result: MutableModelUsageFact = {};
  for (const field of fields) {
    const next = value[field];
    if (next !== undefined && (!isWireNumber(next) || !Number.isFinite(next) || next < 0)) return undefined;
    if (isWireNumber(next)) result[field] = next;
  }
  return result;
};

const parseProviderNoEffect = (value: WireValue): ProviderNoEffectFactV1 | undefined => {
  if (!isWireObject(value) || value.schema !== "ProviderNoEffectEvidenceV1" || !isWireText(value.provider) || !isWireText(value.dialect) || !isWireText(value.code) || value.code.length < 1 || value.code.length > 64 || !/^[\x21-\x7e]+$/.test(value.code) || value.source !== "structured_error_code") return undefined;
  const dialect: ModelDialectV1 | undefined = value.dialect === "openai_chat" || value.dialect === "openai_responses" || value.dialect === "anthropic_messages" ? value.dialect : undefined;
  return dialect === undefined ? undefined : { schema: "ProviderNoEffectEvidenceV1", provider: value.provider, dialect, code: value.code, source: "structured_error_code" };
};

const parseAttemptPrice = (value: WireValue): AttemptPriceV1 | undefined => {
  if (!isWireObject(value) || (value.source !== "feed" && value.source !== "built_in") || !isWireText(value.revision) || value.revision.length < 1 || value.revision.length > 256) return undefined;
  const cost = value.estimatedCostUsd, savings = value.cacheSavingsUsd;
  if ((cost !== undefined && !(isWireNumber(cost) && Number.isFinite(cost) && cost >= 0)) || (savings !== undefined && !(isWireNumber(savings) && Number.isFinite(savings)))) return undefined;
  return { source: value.source, revision: value.revision, ...(isWireNumber(cost) ? { estimatedCostUsd: cost } : {}), ...(isWireNumber(savings) ? { cacheSavingsUsd: savings } : {}) };
};

const parseAttemptFailure = (value: WireValue): ModelAttemptFailureV1 | undefined =>
  isWireObject(value) && isWireText(value.reason) && /^[a-z_]{1,64}$/.test(value.reason) && isWireText(value.message) && value.message.length > 0 && value.message.length <= 2048 && Object.keys(value).length === 2 ? { reason: value.reason, message: value.message } : undefined;

const parseTerminalClass = (value: WireValue | undefined): ModelAttemptFactV1["terminalClass"] | undefined => value === undefined ? undefined : value === "success" || value === "provider_refusal" || value === "provider_failure" || value === "local_failure" || value === "partial_stream" || value === "effect_unknown" ? value : undefined;

const canonicalUtc = (value: WireValue | undefined): value is string => isWireText(value) && value.length === 24 && value.endsWith("Z") && new Date(value).toISOString() === value;
const nonemptyText = (value: WireValue | undefined): value is string => isWireText(value) && value.length > 0;
const isLifecycleState = (value: WireValue | undefined): value is LifecycleState => value === "accepted" || value === "approval_pending" || value === "dispatching" || value === "succeeded" || value === "failed" || value === "effect_unknown";
const modelAttempts = (serialized: string, invocationId: string): readonly ModelAttemptFactV1[] | undefined => {
  try {
    const parsed = parseWireValue(JSON.parse(serialized));
    if (!isWireArray(parsed) || parsed.length > 16) return undefined;
    if (parsed.length === 0) return [];
    const attempts = parsed.map((value, index) => {
      if (!isWireObject(value) || value.schema !== "ModelAttemptFactV1" || value.attempt !== index || !isWireNumber(value.attempt) || !Number.isSafeInteger(value.attempt) || value.attempt < 0 || value.attempt > 15 || value.attemptId !== attemptId(invocationId, index) || !nonemptyText(value.attemptId) || !isWireText(value.status) || (value.status !== "admitted" && value.status !== "settled") || !nonemptyText(value.connectionId) || !isWireNumber(value.connectionGeneration) || !Number.isSafeInteger(value.connectionGeneration) || value.connectionGeneration <= 0 || !nonemptyText(value.upstreamModelId) || !canonicalUtc(value.admittedAt) || !isWireBoolean(value.outputStarted)) throw new Error("invalid model attempt");
      const status = value.status === "admitted" ? "admitted" : "settled";
      const terminalClass = parseTerminalClass(value.terminalClass);
      if (value.terminalClass !== undefined && terminalClass === undefined) throw new Error("invalid model attempt terminal class");
      const usage = value.usage === undefined ? undefined : isWireObject(value.usage) ? parseModelUsage(value.usage) : undefined;
      if (value.usage !== undefined && usage === undefined) throw new Error("invalid model usage");
      const price = value.price === undefined ? undefined : parseAttemptPrice(value.price);
      if (value.price !== undefined && price === undefined) throw new Error("invalid model attempt price");
      const providerNoEffect = value.providerNoEffect === undefined ? undefined : parseProviderNoEffect(value.providerNoEffect);
      if (value.providerNoEffect !== undefined && providerNoEffect === undefined) throw new Error("invalid provider no-effect fact");
      const failure = value.failure === undefined ? undefined : parseAttemptFailure(value.failure);
      if (value.failure !== undefined && (failure === undefined || status !== "settled")) throw new Error("invalid model attempt failure");
      if (value.billing !== undefined && value.billing !== "plan" && value.billing !== "pay_per_token") throw new Error("invalid model attempt billing");
      const providerStatus = value.providerStatus;
      if (providerStatus !== undefined && (!isWireNumber(providerStatus) || !Number.isSafeInteger(providerStatus) || providerStatus < 100 || providerStatus > 599)) throw new Error("invalid provider status");
      const providerRetryAfterMs = value.providerRetryAfterMs;
      if (providerRetryAfterMs !== undefined && (!isWireNumber(providerRetryAfterMs) || !Number.isSafeInteger(providerRetryAfterMs) || providerRetryAfterMs < 0 || providerRetryAfterMs > 3_600_000)) throw new Error("invalid provider retry-after");
      const settledAt = value.settledAt === undefined ? undefined : canonicalUtc(value.settledAt) ? value.settledAt : undefined;
      const outputStartedAt = value.outputStartedAt === undefined ? undefined : canonicalUtc(value.outputStartedAt) ? value.outputStartedAt : undefined;
      const providerRequestId = value.providerRequestId === undefined ? undefined : isWireText(value.providerRequestId) && value.providerRequestId.length <= 256 && /^[\x21-\x7e]+$/.test(value.providerRequestId) ? value.providerRequestId : undefined;
      const affinityDigest = value.affinityDigest === undefined ? undefined : isWireText(value.affinityDigest) && /^[0-9a-f]{64}$/.test(value.affinityDigest) ? value.affinityDigest : undefined;
      const affinityExpiresAt = value.affinityExpiresAt === undefined ? undefined : canonicalUtc(value.affinityExpiresAt) ? value.affinityExpiresAt : undefined;
      if (value.settledAt !== undefined && settledAt === undefined) throw new Error("invalid model attempt settled timestamp");
      if (value.outputStartedAt !== undefined && outputStartedAt === undefined) throw new Error("invalid model attempt output timestamp");
      if (value.providerRequestId !== undefined && providerRequestId === undefined) throw new Error("invalid provider request id");
      if ((value.affinityDigest !== undefined || value.affinityExpiresAt !== undefined) && (affinityDigest === undefined || affinityExpiresAt === undefined)) throw new Error("invalid model attempt affinity");
      if (status === "admitted" && (settledAt !== undefined || terminalClass !== undefined || providerRequestId !== undefined || usage !== undefined || price !== undefined || providerStatus !== undefined || providerRetryAfterMs !== undefined || providerNoEffect !== undefined)) throw new Error("invalid admitted model attempt");
      if (status === "settled" && (settledAt === undefined || terminalClass === undefined)) throw new Error("invalid settled model attempt");
      if (value.outputStarted !== (outputStartedAt !== undefined)) throw new Error("invalid model attempt output boundary");
      if (index > 0 && (value.affinityDigest !== undefined || value.affinityExpiresAt !== undefined)) throw new Error("invalid model attempt affinity position");
      const result: MutableModelAttemptFact = { schema: "ModelAttemptFactV1", attempt: value.attempt, attemptId: value.attemptId, status, connectionId: value.connectionId, connectionGeneration: value.connectionGeneration, upstreamModelId: value.upstreamModelId, admittedAt: value.admittedAt, outputStarted: value.outputStarted };
      if (settledAt !== undefined) result.settledAt = settledAt;
      if (outputStartedAt !== undefined) result.outputStartedAt = outputStartedAt;
      if (terminalClass !== undefined) result.terminalClass = terminalClass;
      if (providerRequestId !== undefined) result.providerRequestId = providerRequestId;
      if (usage !== undefined) result.usage = usage;
      if (price !== undefined) result.price = price;
      if (value.billing !== undefined) result.billing = value.billing;
      if (isWireNumber(providerStatus)) result.providerStatus = providerStatus;
      if (isWireNumber(providerRetryAfterMs)) result.providerRetryAfterMs = providerRetryAfterMs;
      if (providerNoEffect !== undefined) result.providerNoEffect = providerNoEffect;
      if (failure !== undefined) result.failure = failure;
      if (affinityDigest !== undefined) result.affinityDigest = affinityDigest;
      if (affinityExpiresAt !== undefined) result.affinityExpiresAt = affinityExpiresAt;
      return result;
    });
    for (const [index, attempt] of attempts.entries()) {
      if (index < attempts.length - 1 && (attempt.status !== "settled" || attempt.outputStarted || attempt.outputStartedAt !== undefined || (attempt.terminalClass !== "provider_failure" && attempt.terminalClass !== "provider_refusal" && attempt.terminalClass !== "local_failure"))) throw new Error("invalid non-final model attempt");
    }
    return attempts;
  } catch { return undefined; }
};
const leaseAttempts = (value: Pick<InvocationRow, "invocation_id" | "model_attempt_format" | "model_attempts_json" | "lifecycle_state">): readonly ModelAttemptFactV1[] | undefined => {
  if (value.model_attempt_format !== "lease_v1") return undefined;
  const attempts = modelAttempts(value.model_attempts_json, value.invocation_id);
  const final = attempts?.at(-1);
  if (attempts === undefined || final === undefined) return undefined;
  if (value.lifecycle_state === "dispatching") return final.status === "admitted" ? attempts : undefined;
  if (value.lifecycle_state === "succeeded" || value.lifecycle_state === "failed" || value.lifecycle_state === "effect_unknown") return final.status === "settled" ? attempts : undefined;
  return undefined;
};
const requireLeaseAttempts = (value: Pick<InvocationRow, "invocation_id" | "model_attempt_format" | "model_attempts_json" | "lifecycle_state">): readonly ModelAttemptFactV1[] | undefined => {
  if (value.model_attempt_format !== "lease_v1") return undefined;
  const attempts = leaseAttempts(value);
  if (attempts === undefined) throw new Error("connectd found invalid lease model attempt history");
  return attempts;
};
/* How a model connection is paid for, read from its profile: when an attempt is admitted, and before Brain's spend hold. */
export const connectionBilling = (db: DatabaseSync, connectionId: string): "plan" | "pay_per_token" => {
  const row = db.prepare("SELECT subscription_profile, endpoint, account_label FROM model_connections WHERE connection_id = ?").get(connectionId) as { subscription_profile: string; endpoint: string; account_label: string | null } | undefined;
  return row !== undefined && isPlan({ subscriptionProfile: row.subscription_profile, endpoint: row.endpoint, accountLabel: row.account_label ?? undefined }) ? "plan" : "pay_per_token";
};

/**
 * Marks as plan calls the attempts admitted as paid per token before Connect knew an OpenCode Go
 * key is a plan. Only an attempt whose own connection is a Go key is touched; a connection's
 * address and sign in are written once and never change, so the row proves how the call was paid.
 * Like the price backfill it writes the attempt rows once at start and can run again.
 */
export const billEarlierGoAttemptsAsPlan = (db: DatabaseSync): number => {
  // SAFETY: the named columns of model_connections.
  const rows = db.prepare("SELECT connection_id, subscription_profile, endpoint, account_label FROM model_connections").all() as Array<{ connection_id: string; subscription_profile: string; endpoint: string; account_label: string | null }>;
  const goKeys = rows.filter((row) => isGoKey({ subscriptionProfile: row.subscription_profile, endpoint: row.endpoint, accountLabel: row.account_label ?? undefined })).map((row) => row.connection_id);
  if (goKeys.length === 0) return 0;
  return Number(db.prepare("UPDATE invocation_attempts SET billing = 'plan' WHERE billing = 'pay_per_token' AND connection_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(goKeys)).changes);
};
const settleAttemptFact = (db: DatabaseSync, attempt: ModelAttemptFactV1, at: string, terminalClass: ModelAttemptFactV1["terminalClass"], settlement?: Partial<Pick<ModelAttemptSettlement, "outputStarted">> & Pick<ModelAttemptSettlement, "providerRequestId" | "usage" | "providerStatus" | "providerRetryAfterMs" | "providerNoEffect" | "failure" | "price">): ModelAttemptFactV1 => {
  const settled: MutableModelAttemptFact = { ...attempt, status: "settled", settledAt: at, terminalClass, outputStarted: attempt.outputStarted || settlement?.outputStarted === true };
  if (settled.outputStarted && settled.outputStartedAt === undefined) settled.outputStartedAt = at;
  if (settlement?.providerRequestId !== undefined) settled.providerRequestId = settlement.providerRequestId;
  if (settlement?.usage !== undefined) settled.usage = settlement.usage;
  // The price the answer already reported, null when it had none; otherwise priced here. A price that cannot be read never stops a call from settling.
  let price: AttemptPriceV1 | undefined;
  try { price = settlement?.price === undefined ? priceAttempt(db, attempt.connectionId, attempt.upstreamModelId, settled.usage) : settlement.price ?? undefined; } catch { price = undefined; }
  if (price !== undefined) settled.price = price;
  if (settlement?.providerStatus !== undefined) settled.providerStatus = settlement.providerStatus;
  if (settlement?.providerRetryAfterMs !== undefined) settled.providerRetryAfterMs = settlement.providerRetryAfterMs;
  if (settlement?.providerNoEffect !== undefined) settled.providerNoEffect = settlement.providerNoEffect;
  if (settlement?.failure !== undefined) settled.failure = settlement.failure;
  return settled;
};

/** Atomically freezes the current route target before a model request leaves Connect. */
export const admitModelInvocation = (db: DatabaseSync, input: ModelInvocationAdmissionInput, at: string, isEligible: (target: ModelRouteTargetV1, at: string) => boolean): ModelAdmissionResult => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const begun = beginInvocation(db, input.identity, at);
    if (begun.status !== "accepted") { db.exec("COMMIT"); return begun; }
    const route = currentModelRoute(db, input.routeId, input.modelId);
    if (route === undefined || input.routeGeneration !== route.generation || route.modelId !== input.modelId) { db.exec("ROLLBACK"); return { status: "refused", reason: "stale_route" }; }
    const seconds = affinitySeconds(route);
    const digest = input.affinityKey === undefined || seconds === undefined ? undefined : affinityDigest(input.affinityKey, input);
    const bound = digest === undefined ? undefined : boundTarget(db, route, digest, at);
    const preferred = bound !== undefined && modelRouteTargetIsEligible(db, bound, at, isEligible) ? bound : undefined;
    const target = preferred ?? selectModelRouteTarget(db, route, false, at, undefined, isEligible);
    if (target === undefined) { db.exec("ROLLBACK"); return { status: "refused", reason: "target_unavailable" }; }
    // SAFETY: this query selects one SQLite row; the only field consumed below is the nullable model_key value.
    const selected = db.prepare("SELECT model_key FROM model_connections WHERE connection_id = ? AND generation = ? AND lifecycle_state = 'connected' AND enabled = 1").get(target.connectionId, target.connectionGeneration) as { model_key?: string | null } | undefined;
    const modelKeyMatches = selected?.model_key === target.upstreamModelId;
    const catalogueMatches = db.prepare("SELECT 1 AS present FROM model_catalogue WHERE connection_id = ? AND connection_generation = ? AND operation_key = ?").get(target.connectionId, target.connectionGeneration, target.upstreamModelId) !== undefined;
    if (selected === undefined || (!modelKeyMatches && !catalogueMatches)) { db.exec("ROLLBACK"); return { status: "refused", reason: "target_unavailable" }; }
    const affinity = digest === undefined || seconds === undefined ? {} : { affinityDigest: digest, affinityExpiresAt: bindAffinity(db, digest, target, at, seconds) };
    const initial: ModelAttemptFactV1 = { schema: "ModelAttemptFactV1", attempt: 0, attemptId: attemptId(input.identity.invocationId, 0), status: "admitted", connectionId: target.connectionId, connectionGeneration: target.connectionGeneration, upstreamModelId: target.upstreamModelId, admittedAt: at, outputStarted: false, billing: connectionBilling(db, target.connectionId), ...affinity };
    const changed = move(db, "claim", ["accepted"], "dispatching", "model_attempt_format = 'lease_v1', route_id = ?, route_generation = ?, selected_connection_id = ?, selected_connection_generation = ?, selected_upstream_model_id = ?, model_attempts_json = ?, updated_at = ?", "invocation_id = ? AND model_attempt_format = 'legacy' AND model_attempts_json = '[]'", route.routeId, route.generation, target.connectionId, target.connectionGeneration, target.upstreamModelId, JSON.stringify([initial]), at, input.identity.invocationId).length;
    if (changed !== 1) throw new Error(`connectd could not atomically admit model invocation ${input.identity.invocationId}`);
    db.exec("COMMIT");
    noteModelRouteAdmission(db, route);
    return { status: "accepted", invocationId: input.identity.invocationId, route, target };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
};

/** Marks the current attempt's output boundary before any downstream byte. */
export const markModelOutputStarted = (db: DatabaseSync, invocationId: string, expectedAttemptId: string, at: string): boolean => {
  // Once the boundary is durable, every later chunk is already covered by it.
  // Avoid taking a write transaction for each progressive network read.
  const observed = row(db, invocationId);
  const observedAttempt = observed?.model_attempt_format === "lease_v1" ? requireLeaseAttempts(observed)?.at(-1) : undefined;
  if (observed?.model_attempt_format === "lease_v1" && observed?.lifecycle_state === "dispatching" && observedAttempt?.status === "admitted" && observedAttempt.attemptId === expectedAttemptId && observedAttempt.outputStarted) return true;
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = row(db, invocationId);
    const attempts = existing === undefined ? undefined : requireLeaseAttempts(existing);
    const current = attempts?.at(-1);
    if (existing?.lifecycle_state !== "dispatching" || current?.status !== "admitted" || current.attemptId !== expectedAttemptId) { db.exec("ROLLBACK"); return false; }
    const updated = { ...current, outputStarted: true, outputStartedAt: current.outputStartedAt ?? at };
    const facts = attempts ?? [];
    const changed = db.prepare("UPDATE invocations SET model_attempts_json = ?, updated_at = ? WHERE invocation_id = ? AND model_attempt_format = 'lease_v1' AND lifecycle_state = 'dispatching' AND model_attempts_json = ?").run(JSON.stringify([...facts.slice(0, -1), updated]), at, invocationId, existing.model_attempts_json).changes;
    if (changed !== 1) { db.exec("ROLLBACK"); return false; }
    db.exec("COMMIT"); return true;
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
};

/** Reserves the next distinct target only after a proved no-effect result. */
export const retryModelInvocation = (db: DatabaseSync, invocationId: string, expectedAttemptId: string, at: string, settlement: (Pick<ModelAttemptSettlement, "providerRequestId" | "usage" | "providerStatus" | "providerRetryAfterMs" | "providerNoEffect" | "failure"> & Partial<Pick<ModelAttemptSettlement, "terminalClass">>) | undefined, isEligible: (target: ModelRouteTargetV1, at: string) => boolean): ModelAdmissionResult => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = row(db, invocationId);
    const attempts = existing === undefined ? undefined : requireLeaseAttempts(existing);
    const last = attempts?.at(-1);
    if (existing === undefined || attempts === undefined || last === undefined || last.attemptId !== expectedAttemptId || existing.lifecycle_state !== "dispatching" || last.status !== "admitted" || last.outputStarted || existing.route_id === null || existing.route_generation === null) { db.exec("ROLLBACK"); return { status: "refused", reason: "target_unavailable" }; }
    const route = currentModelRoute(db, existing.route_id, last.upstreamModelId);
    if (route === undefined || route.generation !== existing.route_generation || attempts.length >= route.policy.maxPhysicalAttempts) { db.exec("ROLLBACK"); return { status: "refused", reason: "target_unavailable" }; }
    const excluded = new Set(attempts.map((attempt) => `${attempt.connectionId}\u0000${attempt.connectionGeneration}\u0000${attempt.upstreamModelId}`));
    const selected = selectModelRouteTarget(db, route, true, at, excluded, isEligible);
    if (selected === undefined) { db.exec("ROLLBACK"); return { status: "refused", reason: "target_unavailable" }; }
    const settled = settleAttemptFact(db, last, at, settlement?.terminalClass ?? "provider_failure", settlement);
    const next: ModelAttemptFactV1 = { schema: "ModelAttemptFactV1", attempt: attempts.length, attemptId: attemptId(invocationId, attempts.length), status: "admitted", connectionId: selected.connectionId, connectionGeneration: selected.connectionGeneration, upstreamModelId: selected.upstreamModelId, admittedAt: at, outputStarted: false, billing: connectionBilling(db, selected.connectionId) };
    const updated = [...attempts.slice(0, -1), settled, next];
    const digest = attempts[0]?.affinityDigest, seconds = affinitySeconds(route);
    if (digest !== undefined && seconds !== undefined) bindAffinity(db, digest, selected, at, seconds);
    const changed = db.prepare("UPDATE invocations SET selected_connection_id = ?, selected_connection_generation = ?, selected_upstream_model_id = ?, model_attempts_json = ?, updated_at = ? WHERE invocation_id = ? AND model_attempt_format = 'lease_v1' AND lifecycle_state = 'dispatching' AND model_attempts_json = ?").run(selected.connectionId, selected.connectionGeneration, selected.upstreamModelId, JSON.stringify(updated), at, invocationId, existing.model_attempts_json).changes;
    if (changed !== 1) throw new Error(`connectd could not atomically reserve retry for invocation ${invocationId}`);
    db.exec("COMMIT"); return { status: "accepted", invocationId, route, target: selected };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
};

export const currentModelAttempt = (db: DatabaseSync, invocationId: string): ModelAttemptFactV1 | undefined => {
  const existing = row(db, invocationId);
  const attempts = existing === undefined ? undefined : requireLeaseAttempts(existing);
  return attempts?.at(-1);
};

/** Records the terminal state of the frozen physical attempt without changing its target. */
export const settleModelInvocation = (db: DatabaseSync, invocationId: string, expectedAttemptId: string, settlement: ModelAttemptSettlement, at: string, artifacts?: ArtifactStore): InvocationOutcomeV1 => {
  // SAFETY: the query projects only the nullable model_attempts_json column from one invocation row.
  const stored = db.prepare("SELECT model_attempts_json, model_attempt_format, lifecycle_state, invocation_id FROM invocations WHERE invocation_id = ? AND lifecycle_state = 'dispatching'").get(invocationId) as Pick<InvocationRow, "model_attempts_json" | "model_attempt_format" | "lifecycle_state" | "invocation_id"> | undefined;
  if (stored?.model_attempts_json === undefined || stored.model_attempt_format !== "lease_v1") return replayInvocation(db, invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: invocationId, reason: "process_crash" };
  const attempts = leaseAttempts(stored);
  const attempt = attempts?.at(-1);
  if (attempts === undefined || attempt === undefined || attempt.status !== "admitted" || attempt.attemptId !== expectedAttemptId) throw new Error("connectd found invalid model attempt facts");
  let result: ModelAttemptSettlement["result"];
  try { result = settlement.terminalClass === "success" && settlement.result !== undefined && canonicalJson(JSON.parse(settlement.result.canonicalJson)) === settlement.result.canonicalJson ? settlement.result : undefined; } catch { result = undefined; }
  const resultSize = result === undefined ? undefined : Buffer.byteLength(result.canonicalJson);
  const inline = result !== undefined && resultSize !== undefined && resultSize <= maximumInlineResultBytes ? result : undefined;
  // A large JSON answer, like a stream, must never commit without its model
  // invocation. Generic artifact readers rely on that ownership record.
  if (!settlement.artifact && result && !inline && artifacts) {
    db.exec("SAVEPOINT model_json");
    try {
      const artifact = artifacts.putJson(result.canonicalJson, at);
      const outcome = settleModelInvocation(db, invocationId, expectedAttemptId, { ...settlement, artifact }, at, artifacts);
      if (outcome.status !== "completed" || outcome.output.kind !== "artifact" || outcome.output.artifactId !== artifact.artifactId) db.exec("ROLLBACK TO model_json");
      db.exec("RELEASE model_json");
      return outcome;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK TO model_json; RELEASE model_json");
      throw error;
    }
  }
  const artifact = settlement.artifact;
  const replayable = inline !== undefined || artifact !== undefined;
  const outputStarted = attempt.outputStarted || settlement.outputStarted;
  const uncertain = outputStarted || settlement.terminalClass === "partial_stream" || settlement.terminalClass === "effect_unknown" || result !== undefined;
  const lifecycle = settlement.terminalClass === "success" && replayable ? "succeeded" : uncertain ? "effect_unknown" : "failed";
  const outputDigest = inline === undefined ? artifact?.sha256 ?? null : createHash("sha256").update(inline.canonicalJson).digest("hex");
  const failureReason = lifecycle === "failed" ? "dispatch_failed" : null;
  // A request Connect refused before sending, or one the provider refused for a cause Connect knows, keeps that cause, not a guess that the model was silent.
  const failureMessage = lifecycle === "failed" ? settlement.failureMessage?.slice(0, 2048) || "The model did not answer." : null;
  const reconciliationId = lifecycle === "effect_unknown" ? invocationId : null;
  const effectReason = lifecycle === "effect_unknown" ? settlement.effectReason ?? "connection_lost" : null;
  const settledAttempt = settleAttemptFact(db, attempt, at, settlement.terminalClass, { ...settlement, outputStarted });
  move(db, "settle", ["dispatching"], lifecycle, "model_attempts_json = ?, result_inline = ?, result_artifact_id = ?, result_sha256 = ?, result_media_type = ?, result_size = ?, failure_reason = ?, failure_message = ?, reconciliation_id = ?, effect_reason = ?, updated_at = ?", "invocation_id = ? AND model_attempt_format = 'lease_v1' AND model_attempts_json = ?", JSON.stringify([...attempts.slice(0, -1), settledAttempt]), inline?.canonicalJson ?? null, artifact?.artifactId ?? null, outputDigest, inline?.mediaType ?? artifact?.mediaType ?? null, inline === undefined ? artifact?.size ?? null : Buffer.byteLength(inline.canonicalJson), failureReason, failureMessage, reconciliationId, effectReason, at, invocationId, stored.model_attempts_json);
  return replayInvocation(db, invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: invocationId, reason: "process_crash" };
};

/** The attach check's own call: it stays in Activity under its own name and counts for no usage. */
/** How long a call waited on the tool itself, added up over its tries, so Activity can tell it apart from Connect's own time. */
export const recordUpstreamWait = (db: DatabaseSync, invocationId: string, ms: number): void => { db.prepare("UPDATE invocations SET upstream_ms = COALESCE(upstream_ms, 0) + ? WHERE invocation_id = ?").run(Math.max(0, Math.round(ms)), invocationId); };
export const markConnectionCheck = (db: DatabaseSync, invocationId: string): void => { db.prepare("UPDATE invocations SET connection_check = 1 WHERE invocation_id = ?").run(invocationId); };
export const claimInvocation = (db: DatabaseSync, invocationId: string, at: string): boolean => {
  const claimed = move(db, "claim", ["accepted"], "dispatching", "updated_at = ?", "invocation_id = ?", at, invocationId).length === 1;
  if (claimed) traceMark(invocationId, "dispatched");
  return claimed;
};
export const replayInvocation = (db: DatabaseSync, invocationId: string): InvocationOutcomeV1 | undefined => { const existing = row(db, invocationId); return existing === undefined ? undefined : replay(existing); };
/** A harness reads its own call back; a request id from an approval needs no continuation id. */
export const replayInvocationForAttachment = (db: DatabaseSync, invocationId: string, continuationId: string | undefined, attachmentId: string): InvocationOutcomeV1 | undefined => {
  // Only the model endpoint can revalidate the context of a saved answer.
  const existing = db.prepare(`SELECT ${columns} FROM invocations i WHERE invocation_id = ? AND attachment_id = ? AND ${toolResult}`).get(invocationId, attachmentId) as InvocationRow | undefined;
  if (!existing || (continuationId !== undefined && existing.continuation_id !== continuationId)) return;
  return replay(existing);
};

/** How long an approval request lives now, or undefined when the person chose Never. */
export const approvalLifetimeMs = (db: DatabaseSync): number | undefined => trustAmount(db, "approval_expiry");
export const expiredApprovalText = (db: DatabaseSync): string => `Nobody answered this approval within ${durationWords(trustValue(db, "approval_expiry"))}, so the call did not run. Ask again if it is still needed.`;
/** Ends approvals older than the approval lifetime. A schedule's own run ends its approval itself, with its own words. */
export const expireApprovals = (db: DatabaseSync, at: string): number => {
  const lifetime = approvalLifetimeMs(db);
  if (lifetime === undefined) return 0;
  return move(db, "refuse", ["approval_pending"], "failed", "approval_decision = 'deny', failure_reason = 'permission_denied', failure_message = ?, updated_at = ?", "updated_at < ? AND client_request_id NOT LIKE 'schedule-%' AND NOT EXISTS (SELECT 1 FROM invocations AS parent WHERE parent.invocation_id = invocations.parent_invocation_id AND parent.client_request_id LIKE 'schedule-%')", expiredApprovalText(db), at, new Date(Date.parse(at) - lifetime).toISOString()).length;
};
/** A harness's open approval requests, oldest first. */
export const openApprovalRequests = (db: DatabaseSync, attachmentId: string): readonly { readonly requestId: string; readonly prompt: string; readonly expiresAt?: string }[] => {
  const lifetime = approvalLifetimeMs(db);
  return (db.prepare("SELECT invocation_id, continuation_prompt, updated_at FROM invocations WHERE attachment_id = ? AND lifecycle_state = 'approval_pending' AND parent_invocation_id IS NULL ORDER BY updated_at, invocation_id").all(attachmentId) as Array<{ invocation_id: string; continuation_prompt: string; updated_at: string }>)
    .map((value) => ({ requestId: value.invocation_id, prompt: value.continuation_prompt, ...(lifetime === undefined ? {} : { expiresAt: new Date(Date.parse(value.updated_at) + lifetime).toISOString() }) }));
};

/** Moves accepted work to its content-bound owner approval without another ledger. */
export const requestInvocationApproval = (db: DatabaseSync, invocationId: string, approval: ApprovalRequest, at: string): ApprovalState => {
  const existing = row(db, invocationId); if (existing === undefined) return { status: "invalid" };
  const pending = continuation(existing); if (pending !== undefined) return existing.continuation_id === approval.continuationId && existing.continuation_digest === approval.continuationDigest ? { status: "pending", continuation: pending } : { status: "invalid" };
  if (existing.lifecycle_state === "accepted" && existing.approval_decision === "approve") return { status: "approved" };
  if (existing.lifecycle_state !== "accepted") return { status: "settled", outcome: replay(existing) };
  const changed = move(db, "ask", ["accepted"], "approval_pending", "continuation_id = ?, continuation_kind = 'approval', continuation_digest = ?, continuation_prompt = ?, updated_at = ?", "invocation_id = ? AND continuation_id IS NULL", approval.continuationId, approval.continuationDigest, approval.prompt, at, invocationId).length;
  const stored = changed === 1 ? row(db, invocationId) : undefined; const made = stored === undefined ? undefined : continuation(stored);
  if (made !== undefined) traceMark(invocationId, "asked");
  return made === undefined ? { status: "invalid" } : { status: "pending", continuation: made };
};

/** A code parent has no upstream effect of its own, so it may yield its lease while one child waits. */
export const pauseConductorInvocationForApproval = (db: DatabaseSync, invocationId: string, approval: ApprovalRequest, at: string): ApprovalState => {
  const existing = row(db, invocationId); if (existing === undefined || existing.lifecycle_state !== "dispatching") return { status: "invalid" };
  const changed = move(db, "ask", ["dispatching"], "approval_pending", "continuation_id = ?, continuation_kind = 'approval', continuation_digest = ?, continuation_prompt = ?, approval_decision = NULL, updated_at = ?", "invocation_id = ?", approval.continuationId, approval.continuationDigest, approval.prompt, at, invocationId).length;
  const stored = changed === 1 ? row(db, invocationId) : undefined; const made = stored === undefined ? undefined : continuation(stored);
  return made === undefined ? { status: "invalid" } : { status: "pending", continuation: made };
};

/** The answer a denied or cancelled approval keeps, so a decision sent again is told the call was refused, not that nothing waits. */
export const refusedInvocationApproval = (db: DatabaseSync, invocationId: string, continuationId: string): InvocationOutcomeV1 | undefined => {
  const existing = row(db, invocationId);
  return existing?.lifecycle_state === "failed" && existing.approval_decision === "deny" && existing.continuation_id === continuationId && existing.continuation_kind === "approval" ? replay(existing) : undefined;
};

/** A denial is terminal. Approval only reopens work that has never dispatched. */
export const resolveInvocationApproval = (db: DatabaseSync, input: { readonly invocationId: string; readonly continuationId: string; readonly decision: OwnerDecisionV1 }, at: string): ApprovalState => {
  const existing = row(db, input.invocationId);
  if (existing?.lifecycle_state === "accepted" && existing.approval_decision === "approve" && input.decision === "approve" && existing.continuation_id === input.continuationId && existing.continuation_kind === "approval") return { status: "approved" };
  if (existing === undefined || existing.lifecycle_state !== "approval_pending" || existing.continuation_id !== input.continuationId || existing.continuation_kind !== "approval") return { status: "invalid" };
  traceMark(input.invocationId, "answered");
  if (input.decision === "approve") return move(db, "answer", ["approval_pending"], "accepted", "approval_decision = 'approve', updated_at = ?", "invocation_id = ? AND continuation_id = ?", at, input.invocationId, input.continuationId).length === 1 ? { status: "approved" } : { status: "invalid" };
  const changed = move(db, "answer", ["approval_pending"], "failed", "approval_decision = 'deny', failure_reason = 'permission_denied', failure_message = ?, updated_at = ?", "invocation_id = ? AND continuation_id = ?", OWNER_DENIED_TEXT, at, input.invocationId, input.continuationId).length;
  const settled = row(db, input.invocationId); return changed === 1 && settled !== undefined ? { status: "settled", outcome: replay(settled) } : { status: "invalid" };
};

/**
 * Cancellation is truthful only before dispatch. A Conductor parent and its
 * currently pending child are one paused operation, so cancelling either one
 * settles both rows and never leaves a child that a later resume could spend.
 */
export const cancelInvocationApproval = (db: DatabaseSync, input: { readonly invocationId: string; readonly continuationId: string }, at: string): InvocationOutcomeV1 | undefined => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const selected = row(db, input.invocationId);
    if (selected === undefined || selected.lifecycle_state !== "approval_pending" || selected.continuation_kind !== "approval" || selected.continuation_id !== input.continuationId) { db.exec("ROLLBACK"); return undefined; }
    const parentInvocationId = selected.parent_invocation_id ?? selected.invocation_id;
    move(db, "refuse", ["approval_pending"], "failed", "approval_decision = 'deny', failure_reason = 'cancelled', failure_message = 'the pending invocation was cancelled before dispatch', updated_at = ?", "invocation_id = ? OR parent_invocation_id = ?", at, parentInvocationId, parentInvocationId);
    db.exec("COMMIT");
    return replayInvocation(db, input.invocationId);
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
};

export const rejectInvocationForPolicyChange = (db: DatabaseSync, input: { readonly invocationId: string; readonly continuationId: string }, at: string): InvocationOutcomeV1 | undefined => {
  const changed = move(db, "refuse", ["approval_pending"], "failed", "continuation_id = NULL, continuation_kind = NULL, continuation_digest = NULL, continuation_prompt = NULL, failure_reason = 'policy_changed', failure_message = 'the Toolkit policy became more restrictive while this approval was pending', updated_at = ?", "invocation_id = ? AND continuation_id = ?", at, input.invocationId, input.continuationId).length;
  return changed === 1 ? replayInvocation(db, input.invocationId) : undefined;
};

/** Close approvals whose agent attachment was rolled back before they could resume. */
const detachedApproval = "continuation_id = NULL, continuation_kind = NULL, continuation_digest = NULL, continuation_prompt = NULL, failure_reason = 'permission_denied', failure_message = 'harness_detached: the harness was detached before this approval could resume, so the call did not run. Do not retry.', updated_at = ?";
export const rejectPendingForAttachmentRelease = (db: DatabaseSync, attachmentId: string, at: string): void => { move(db, "refuse", ["approval_pending"], "failed", detachedApproval, "attachment_id = ?", at, attachmentId); };
const rejectPendingForReleasedAttachments = (db: DatabaseSync, at: string): void => { move(db, "refuse", ["approval_pending"], "failed", detachedApproval, "NOT EXISTS (SELECT 1 FROM attachments WHERE attachments.attachment_id = invocations.attachment_id AND attachments.lifecycle_state = 'attached')", at); };

/**
 * Builds before child lineage could approve a program and leave the step it
 * waited on without a link to it. Nothing can ever resume such a pair, so both
 * settle once at startup instead of offering an approval for a dead program.
 */
const settleStrandedLegacyPrograms = (db: DatabaseSync, at: string): number => {
  const stranded = db.prepare(`SELECT p.invocation_id AS parent, c.invocation_id AS child FROM invocations p JOIN invocations c ON c.attachment_id = p.attachment_id AND c.parent_invocation_id IS NULL AND substr(c.client_request_id, 1, 70) = 'code-' || p.invocation_id || '-' WHERE p.lifecycle_state = 'accepted' AND p.approval_decision = 'approve' AND p.parent_invocation_id IS NULL AND json_extract(p.resource_address, '$.schema') = 'ConductorAddressV1' AND c.lifecycle_state IN ('accepted', 'approval_pending')`).all() as Array<{ parent: string; child: string }>;
  if (stranded.length === 0) return 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { parent, child } of stranded) {
      move(db, "restart", ["accepted", "approval_pending"], "failed", "continuation_id = NULL, continuation_kind = NULL, continuation_digest = NULL, continuation_prompt = NULL, approval_decision = NULL, failure_reason = 'cancelled', failure_message = 'Connect cancelled this step because the program that asked for it was started by an older version and can no longer continue. Nothing was sent.', updated_at = ?", "invocation_id = ?", at, child);
      move(db, "restart", ["accepted"], "failed", "failure_reason = 'cancelled', failure_message = 'Connect stopped this program because it was started by an older version and its approved step can no longer continue. Run it again.', updated_at = ?", "invocation_id = ?", at, parent);
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
  return new Set(stranded.map((pair) => pair.parent)).size;
};

/**
 * A step an earlier daemon was dispatching has no process left to finish it.
 * Whether it reached the provider is unknown, so it settles as effect unknown
 * with process_crash rather than showing as running forever.
 */
const settleInterruptedDispatches = (db: DatabaseSync, at: string): number => {
  const rows = db.prepare("SELECT invocation_id, model_attempt_format FROM invocations WHERE lifecycle_state = 'dispatching'").all() as Array<{ invocation_id: string; model_attempt_format: string }>;
  for (const { invocation_id: invocationId, model_attempt_format: format } of rows) {
    if (format === "legacy") { settle(db, { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: invocationId, reason: "process_crash" }, at); continue; }
    const attempt = currentModelAttempt(db, invocationId);
    if (attempt?.status === "admitted") settleModelInvocation(db, invocationId, attempt.attemptId, { outputStarted: false, terminalClass: "effect_unknown", effectReason: "process_crash" }, at);
  }
  return rows.length;
};

/** A call a restart left accepted that runs again; `pastHold` when its hold and saved steps are already behind it. */
export interface RestartRun { readonly invocationId: string; readonly pastHold: boolean }
type PrepareRestart = (runs: readonly RestartRun[]) => () => void;
const restartSwept = new WeakMap<DatabaseSync, PrepareRestart>();
/** Capture the previous owner's holds now. Arm their timers only after startup recovery. */
export const whenRestartSwept = (db: DatabaseSync, prepare: PrepareRestart): void => { restartSwept.set(db, prepare); };
const savedSteps = "EXISTS (SELECT 1 FROM built_tool_steps s WHERE s.invocation_id = invocations.invocation_id)";
const leftOver = "NOT EXISTS (SELECT 1 FROM held_calls h WHERE h.invocation_id = invocations.invocation_id)";
const stoppedBeforeRun = "Connect stopped before this run began, so it did not run. The next run starts at its usual time.";
const stoppedBeforeCall = "Connect stopped before this call ran and cannot run it again, so it did not run. Run it again if it is still needed.";

/**
 * Sweep once under the owner lock before admitting calls. All open work then
 * belongs to the previous owner, even after a clock rollback. A recovered
 * accepted call can already have receipts from earlier steps.
 */
export const recoverInvocationsAfterRestart = (db: DatabaseSync, at: string): { readonly programs: number; readonly interrupted: number; readonly resume: () => void } => {
  const prepare = restartSwept.get(db);
  if (!prepare) throw new Error("Connect needs the catalogue before recovering calls.");
  restartSwept.delete(db);
  const programs = settleStrandedLegacyPrograms(db, at);
  // A saved result cannot cancel a send barrier, including one left by an older daemon.
  move(db, "restart", ["dispatching"], "accepted", "", `${savedSteps} AND NOT EXISTS (SELECT 1 FROM built_tool_steps o WHERE o.invocation_id = invocations.invocation_id AND o.sending = 1)`);
  const interrupted = settleInterruptedDispatches(db, at);
  rejectPendingForReleasedAttachments(db, at);
  // A waiting approval belongs to the call that waited for it, and no call outlives the daemon.
  refusePendingApprovals(db, "Connect restarted before anyone answered this approval, so the call did not run.", at);
  const failed = "failure_reason = 'cancelled', failure_message = ?, updated_at = ?";
  move(db, "restart", ["accepted"], "failed", failed, `${leftOver} AND NOT ${savedSteps} AND client_request_id LIKE 'schedule-%'`, stoppedBeforeRun, at);
  move(db, "restart", ["accepted"], "failed", failed, `${leftOver} AND NOT ${savedSteps} AND (client_request_id LIKE 'code-%' OR parent_invocation_id IS NOT NULL OR connection_check = 1 OR json_extract(resource_address, '$.schema') IS NOT 'ResourceAddressV1' OR json_extract(resource_address, '$.authorityId') IS NOT 'local')`, stoppedBeforeCall, at);
  const runs = (db.prepare(`SELECT invocation_id, ${savedSteps} AS steps FROM invocations WHERE lifecycle_state = 'accepted' AND ${leftOver}`).all() as Array<{ invocation_id: string; steps: number }>)
    .map((value) => ({ invocationId: value.invocation_id, pastHold: value.steps === 1 }));
  return { programs, interrupted, resume: prepare(runs) };
};

/** A paused program has one next callback. Its child decision is never supplied by an agent. */
export const resolvePendingConductorChild = (db: DatabaseSync, parentInvocationId: string, decision: OwnerDecisionV1, at: string): ApprovalState => {
  const children = db.prepare("SELECT invocation_id, continuation_id FROM invocations WHERE parent_invocation_id = ? AND continuation_kind = 'approval' AND (lifecycle_state = 'approval_pending' OR (lifecycle_state = 'accepted' AND approval_decision = 'approve')) ORDER BY child_ordinal").all(parentInvocationId) as Array<{ invocation_id: string; continuation_id: string }>;
  if (children.length !== 1 || children[0]?.continuation_id === undefined) return { status: "invalid" };
  return resolveInvocationApproval(db, { invocationId: children[0].invocation_id, continuationId: children[0].continuation_id, decision }, at);
};

/** Returns the durable owner-local identity of an already-admitted program child. */
export const frozenConductorChildInvocation = (db: DatabaseSync, parentInvocationId: string, childOrdinal: number): Pick<InvocationRow, "attachment_id" | "client_request_id" | "resource_address" | "catalogue_revision"> | undefined => {
  const value = db.prepare(`SELECT ${columns} FROM invocations WHERE parent_invocation_id = ? AND child_ordinal = ?`).get(parentInvocationId, childOrdinal) as unknown as InvocationRow | undefined;
  return value === undefined ? undefined : value;
};

export const pendingConductorChildInvocation = (db: DatabaseSync, parentInvocationId: string): Pick<InvocationRow, "invocation_id" | "attachment_id" | "resource_address" | "policy_context" | "continuation_id"> | undefined => {
  const rows = db.prepare(`SELECT ${columns} FROM invocations WHERE parent_invocation_id = ? AND lifecycle_state = 'approval_pending' AND continuation_kind = 'approval' ORDER BY child_ordinal`).all(parentInvocationId) as unknown as InvocationRow[];
  return rows.length === 1 ? rows[0] : undefined;
};
/** The program paused on this waiting tool call of its own: the two are one paused operation, so the program takes the answer. */
export const waitingProgramOf = (db: DatabaseSync, invocationId: string, continuationId: string): InvocationContinuationV1 | undefined => {
  const child = row(db, invocationId);
  if (child?.lifecycle_state !== "approval_pending" || child.continuation_id !== continuationId || child.parent_invocation_id === null) return undefined;
  const parent = row(db, child.parent_invocation_id);
  return parent === undefined ? undefined : continuation(parent);
};
export const frozenInvocation = (db: DatabaseSync, invocationId: string): (Pick<InvocationRow, "attachment_id" | "client_request_id" | "resource_address" | "catalogue_revision" | "policy_context"> & { readonly request_inline: string | null }) | undefined => { const value = row(db, invocationId); return value === undefined ? undefined : { ...value, request_inline: storedRequest(db, invocationId) }; };
/** How a waiting approval ended; nothing while it still waits or its approved call still runs. */
// An answer kept out of the ledger, such as a login's response body, reaches a caller who waited on its approval from memory, for a short time.
const heldAnswers = new Map<string, InvocationOutcomeV1>();
export const holdAnswer = (outcome: InvocationOutcomeV1): InvocationOutcomeV1 => { heldAnswers.set(outcome.invocationId, outcome); setTimeout(() => heldAnswers.delete(outcome.invocationId), 60_000).unref(); return outcome; };
export const answerHeld = (invocationId: string): boolean => heldAnswers.has(invocationId);
export const answeredApproval = (db: DatabaseSync, invocationId: string): InvocationOutcomeV1 | undefined => {
  const value = row(db, invocationId);
  return value === undefined || ["approval_pending", "accepted", "dispatching"].includes(value.lifecycle_state) ? undefined : heldAnswers.get(invocationId) ?? replay(value);
};
/** A call that is held or running has no outcome yet, though its replay reads as a crash. */
export const stillRunning = (db: DatabaseSync, invocationId: string): boolean => { const state = row(db, invocationId)?.lifecycle_state; return state === "accepted" || state === "dispatching"; };
/** Refuses approvals nobody can answer any more: one call or program with its waiting step, or every one this Connect holds. */
export const refusePendingApprovals = (db: DatabaseSync, message: string, at: string, invocationId?: string, reason: "permission_denied" | "cancelled" = "permission_denied"): number =>
  move(db, "refuse", ["approval_pending"], "failed", "approval_decision = 'deny', failure_reason = ?, failure_message = ?, updated_at = ?", invocationId === undefined ? "1" : "invocation_id = ? OR parent_invocation_id = ?", reason, message, at, ...(invocationId === undefined ? [] : [invocationId, invocationId])).length;
/** The owner projection exposes only redacted, content-bound pending approvals. */
// A program paused on its own waiting tool call is one operation. The person decides on the call, which names what is asked, and the answer reaches the program.
const programWaitingOnItsCall = "EXISTS (SELECT 1 FROM invocations AS child WHERE child.parent_invocation_id = invocations.invocation_id AND child.lifecycle_state = 'approval_pending')";
export const listPendingInvocationApprovals = (db: DatabaseSync, forPerson = false): readonly PendingInvocationApprovalV1[] => (db.prepare(`SELECT invocation_id, continuation_id, continuation_digest, continuation_prompt FROM invocations WHERE lifecycle_state = 'approval_pending'${forPerson ? ` AND NOT ${programWaitingOnItsCall}` : ""} ORDER BY created_at, invocation_id`).all() as Array<{ invocation_id: string; continuation_id: string; continuation_digest: string; continuation_prompt: string }>).map((value) => ({ schema: "PendingInvocationApprovalV1", invocationId: value.invocation_id, continuationId: value.continuation_id, decisionDigest: value.continuation_digest, prompt: value.continuation_prompt }));

const effectJson = (effect: HostedProviderEffectV1 | undefined): string | undefined => {
  if (effect === undefined) return undefined;
  const encoded = canonicalJson(effect);
  return encoded !== undefined && parseStoredHostedProviderEffect(encoded) !== undefined ? encoded : undefined;
};
const settle = (db: DatabaseSync, outcome: InvocationResultV1, at: string, effect?: HostedProviderEffectV1): void => {
  const context = effectJson(effect);
  if (effect !== undefined && context === undefined) throw new Error("connectd refused an invalid trusted provider receipt");
  rejectHostedConductorProjection(db, outcome);
  if (outcome.status === "completed") { move(db, "settle", ["dispatching"], "succeeded", "result_inline = ?, result_artifact_id = ?, result_sha256 = ?, result_media_type = ?, result_size = ?, provider_effect_context = COALESCE(?, provider_effect_context), updated_at = ?", "invocation_id = ? AND model_attempt_format = 'legacy'", outcome.output.kind === "inline_json" ? outcome.output.canonicalJson : null, outcome.output.kind === "artifact" ? outcome.output.artifactId : null, outcome.output.sha256, outcome.output.mediaType, outcome.output.size, context ?? null, at, outcome.invocationId); return; }
  if (outcome.status === "failed") { move(db, "settle", ["accepted", "dispatching"], "failed", "failure_reason = ?, failure_message = ?, provider_effect_context = COALESCE(?, provider_effect_context), updated_at = ?", "invocation_id = ? AND model_attempt_format = 'legacy'", outcome.reason, outcome.message, context ?? null, at, outcome.invocationId); return; }
  move(db, "settle", ["dispatching"], "effect_unknown", "reconciliation_id = ?, effect_reason = ?, provider_effect_context = COALESCE(?, provider_effect_context), updated_at = ?", "invocation_id = ? AND model_attempt_format = 'legacy'", outcome.reconciliationId, outcome.reason, context ?? null, at, outcome.invocationId);
};
export const settleInvocation = (db: DatabaseSync, outcome: InvocationResultV1, at: string, effect?: HostedProviderEffectV1): InvocationOutcomeV1 => { settle(db, outcome, at, effect); return replayInvocation(db, outcome.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: outcome.invocationId, reconciliationId: outcome.invocationId, reason: "process_crash" }; };

const sameHostedEffect = (left: HostedProviderEffectV1, right: HostedProviderEffectV1): boolean => left.providerContractDigest === right.providerContractDigest && left.conversationId === right.conversationId && left.cartHash === right.cartHash && left.amountMinor === right.amountMinor && left.currency === right.currency;

/** Returns the sole durable provider receipt eligible for reconciliation. */
export const hostedProviderReconciliationInvocation = (db: DatabaseSync, invocationId: string): HostedProviderReconciliationInvocation | undefined => {
  const value = row(db, invocationId);
  const effect = value === undefined ? undefined : parseStoredHostedProviderEffect(value.provider_effect_context);
  return value?.model_attempt_format === "legacy" && value.lifecycle_state === "effect_unknown" && effect !== undefined ? { invocationId, attachmentId: value.attachment_id, resourceAddress: value.resource_address, effect } : undefined;
};

/**
 * A purchase confirm may only repeat an exact cart identity that this attached
 * agent received from the provider in the same conversation. This reads the
 * canonical invocation spine; it deliberately creates no wallet/cart ledger.
 */
export const hasAgentCardCartReceipt = (db: DatabaseSync, attachmentId: string, connectionId: string, conversationId: string, cartHash: string): boolean => {
  const rows = db.prepare("SELECT resource_address, provider_effect_context FROM invocations WHERE attachment_id = ? AND provider_effect_context <> '{\"kind\":\"none\"}' ORDER BY updated_at DESC LIMIT 128").all(attachmentId) as unknown as readonly { readonly resource_address: string; readonly provider_effect_context: string }[];
  return rows.some((row) => {
    const effect = parseStoredHostedProviderEffect(row.provider_effect_context);
    if (effect?.provider !== "agentcard" || effect.conversationId !== conversationId || effect.cartHash !== cartHash) return false;
    try {
      const address = JSON.parse(row.resource_address) as { readonly connectionId?: unknown };
      return address.connectionId === connectionId;
    } catch { return false; }
  });
};

/** Settles an effect-unknown row only after its own trusted adapter reconciles it. */
export const settleHostedProviderReconciliation = (db: DatabaseSync, invocation: HostedProviderReconciliationInvocation, outcome: "completed" | "failed" | "uncertain", at: string, effect: HostedProviderEffectV1, output?: InvocationOutputV1, message?: string): InvocationOutcomeV1 => {
  const context = effectJson(effect);
  if (context === undefined || !sameHostedEffect(invocation.effect, effect)) return replayInvocation(db, invocation.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: invocation.invocationId, reconciliationId: invocation.invocationId, reason: "process_crash" };
  if (outcome === "completed" && output !== undefined) move(db, "reconcile", ["effect_unknown"], "succeeded", "result_inline = ?, result_artifact_id = ?, result_sha256 = ?, result_media_type = ?, result_size = ?, provider_effect_context = ?, reconciliation_id = NULL, effect_reason = NULL, updated_at = ?", "invocation_id = ? AND model_attempt_format = 'legacy'", output.kind === "inline_json" ? output.canonicalJson : null, output.kind === "artifact" ? output.artifactId : null, output.sha256, output.mediaType, output.size, context, at, invocation.invocationId);
  else if (outcome === "failed" && message !== undefined) move(db, "reconcile", ["effect_unknown"], "failed", "failure_reason = 'dispatch_failed', failure_message = ?, provider_effect_context = ?, reconciliation_id = NULL, effect_reason = NULL, updated_at = ?", "invocation_id = ? AND model_attempt_format = 'legacy'", message, context, at, invocation.invocationId);
  else db.prepare("UPDATE invocations SET provider_effect_context = ?, updated_at = ? WHERE invocation_id = ? AND model_attempt_format = 'legacy' AND lifecycle_state = 'effect_unknown'").run(context, at, invocation.invocationId);
  return replayInvocation(db, invocation.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: invocation.invocationId, reconciliationId: invocation.invocationId, reason: "process_crash" };
};
