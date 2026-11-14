import type { ToolCallLogEntryV1 } from "./tool-call-types.js";

export type UsageFactProvenanceV1 = "provider_reported" | "measured" | "estimate" | "unavailable";
/** One figure and who it comes from. A sum also says how many calls carried
 *  the figure, so a total that only some calls reported never reads as whole. */
export interface UsageAmountV1 { readonly value?: number; readonly provenance: UsageFactProvenanceV1; readonly reportedCalls?: number }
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
/** What a usage query groups by. Model calls carry a provider and a model;
 *  tool calls carry a tool, and a skill when a skill brought their connection. */
export type UsageDimensionV1 = "provider" | "model" | "harness" | "connection" | "skill" | "tool";
/** Each dimension keeps the calls whose key is one of the listed keys. */
export type UsageFiltersV1 = Partial<Readonly<Record<UsageDimensionV1, readonly string[]>>>;
export interface UsageQueryV1 { readonly from: string; readonly to: string; readonly groupBy: UsageDimensionV1; readonly filters?: UsageFiltersV1; readonly calls?: number }
/** The middle call and the call slower than nineteen in twenty. */
export interface UsageTimingV1 { readonly typical: UsageAmountV1; readonly slowest: UsageAmountV1 }
/** One group of model and tool calls. The key is absent for calls the
 *  dimension does not apply to, such as tool calls grouped by model. */
export interface UsageGroupV1 {
  readonly key?: string;
  readonly label?: string;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly effectUnknown: number;
  readonly running: number;
  readonly inputTokens: UsageAmountV1;
  readonly outputTokens: UsageAmountV1;
  readonly totalTokens: UsageAmountV1;
  readonly costUsd: UsageAmountV1;
  readonly firstReplyMs: UsageTimingV1;
  readonly replyMs: UsageTimingV1;
  readonly toolMs: UsageTimingV1;
}
/** The daemon's answer to one usage query: totals and groups aggregated from
 *  the invocation ledger, the model calls still running, and the latest calls. */
export interface UsageReportV1 { readonly schema: "UsageReportV1"; readonly from: string; readonly to: string; readonly groupBy: UsageDimensionV1; readonly filters: UsageFiltersV1; readonly totals: UsageGroupV1; readonly groups: readonly UsageGroupV1[]; readonly running: readonly UsageCallV1[]; readonly calls: readonly UsageCallV1[] }
export interface UsageSnapshotV1 { readonly schema: "UsageSnapshotV1"; readonly status: "ready" | "empty" | "degraded"; readonly availableFrom?: string; readonly windows: { readonly today: UsageReportV1; readonly days7: UsageReportV1; readonly days30: UsageReportV1 }; readonly providerLimits: readonly { readonly provider: string; readonly remaining: UsageAmountV1; readonly resetAt: UsageAmountV1 }[]; readonly toolCalls: readonly ToolCallLogEntryV1[]; readonly degradation?: "malformed_invocation_ledger" }
