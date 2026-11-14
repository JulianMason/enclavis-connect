import type { ToolCallLogEntryV1 } from "./tool-call-types.js";

export type UsageFactProvenanceV1 = "provider_reported" | "measured" | "estimate" | "unavailable";
export interface UsageAmountV1 { readonly value?: number; readonly provenance: UsageFactProvenanceV1 }
/** A redacted physical model attempt. Input, request and provider correlation ids stay in the invocation ledger. */
export interface UsageCallV1 {
  readonly invocationId: string;
  readonly attempt: number;
  readonly occurredAt: string;
  readonly agent: { readonly attachmentId: string; readonly label: string };
  readonly model: { readonly routeId?: string; readonly routeGeneration?: number; readonly upstreamModelId: string };
  readonly connection: { readonly connectionId: string; readonly generation: number; readonly label: string };
  readonly lifecycle: "in_flight" | "succeeded" | "failed" | "effect_unknown";
  readonly terminalClass?: "success" | "provider_refusal" | "provider_failure" | "local_failure" | "partial_stream" | "effect_unknown";
  readonly tokens: { readonly input: UsageAmountV1; readonly output: UsageAmountV1; readonly total: UsageAmountV1; readonly cacheRead: UsageAmountV1; readonly cacheWrite: UsageAmountV1 };
  readonly costUsd: UsageAmountV1;
  readonly latencyMs: UsageAmountV1;
  readonly timeToFirstTokenMs: UsageAmountV1;
}
export interface UsageBreakdownV1 { readonly key: string; readonly label: string; readonly calls: number; readonly succeeded: number; readonly failed: number; readonly effectUnknown: number; readonly inputTokens: UsageAmountV1; readonly outputTokens: UsageAmountV1; readonly totalTokens: UsageAmountV1; readonly costUsd: UsageAmountV1 }
export interface UsageWindowV1 { readonly from: string; readonly to: string; readonly calls: readonly UsageCallV1[]; readonly totals: UsageBreakdownV1; readonly byAgent: readonly UsageBreakdownV1[]; readonly byModel: readonly UsageBreakdownV1[]; readonly byConnection: readonly UsageBreakdownV1[] }
export interface UsageRangeQueryV1 { readonly from: string; readonly to: string }
export interface UsageRangeV1 { readonly schema: "UsageRangeV1"; readonly window: UsageWindowV1 }
export interface UsageSnapshotV1 { readonly schema: "UsageSnapshotV1"; readonly status: "ready" | "empty" | "degraded"; readonly availableFrom?: string; readonly windows: { readonly today: UsageWindowV1; readonly days7: UsageWindowV1; readonly days30: UsageWindowV1 }; readonly providerLimits: readonly { readonly provider: string; readonly remaining: UsageAmountV1; readonly resetAt: UsageAmountV1 }[]; readonly toolCalls: readonly ToolCallLogEntryV1[]; readonly degradation?: "malformed_invocation_ledger" }
