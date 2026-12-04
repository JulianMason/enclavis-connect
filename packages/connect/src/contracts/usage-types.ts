import type { ToolCallLogEntryV1 } from "./tool-call-types.js";

/** Who a figure comes from. "derived_sum" is a total Connect added up from
 *  figures the providers reported per call; each call keeps its own provenance. */
export type UsageFactProvenanceV1 = "provider_reported" | "derived_sum" | "measured" | "estimate" | "unavailable";
/** One figure and who it comes from. A sum also says how many calls carried
 *  the figure, so a total that only some calls reported never reads as whole. */
export interface UsageAmountV1 { readonly value?: number; readonly provenance: UsageFactProvenanceV1; readonly reportedCalls?: number }
interface UsageCallBaseV1 {
  readonly invocationId: string;
  readonly attempt: number;
  readonly occurredAt: string;
  readonly agent: { readonly attachmentId: string; readonly label: string };
  readonly lifecycle: "in_flight" | "succeeded" | "failed" | "effect_unknown";
  readonly latencyMs: UsageAmountV1;
  /** Why the call did not answer, as on a tool call log entry. A model reason
   *  such as "unsupported_model_dialect" names the attempt's own cause. */
  readonly failure?: { readonly reason: string; readonly message: string };
}
/** A redacted physical model attempt. Input, request and provider correlation ids stay in the invocation ledger. */
export interface UsageModelCallV1 extends UsageCallBaseV1 {
  readonly kind: "model";
  readonly model: { readonly routeId?: string; readonly routeGeneration?: number; readonly upstreamModelId: string };
  readonly connection: { readonly connectionId: string; readonly generation?: number; readonly label: string };
  readonly terminalClass?: "success" | "provider_refusal" | "provider_failure" | "local_failure" | "partial_stream" | "effect_unknown";
  readonly tokens: { readonly input: UsageAmountV1; readonly output: UsageAmountV1; readonly total: UsageAmountV1; readonly cacheRead: UsageAmountV1; readonly cacheWrite: UsageAmountV1; readonly reasoning: UsageAmountV1 };
  readonly costUsd: UsageAmountV1;
  readonly timeToFirstTokenMs: UsageAmountV1;
}
/** One tool call through a connection. Its arguments and result stay in the invocation ledger. */
export interface UsageToolCallV1 extends UsageCallBaseV1 {
  readonly kind: "tool";
  readonly tool: { readonly operationKey: string; readonly label: string };
  readonly connection?: { readonly connectionId: string; readonly generation?: number; readonly label: string };
}
export type UsageCallV1 = UsageModelCallV1 | UsageToolCallV1;
/** What a usage query groups by. Model calls carry a provider and a model;
 *  tool calls carry a tool, and a skill when a skill brought their connection. */
export type UsageDimensionV1 = "provider" | "model" | "harness" | "connection" | "skill" | "tool";
/** Each dimension keeps the calls whose key is one of the listed keys. */
export type UsageFiltersV1 = Partial<Readonly<Record<UsageDimensionV1, readonly string[]>>>;
/** `failed` keeps only the calls that carry a failure, in the totals, groups and calls alike. */
export interface UsageQueryV1 { readonly from: string; readonly to: string; readonly groupBy: UsageDimensionV1; readonly filters?: UsageFiltersV1; readonly calls?: number; readonly failed?: boolean }
/** The middle call and the call slower than nineteen in twenty. */
export interface UsageTimingV1 { readonly typical: UsageAmountV1; readonly slowest: UsageAmountV1 }
/** One group of calls. A model or provider group counts model calls only, a
 *  tool or skill group tool calls only. The key is absent on the totals, on
 *  calls with no key for the dimension, and on the one remainder row that
 *  sums every group past the busiest, which says how many it folded. */
export interface UsageGroupV1 {
  readonly key?: string;
  readonly label?: string;
  readonly folded?: number;
  /** A connection the group's calls went to: the only one, or on a provider
   *  group any one of them, since they all reach that provider. */
  readonly connectionId?: string;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly effectUnknown: number;
  readonly running: number;
  readonly inputTokens: UsageAmountV1;
  readonly outputTokens: UsageAmountV1;
  readonly totalTokens: UsageAmountV1;
  readonly cachedInputTokens: UsageAmountV1;
  readonly cacheWriteTokens: UsageAmountV1;
  readonly reasoningTokens: UsageAmountV1;
  readonly costUsd: UsageAmountV1;
  readonly firstReplyMs: UsageTimingV1;
  readonly replyMs: UsageTimingV1;
  readonly toolMs: UsageTimingV1;
}
/** The daemon's answer to one usage query: totals and groups aggregated from
 *  the invocation ledger, the model calls still running, and the latest calls. */
export interface UsageReportV1 { readonly schema: "UsageReportV1"; readonly from: string; readonly to: string; readonly groupBy: UsageDimensionV1; readonly filters: UsageFiltersV1; readonly totals: UsageGroupV1; readonly groups: readonly UsageGroupV1[]; readonly running: readonly UsageCallV1[]; readonly calls: readonly UsageCallV1[] }
export interface UsageSnapshotV1 { readonly schema: "UsageSnapshotV1"; readonly status: "ready" | "empty" | "degraded"; readonly availableFrom?: string; readonly windows: { readonly today: UsageReportV1; readonly days7: UsageReportV1; readonly days30: UsageReportV1 }; readonly providerLimits: readonly ProviderLimitV1[]; readonly toolCalls: readonly ToolCallLogEntryV1[]; readonly degradation?: "malformed_invocation_ledger" }
/** One limit window as the provider reported it: a plan window such as five
 *  hours or seven days, or an API rate limit on requests or tokens. */
export interface ProviderLimitWindowV1 { readonly measure: "plan" | "requests" | "tokens" | "input_tokens" | "output_tokens"; readonly usedShare: number; readonly windowMinutes?: number; readonly resetAt?: string }
/** A connected model connection and the latest limits its provider sent on an
 *  answer that passed through Connect. No reading until the next such call. */
export interface ProviderLimitV1 { readonly connectionId: string; readonly label: string; readonly provider: string; readonly reading?: { readonly readAt: string; readonly windows: readonly ProviderLimitWindowV1[] } }
