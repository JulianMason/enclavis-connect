import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import type { ModelDialectV1 } from "../internal/agents/model-contract.js";
import type { InvocationArtifactOutputV1, InvocationOutcomeV1, ModelRouteTargetV1 } from "../contracts/types.js";
import { admitModelInvocation, currentModelAttempt, markModelOutputStarted, retryModelInvocation, settleModelInvocation, type ModelAttemptSettlement, type ModelInvocationAdmissionInput, type ModelUsageV1 } from "../internal/persistence/invocation-store.js";
import type { ModelTargetEligibilityOwnerV1 } from "../internal/persistence/model-connection-store.js";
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
}
interface EmittedModelOutput {
  started: boolean;
  json?: string;
  stream?: string;
  artifact?: InvocationArtifactOutputV1;
  spool: { readonly directory: string; readonly path: string; handle: number };
  size: number;
}
export type ModelPhysicalResultV1 =
  | { readonly outcome: "completed"; readonly completion: "json" | "stream"; readonly providerRequestId?: string; readonly usage?: ModelUsageV1 }
  | { readonly outcome: "provider_rejected"; readonly status: number; readonly message?: string; readonly retryAfterMs?: number; readonly noEffectEvidence?: ProviderNoEffectEvidenceV1; readonly providerRequestId?: string; readonly usage?: ModelUsageV1 }
  | { readonly outcome: "proved_not_dispatched"; readonly reason: "cancelled_before_send" | "authority_changed_before_send" | "target_stale_before_send" | "credential_unavailable_before_send" | "unsafe_endpoint_before_send" | "unsupported_dialect_before_send" | "transport_not_sent"; readonly message?: string }
  | { readonly outcome: "effect_unknown"; readonly reason: "provider_timeout" | "connection_lost" | "process_crash"; readonly outputStarted: boolean; readonly providerRequestId?: string; readonly usage?: ModelUsageV1 };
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
  return evidence.provider === "OpenAI" && status === 429 && (evidence.dialect === "openai_chat" || evidence.dialect === "openai_responses") && evidence.code === "rate_limit_exceeded"
    || evidence.provider === "Claude" && ((status === 429 && evidence.code === "rate_limit_error") || (status === 529 && evidence.code === "overloaded_error")) && evidence.dialect === "anthropic_messages";
};

/** Why one attempt did not answer: the provider's refusal, the cause Connect knew
 *  before it sent nothing, or that Connect cannot tell whether the call finished. */
const notSentReasons: Record<Extract<ModelPhysicalResultV1, { readonly outcome: "proved_not_dispatched" }>["reason"], string> = {
  cancelled_before_send: "cancelled", authority_changed_before_send: "authority_changed", target_stale_before_send: "target_stale", credential_unavailable_before_send: "credential_unavailable",
  unsafe_endpoint_before_send: "unsafe_endpoint", unsupported_dialect_before_send: "unsupported_model_dialect", transport_not_sent: "not_sent",
};
const attemptFailure = (value: ModelPhysicalResultV1): ModelAttemptSettlement["failure"] => {
  if (value.outcome === "proved_not_dispatched") return { reason: notSentReasons[value.reason], message: value.message?.slice(0, 2048) || "Connect did not send this call." };
  if (value.outcome === "provider_rejected") return { reason: "provider_rejected", message: value.message?.slice(0, 2048) || `The provider refused this call with status ${value.status}.` };
  if (value.outcome === "effect_unknown") return { reason: value.reason, message: "Connect does not know whether this call finished." };
  return undefined;
};

const resultFor = (value: ModelPhysicalResultV1, observedOutputStarted = false): ModelAttemptSettlement => {
  const result: PhysicalSettlementDraft = {
    outputStarted: observedOutputStarted || (value.outcome === "effect_unknown" && value.outputStarted),
    terminalClass: value.outcome === "completed" ? "success" : value.outcome === "provider_rejected" ? "provider_failure" : value.outcome === "effect_unknown" ? "effect_unknown" : "local_failure",
  };
  if (value.outcome === "effect_unknown") result.effectReason = value.reason;
  const failure = attemptFailure(value);
  // The stored message and the attempt's failure are one text, so the row and the usage view tell the same cause.
  if (failure !== undefined) { result.failure = failure; result.failureMessage = failure.message; }
  if ("providerRequestId" in value && value.providerRequestId !== undefined) result.providerRequestId = value.providerRequestId;
  if ("usage" in value && value.usage !== undefined) result.usage = value.usage;
  if (value.outcome === "provider_rejected") {
    result.providerStatus = value.status;
    if (value.retryAfterMs !== undefined) result.providerRetryAfterMs = value.retryAfterMs;
    if (value.noEffectEvidence !== undefined) result.providerNoEffect = value.noEffectEvidence;
  }
  return result;
};

const reportSpoolCleanupFailure = (invocationId: string, attemptId: string): void => {
  console.error(JSON.stringify({ event: "model_spool_cleanup_failed", invocationId, attemptId, resource: "ephemeral_model_spool" }));
};

export interface ModelDeliveryOwnerV1 { readonly deliver: (request: ModelDeliveryRequestV1) => Promise<InvocationOutcomeV1>; }

export const createModelDelivery = ({ database, artifacts, eligibility }: { readonly database: DatabaseSync; readonly artifacts?: ArtifactStore; readonly eligibility: ModelTargetEligibilityOwnerV1 }): ModelDeliveryOwnerV1 => {
  const isEligible = (target: ModelRouteTargetV1, at: string): boolean => {
    const state = eligibility.read(target.connectionId, target.connectionGeneration, at);
    return state.status === "eligible" || state.status === "expired_fence";
  };
  return {
  deliver: async (request) => {
    const admission = admitModelInvocation(database, { identity: request.identity, modelId: request.modelId, routeId: request.routeId, routeGeneration: request.routeGeneration, attachmentGeneration: request.attachmentGeneration, affinityKey: request.affinityKey }, new Date().toISOString(), isEligible);
    if (admission.status === "replay") return admission.outcome;
    if (admission.status === "conflict") throw new ModelInvocationConflictError(admission.invocationId);
    if (admission.status !== "accepted") return { schema: "InvocationResultV1", status: "failed", invocationId: request.identity.invocationId, reason: "dispatch_failed", message: "Connect could not reserve a live model route target." };
    let current = admission.target;
    for (;;) {
      const attempt = currentModelAttempt(database, admission.invocationId);
      if (attempt === undefined) return { schema: "InvocationResultV1", status: "effect_unknown", invocationId: admission.invocationId, reconciliationId: admission.invocationId, reason: "process_crash" };
      const lease: ModelDispatchLeaseV1 = { invocationId: admission.invocationId, attempt: attempt.attempt, attemptId: attempt.attemptId, routeId: admission.route.routeId, routeGeneration: admission.route.generation, target: current, assertDispatchable: () => {
        const state = eligibility.read(current.connectionId, current.connectionGeneration, new Date().toISOString());
        if (state.status !== "eligible" && state.status !== "expired_fence") throw new ModelDispatchabilityError("target_stale_before_send");
      } };
      let directory: string | undefined;
      let handle = -1;
      try {
        directory = mkdtempSync(join(tmpdir(), "enclavis-model-"));
        handle = openSync(join(directory, "stream"), "wx", 0o600);
      } catch (error) {
        let cleanupFailed = false;
        if (handle >= 0) try { closeSync(handle); } catch { cleanupFailed = true; }
        if (directory !== undefined) try { rmSync(directory, { recursive: true, force: true }); } catch { cleanupFailed = true; }
        if (cleanupFailed) reportSpoolCleanupFailure(admission.invocationId, attempt.attemptId);
        throw error;
      }
      const spoolPath = join(directory, "stream");
      const emitted: EmittedModelOutput = { started: false, spool: { directory, path: spoolPath, handle }, size: 0 };
      const closeSpool = (): void => {
        let cleanupFailed = false;
        if (emitted.spool.handle >= 0) {
          try { closeSync(emitted.spool.handle); } catch { cleanupFailed = true; }
          emitted.spool.handle = -1;
        }
        try { rmSync(emitted.spool.directory, { recursive: true, force: true }); } catch { cleanupFailed = true; }
        if (cleanupFailed) reportSpoolCleanupFailure(admission.invocationId, attempt.attemptId);
      };
      const output: ModelOutputObserverV1 = {
        emit: (bytes, downstream) => {
          if (bytes.byteLength === 0) return true;
          emitted.size += bytes.byteLength;
          if (emitted.size > 64 * 1024 * 1024) throw new Error("model stream exceeds the replay limit");
          let offset = 0;
          while (offset < bytes.byteLength) {
            const written = writeSync(emitted.spool.handle, bytes, offset, bytes.byteLength - offset);
            if (!Number.isSafeInteger(written) || written <= 0) throw new Error("model stream made no write progress");
            offset += written;
          }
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
          if (artifacts === undefined) throw new Error("model stream artifact owner is unavailable");
          emitted.artifact = artifacts.putFile(emitted.spool.path, mediaType, "Model stream result", new Date().toISOString());
          emitted.stream = mediaType;
        },
      };
      try {
        let physical: ModelPhysicalResultV1;
        try { physical = await withCall(admission.invocationId, () => request.transport(lease, output)); }
        catch { physical = { outcome: "effect_unknown", reason: "connection_lost", outputStarted: emitted.started }; }
        if (physical.outcome === "completed") {
          if (physical.completion === "json" && emitted.json === undefined || physical.completion === "stream" && emitted.stream === undefined) physical = { outcome: "effect_unknown", reason: "process_crash", outputStarted: emitted.started };
          else {
            const outputStarted = emitted.started || currentModelAttempt(database, admission.invocationId)?.outputStarted === true;
            if (physical.completion === "stream" && emitted.artifact === undefined) return settleModelInvocation(database, admission.invocationId, attempt.attemptId, { outputStarted, terminalClass: "effect_unknown", effectReason: "process_crash" }, new Date().toISOString(), artifacts);
            const settlement: PhysicalSettlementDraft = { outputStarted, terminalClass: "success" };
            if (emitted.json !== undefined) settlement.result = { canonicalJson: emitted.json, mediaType: "application/json" };
            if (emitted.artifact !== undefined) settlement.artifact = emitted.artifact;
            if (physical.providerRequestId !== undefined) settlement.providerRequestId = physical.providerRequestId;
            if (physical.usage !== undefined) settlement.usage = physical.usage;
            const settled = settleModelInvocation(database, admission.invocationId, attempt.attemptId, settlement, new Date().toISOString(), artifacts);
            return settled;
          }
        }
        const failover = admission.route.policy.failover;
        if (physical.outcome === "provider_rejected" && !currentModelAttempt(database, admission.invocationId)?.outputStarted && (retryableCode(physical.noEffectEvidence, physical.status) || failover?.statuses.includes(physical.status) === true)) {
          const retryAt = new Date().toISOString();
          const restMs = physical.retryAfterMs !== undefined && Number.isSafeInteger(physical.retryAfterMs) && physical.retryAfterMs > 0 && physical.retryAfterMs <= 3_600_000 ? physical.retryAfterMs : failover?.cooldownSeconds === undefined ? undefined : failover.cooldownSeconds * 1_000;
          if (restMs !== undefined) {
            try { eligibility.fence(current.connectionId, current.connectionGeneration, "cooldown", new Date(Date.parse(retryAt) + restMs).toISOString(), retryAt); }
            catch { return settleModelInvocation(database, admission.invocationId, attempt.attemptId, resultFor(physical), retryAt, artifacts); }
          }
          const next = retryModelInvocation(database, admission.invocationId, attempt.attemptId, retryAt, { providerStatus: physical.status, providerRetryAfterMs: physical.retryAfterMs, providerNoEffect: physical.noEffectEvidence, providerRequestId: physical.providerRequestId, usage: physical.usage, failure: attemptFailure(physical) }, isEligible);
          if (next.status === "accepted") { current = next.target; continue; }
        }
        if (physical.outcome === "proved_not_dispatched" && physical.reason === "transport_not_sent" && !currentModelAttempt(database, admission.invocationId)?.outputStarted) {
          const next = retryModelInvocation(database, admission.invocationId, attempt.attemptId, new Date().toISOString(), { terminalClass: "local_failure", failure: attemptFailure(physical) }, isEligible);
          if (next.status === "accepted") { current = next.target; continue; }
        }
        const observedOutputStarted = currentModelAttempt(database, admission.invocationId)?.outputStarted === true;
        return settleModelInvocation(database, admission.invocationId, attempt.attemptId, resultFor(physical, observedOutputStarted), new Date().toISOString(), artifacts);
      } finally {
        closeSpool();
      }
    }
  },
  };
};
