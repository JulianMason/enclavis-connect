import type { DatabaseSync } from "node:sqlite";
import type { ArtifactStore, StagedArtifact } from "../internal/artifacts/local-owner.js";
import type { ModelDialectV1 } from "../internal/agents/model-contract.js";
import type { InvocationArtifactOutputV1, InvocationOutcomeV1, ModelRouteTargetV1 } from "../contracts/types.js";
import { admitModelInvocation, currentModelAttempt, markModelOutputStarted, retryModelInvocation, settleModelInvocation, type ModelAttemptSettlement, type ModelInvocationAdmissionInput, type ModelUsageV1 } from "../internal/persistence/invocation-store.js";
import type { ModelTargetEligibilityOwnerV1 } from "../internal/persistence/model-connection-store.js";
import type { AttemptPriceV1 } from "../internal/persistence/model-prices.js";
import { canonicalJson as canonicalizeJson } from "../internal/canonical-json.js";
import { withCall } from "../internal/upstream/call-trace.js";

export interface ModelDeliveryRequestV1 {
  readonly identity: ModelInvocationAdmissionInput["identity"];
  readonly modelId: string;
  readonly routeId: string;
  readonly routeGeneration: number;
  readonly attachmentId: string;
  readonly attachmentGeneration: number;
  readonly affinityKey?: string;
  /** Narrows which targets this call may use, such as the model connections available in the caller's project. */
  readonly allowsTarget?: (target: ModelRouteTargetV1) => boolean;
  readonly transport: ModelPhysicalTransportV1;
}

export interface ModelDispatchLeaseV1 {
  readonly invocationId: string;
  readonly attempt: number;
  readonly attemptId: string;
  readonly routeId: string;
  readonly routeGeneration: number;
  readonly target: ModelRouteTargetV1;
  readonly assertDispatchable: () => void;
}

export interface ModelOutputObserverV1 {
  readonly emit: (bytes: Buffer, downstream: () => boolean) => boolean;
  readonly completeJson: (canonicalJson: string) => void;
  readonly finishStream: (mediaType: string) => void;
}

export type { ModelUsageV1 } from "../internal/persistence/invocation-store.js";
export interface ProviderNoEffectEvidenceV1 {
  readonly schema: "ProviderNoEffectEvidenceV1";
  readonly provider: string;
  readonly dialect: ModelDialectV1;
  readonly code: string;
  readonly source: "structured_error_code";
}
interface PhysicalSettlementDraft {
  outputStarted: boolean;
  terminalClass: ModelAttemptSettlement["terminalClass"];
  result?: NonNullable<ModelAttemptSettlement["result"]>;
  artifact?: InvocationArtifactOutputV1;
  effectReason?: ModelAttemptSettlement["effectReason"];
  providerRequestId?: string;
  usage?: ModelUsageV1;
  providerStatus?: number;
  providerRetryAfterMs?: number;
  providerNoEffect?: ModelAttemptSettlement["providerNoEffect"];
  failureMessage?: string;
  failure?: ModelAttemptSettlement["failure"];
  price?: AttemptPriceV1 | null;
}
interface EmittedModelOutput {
  started: boolean;
  json?: string;
  stream?: string;
  staged?: StagedArtifact;
  size: number;
}
export type ModelPhysicalResultV1 =
  | { readonly outcome: "completed"; readonly completion: "json" | "stream"; readonly providerRequestId?: string; readonly usage?: ModelUsageV1; readonly price?: AttemptPriceV1 | null }
  | { readonly outcome: "provider_rejected"; readonly status: number; readonly message?: string; readonly retryAfterMs?: number; readonly noEffectEvidence?: ProviderNoEffectEvidenceV1; readonly providerRequestId?: string; readonly usage?: ModelUsageV1; readonly accountLimited?: boolean }
  | { readonly outcome: "proved_not_dispatched"; readonly reason: "cancelled_before_send" | "authority_changed_before_send" | "target_stale_before_send" | "credential_unavailable_before_send" | "unsafe_endpoint_before_send" | "unsupported_dialect_before_send" | "transport_not_sent" | "connection_busy_before_send"; readonly message?: string }
  | { readonly outcome: "effect_unknown"; readonly reason: "provider_timeout" | "connection_lost" | "process_crash"; readonly outputStarted: boolean; readonly providerRequestId?: string; readonly usage?: ModelUsageV1; readonly price?: AttemptPriceV1 | null };
export type ModelPhysicalTransportV1 = (lease: ModelDispatchLeaseV1, output: ModelOutputObserverV1) => Promise<ModelPhysicalResultV1>;

export class ModelDispatchabilityError extends Error {
  constructor(readonly reason: "target_stale_before_send" | "authority_changed_before_send") { super(reason); }
}
export class ModelInvocationConflictError extends Error {
  constructor(readonly invocationId: string) { super("invocation_conflict"); }
}

const retryableCode = (evidence: ProviderNoEffectEvidenceV1 | undefined, status: number): boolean => {
  if (evidence === undefined || evidence.source !== "structured_error_code" || evidence.code.length === 0 || evidence.code.length > 64 || !/^[\x21-\x7e]+$/.test(evidence.code)) return false;
  if (status !== 429 && status !== 529) return false;
  // Provider identity is exact: compatible endpoints do not inherit another
  // provider's error vocabulary merely because they use the same wire shape.
  return evidence.provider === "OpenAI" && status === 429 && (evidence.dialect === "openai_chat" || evidence.dialect === "openai_responses") && ["rate_limit_exceeded", "insufficient_quota", "usage_limit_reached"].includes(evidence.code)
    || evidence.provider === "Claude" && ((status === 429 && evidence.code === "rate_limit_error") || (status === 529 && evidence.code === "overloaded_error")) && evidence.dialect === "anthropic_messages";
};

/** Why one attempt did not answer: the provider's refusal, the cause Connect knew
 *  before it sent nothing, or that Connect cannot tell whether the call finished. */
const notSentReasons: Record<Extract<ModelPhysicalResultV1, { readonly outcome: "proved_not_dispatched" }>["reason"], string> = {
  cancelled_before_send: "cancelled", authority_changed_before_send: "authority_changed", target_stale_before_send: "target_stale", credential_unavailable_before_send: "credential_unavailable",
  unsafe_endpoint_before_send: "unsafe_endpoint", unsupported_dialect_before_send: "unsupported_model_dialect", transport_not_sent: "not_sent", connection_busy_before_send: "connection_busy",
};
/** A wait said as a person reads it: seconds under a minute and a half, minutes after. */
export const plainWait = (ms: number): string => {
  const [count, unit] = ms < 90_000 ? [Math.max(1, Math.ceil(ms / 1000)), "second"] : [Math.ceil(ms / 60_000), "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};
/** The provider will not serve this account as asked, for billing, permission or legal reasons; trying again soon does not change that. */
const refusedByProvider = (value: ModelPhysicalResultV1): boolean => value.outcome === "provider_rejected"
  && (value.status === 402 || value.status === 403 || value.status === 451 || value.status === 429 && value.noEffectEvidence?.code === "insufficient_quota");
const attemptFailure = (value: ModelPhysicalResultV1, heldMs?: number, heldModel?: string): ModelAttemptSettlement["failure"] => {
  if (value.outcome === "proved_not_dispatched") return { reason: notSentReasons[value.reason], message: value.message?.slice(0, 2048) || "Connect did not send this call." };
  if (value.outcome === "provider_rejected" && value.status === 429 && heldModel !== undefined) return { reason: "provider_rejected", message: `The provider is limiting calls to ${heldModel} on this connection.${heldMs === undefined ? "" : ` Connect holds calls for ${heldModel} on it for ${plainWait(heldMs)}.`}` };
  if (value.outcome === "provider_rejected" && value.status === 429) return { reason: "provider_rejected", message: `The provider is limiting calls on this connection.${heldMs === undefined ? "" : ` Connect holds calls to it for ${plainWait(heldMs)}.`}` };
  if (value.outcome === "provider_rejected") return { reason: "provider_rejected", message: value.message?.slice(0, 2048) || `The provider refused this call with status ${value.status}.` };
  if (value.outcome === "effect_unknown") return { reason: value.reason, message: "Connect does not know whether this call finished." };
  return undefined;
};

const resultFor = (value: ModelPhysicalResultV1, observedOutputStarted = false, heldMs?: number, heldModel?: string): ModelAttemptSettlement => {
  const result: PhysicalSettlementDraft = {
    outputStarted: observedOutputStarted || (value.outcome === "effect_unknown" && value.outputStarted),
    terminalClass: value.outcome === "completed" ? "success" : refusedByProvider(value) ? "provider_refusal" : value.outcome === "provider_rejected" ? "provider_failure" : value.outcome === "effect_unknown" ? "effect_unknown" : "local_failure",
  };
  if (value.outcome === "effect_unknown") result.effectReason = value.reason;
  const failure = attemptFailure(value, heldMs, heldModel);
  // The stored message and the attempt's failure are one text, so the row and the usage view tell the same cause.
  if (failure !== undefined) { result.failure = failure; result.failureMessage = failure.message; }
  if ("providerRequestId" in value && value.providerRequestId !== undefined) result.providerRequestId = value.providerRequestId;
  if ("usage" in value && value.usage !== undefined) result.usage = value.usage;
  if ("price" in value && value.price !== undefined) result.price = value.price;
  if (value.outcome === "provider_rejected") {
    result.providerStatus = value.status;
    if (value.retryAfterMs !== undefined) result.providerRetryAfterMs = value.retryAfterMs;
    if (value.noEffectEvidence !== undefined) result.providerNoEffect = value.noEffectEvidence;
  }
  return result;
};

export interface ModelDeliveryOwnerV1 { readonly deliver: (request: ModelDeliveryRequestV1) => Promise<InvocationOutcomeV1>; }

export const createModelDelivery = ({ database, artifacts, eligibility }: { readonly database: DatabaseSync; readonly artifacts?: ArtifactStore; readonly eligibility: ModelTargetEligibilityOwnerV1 }): ModelDeliveryOwnerV1 => {
  // A target is held when its connection is, or when the provider limits its one model there.
  const isEligibleAnywhere = (target: ModelRouteTargetV1, at: string): boolean => {
    const state = eligibility.read(target.connectionId, target.connectionGeneration, at, target.upstreamModelId);
    return state.status === "eligible" || state.status === "expired_fence";
  };
  // In memory: a restart only starts a target's doubling again at 1 s, and its durable fence still holds.
  const strikes = new Map<string, number>();
  const keyOf = (target: ModelRouteTargetV1, model?: string): string => `${target.connectionId}\u0000${target.connectionGeneration}\u0000${model ?? ""}`;
  /** A target that failed again rests 1 s, doubling to 30 min. Calls already in flight when it began cooling do not add to it. */
  const backoffMs = (target: ModelRouteTargetV1, at: string, model?: string): number | undefined => {
    if (eligibility.read(target.connectionId, target.connectionGeneration, at, model).status === "active_fence") return undefined;
    const count = (strikes.get(keyOf(target, model)) ?? 0) + 1;
    strikes.set(keyOf(target, model), count);
    return Math.min(1_000 * 2 ** (count - 1), 30 * 60_000);
  };
  /** Rests the whole connection, or only the given model on it. */
  const rest = (target: ModelRouteTargetV1, reason: "cooldown" | "provider_unavailable", restMs: number | undefined, at: string, model?: string): boolean => {
    if (restMs === undefined) return true;
    try { eligibility.fence(target.connectionId, target.connectionGeneration, reason, new Date(Date.parse(at) + restMs).toISOString(), at, model); return true; } catch { return false; }
  };
  return {
  deliver: async (request) => {
    const allows = request.allowsTarget;
    const isEligible = allows === undefined ? isEligibleAnywhere : (target: ModelRouteTargetV1, at: string): boolean => allows(target) && isEligibleAnywhere(target, at);
    const admission = admitModelInvocation(database, { identity: request.identity, modelId: request.modelId, routeId: request.routeId, routeGeneration: request.routeGeneration, attachmentGeneration: request.attachmentGeneration, affinityKey: request.affinityKey }, new Date().toISOString(), isEligible);
    if (admission.status === "replay") return admission.outcome;
    if (admission.status === "conflict") throw new ModelInvocationConflictError(admission.invocationId);
    if (admission.status !== "accepted") return { schema: "InvocationResultV1", status: "failed", invocationId: request.identity.invocationId, reason: "dispatch_failed", message: "Connect could not reserve a live model route target." };
    let current = admission.target;
    for (;;) {
      const attempt = currentModelAttempt(database, admission.invocationId);
      if (attempt === undefined) return { schema: "InvocationResultV1", status: "effect_unknown", invocationId: admission.invocationId, reconciliationId: admission.invocationId, reason: "process_crash" };
      const lease: ModelDispatchLeaseV1 = { invocationId: admission.invocationId, attempt: attempt.attempt, attemptId: attempt.attemptId, routeId: admission.route.routeId, routeGeneration: admission.route.generation, target: current, assertDispatchable: () => {
        const state = eligibility.read(current.connectionId, current.connectionGeneration, new Date().toISOString(), current.upstreamModelId);
        if (state.status !== "eligible" && state.status !== "expired_fence") throw new ModelDispatchabilityError("target_stale_before_send");
      } };
      const emitted: EmittedModelOutput = { started: false, size: 0 };
      const output: ModelOutputObserverV1 = {
        emit: (bytes, downstream) => {
          if (bytes.byteLength === 0) return true;
          emitted.size += bytes.byteLength;
          if (emitted.size > 64 * 1024 * 1024) throw new Error("model stream exceeds the replay limit");
          // The answer is written once, straight into the artifact store; it becomes the stored answer only when the call settles.
          if (artifacts !== undefined) (emitted.staged ??= artifacts.stage()).write(bytes);
          if (!emitted.started) {
            if (!markModelOutputStarted(database, admission.invocationId, attempt.attemptId, new Date().toISOString())) throw new Error("model output boundary could not be recorded");
            emitted.started = true;
          }
          return downstream();
        },
        completeJson: (canonicalJson) => {
          if (Buffer.byteLength(canonicalJson) > 256 * 1024) throw new Error("model JSON result exceeds the inline limit");
          let parsed: unknown;
          try { parsed = JSON.parse(canonicalJson); } catch { throw new Error("model JSON result is not valid JSON"); }
          if (canonicalizeJson(parsed) !== canonicalJson) throw new Error("model JSON result is not canonical");
          if (!emitted.started) {
            if (!markModelOutputStarted(database, admission.invocationId, attempt.attemptId, new Date().toISOString())) throw new Error("model output boundary could not be recorded");
            emitted.started = true;
          }
          emitted.json = canonicalJson;
        },
        finishStream: (mediaType) => {
          if (emitted.size === 0 || emitted.size > 64 * 1024 * 1024) throw new Error("model stream is not replayable");
          if (emitted.staged === undefined) throw new Error("model stream artifact owner is unavailable");
          emitted.stream = mediaType;
        },
      };
      try {
        let physical: ModelPhysicalResultV1;
        try { physical = await withCall(admission.invocationId, () => request.transport(lease, output)); }
        catch { physical = { outcome: "effect_unknown", reason: "connection_lost", outputStarted: emitted.started }; }
        if (physical.outcome === "completed") {
          if (physical.completion === "json" && emitted.json === undefined || physical.completion === "stream" && (emitted.stream === undefined || emitted.staged === undefined)) physical = { outcome: "effect_unknown", reason: "process_crash", outputStarted: emitted.started };
          else {
            strikes.delete(keyOf(current));
            strikes.delete(keyOf(current, current.upstreamModelId));
            const outputStarted = emitted.started || currentModelAttempt(database, admission.invocationId)?.outputStarted === true;
            const settlement: PhysicalSettlementDraft = { outputStarted, terminalClass: "success" };
            if (emitted.json !== undefined) settlement.result = { canonicalJson: emitted.json, mediaType: "application/json" };
            if (physical.providerRequestId !== undefined) settlement.providerRequestId = physical.providerRequestId;
            if (physical.usage !== undefined) settlement.usage = physical.usage;
            if (physical.price !== undefined) settlement.price = physical.price;
            const at = new Date().toISOString();
            if (emitted.stream === undefined || emitted.staged === undefined) return settleModelInvocation(database, admission.invocationId, attempt.attemptId, settlement, at, artifacts);
            // The staged answer and the settled call commit together, so a stored answer never outlives an unsettled call.
            let settled: InvocationOutcomeV1 | undefined;
            try {
              emitted.staged.seal(emitted.stream, "Model stream result", at, (artifact) => {
                settled = settleModelInvocation(database, admission.invocationId, attempt.attemptId, { ...settlement, artifact }, at, artifacts);
                return settled.status === "completed" && settled.output.kind === "artifact" && settled.output.artifactId === artifact.artifactId;
              });
            } catch { settled = undefined; }
            if (settled !== undefined) return settled;
            physical = { outcome: "effect_unknown", reason: "connection_lost", outputStarted, providerRequestId: physical.providerRequestId, usage: physical.usage, price: physical.price };
          }
        }
        const failover = admission.route.policy.failover;
        // A route with somewhere else to go also leaves an account the provider refused, and rests it.
        const spread = admission.route.targets.length > 1;
        // A rate limited target is held for the time the provider stated, or a short growing wait, whatever the route.
        const limited = physical.outcome === "provider_rejected" && physical.status === 429;
        // The providers limit each model on its own unless the limit is the account's or the plan's.
        const heldModel = physical.outcome === "provider_rejected" && limited && physical.accountLimited !== true ? current.upstreamModelId : undefined;
        let heldMs: number | undefined;
        if (physical.outcome === "provider_rejected" && !currentModelAttempt(database, admission.invocationId)?.outputStarted && (limited || retryableCode(physical.noEffectEvidence, physical.status) || failover?.statuses.includes(physical.status) === true || spread && (physical.status === 401 || physical.status === 403))) {
          const retryAt = new Date().toISOString();
          const restMs = physical.retryAfterMs !== undefined && Number.isSafeInteger(physical.retryAfterMs) && physical.retryAfterMs > 0 && physical.retryAfterMs <= 3_600_000 ? physical.retryAfterMs : failover?.cooldownSeconds !== undefined ? failover.cooldownSeconds * 1_000 : spread || limited ? backoffMs(current, retryAt, heldModel) : undefined;
          if (!rest(current, "cooldown", restMs, retryAt, heldModel)) return settleModelInvocation(database, admission.invocationId, attempt.attemptId, resultFor(physical), retryAt, artifacts);
          // The hold the agent hears is the fence now in force, which a call that limited it first may have set.
          const fence = eligibility.read(current.connectionId, current.connectionGeneration, retryAt, heldModel);
          if (limited && fence.status === "active_fence") heldMs = Date.parse(fence.until) - Date.parse(retryAt);
          const next = retryModelInvocation(database, admission.invocationId, attempt.attemptId, retryAt, { terminalClass: resultFor(physical).terminalClass, providerStatus: physical.status, providerRetryAfterMs: physical.retryAfterMs, providerNoEffect: physical.noEffectEvidence, providerRequestId: physical.providerRequestId, usage: physical.usage, failure: attemptFailure(physical, heldMs, heldModel) }, isEligible);
          if (next.status === "accepted") { current = next.target; continue; }
        }
        // A connection that is only busy is not rested: its calls already waiting still go when their turn comes.
        if (physical.outcome === "proved_not_dispatched" && (physical.reason === "transport_not_sent" || physical.reason === "connection_busy_before_send") && !currentModelAttempt(database, admission.invocationId)?.outputStarted) {
          const retryAt = new Date().toISOString();
          if (spread && physical.reason === "transport_not_sent" && !rest(current, "provider_unavailable", backoffMs(current, retryAt), retryAt)) return settleModelInvocation(database, admission.invocationId, attempt.attemptId, resultFor(physical), retryAt, artifacts);
          const next = retryModelInvocation(database, admission.invocationId, attempt.attemptId, retryAt, { terminalClass: "local_failure", failure: attemptFailure(physical) }, isEligible);
          if (next.status === "accepted") { current = next.target; continue; }
        }
        const observedOutputStarted = currentModelAttempt(database, admission.invocationId)?.outputStarted === true;
        return settleModelInvocation(database, admission.invocationId, attempt.attemptId, resultFor(physical, observedOutputStarted, heldMs, heldModel), new Date().toISOString(), artifacts);
      } finally {
        emitted.staged?.discard();
      }
    }
  },
  };
};
