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
  /** What the call would cost at the provider's published API price, when the provider reported no cost. */
  readonly estimatedCostUsd: UsageAmountV1;
  /** How the call's connection was paid for: a plan, or per token. */
  readonly billing: "plan" | "pay_per_token";
  readonly timeToFirstTokenMs: UsageAmountV1;
}
/** One tool call through a connection. Its arguments and result stay in the invocation ledger. */
export interface UsageToolCallV1 extends UsageCallBaseV1 {
  readonly kind: "tool";
  readonly tool: { readonly operationKey: string; readonly label: string };
  readonly connection?: { readonly connectionId: string; readonly generation?: number; readonly label: string };
}
export type UsageCallV1 = UsageModelCallV1 | UsageToolCallV1;
/** What a usage query groups by. Model calls carry a provider, a model and a
 *  billing, "plan" or "pay_per_token"; tool calls carry a tool, and a skill
 *  when a skill brought their connection. */
export type UsageDimensionV1 = "provider" | "model" | "harness" | "connection" | "skill" | "tool" | "billing";
/** Each dimension keeps the calls whose key is one of the listed keys. */
export type UsageFiltersV1 = Partial<Readonly<Record<UsageDimensionV1, readonly string[]>>>;
/** Buckets the window over time. The boundaries ascend, the first is the window's
 *  from and the last its to; each bucket runs from one boundary to the next. A
 *  split names the five busiest models or harnesses of the whole window and sums the rest. */
export interface UsageSeriesQueryV1 { readonly boundaries: readonly string[]; readonly splitBy?: "model" | "harness" }
/** `failed` keeps only the calls that carry a failure, in the totals, groups, series and calls alike. */
export interface UsageQueryV1 { readonly from: string; readonly to: string; readonly groupBy: UsageDimensionV1; readonly filters?: UsageFiltersV1; readonly calls?: number; readonly failed?: boolean; readonly series?: UsageSeriesQueryV1 }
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
  /** The cost providers reported. */
  readonly costUsd: UsageAmountV1;
  /** The estimated cost of pay per token calls that reported none, kept apart from what was reported. */
  readonly estimatedCostUsd: UsageAmountV1;
  /** What plan calls would have cost at the provider's API price. */
  readonly apiValueUsd: UsageAmountV1;
  /** Model calls with tokens but no reported cost and no known price. */
  readonly unpricedCalls: number;
  /** Model calls with no reported cost and no estimate, by why: no_price is unpricedCalls; no_usage counts answers that reported no tokens. */
  readonly unpricedByReason: { readonly no_price: number; readonly no_usage: number };
  /** What cache reads saved, less what cache writes cost over plain input, at the API price. */
  readonly cacheSavingsUsd: UsageAmountV1;
  /** Model attempts that did not succeed, by how each ended. */
  readonly failures: UsageFailuresV1;
  readonly firstReplyMs: UsageTimingV1;
  readonly replyMs: UsageTimingV1;
  readonly toolMs: UsageTimingV1;
}
/** A provider failure is counted by its cause: rate limited (429), sign in expired (401), provider unavailable (5xx or not reached) or request refused (any other status). */
export interface UsageFailuresV1 { readonly providerRefusal: number; readonly rateLimited: number; readonly signInExpired: number; readonly providerUnavailable: number; readonly requestRefused: number; readonly localFailure: number; readonly partialStream: number; readonly effectUnknown: number }
/** The figures of one bucket or of one split of it. Costs are kept as reported and as estimated, apart.
 *  Input counts every prompt token; cached input and cache writes are parts of it. */
export interface UsageSeriesFiguresV1 { readonly calls: number; readonly failed: number; readonly inputTokens: number; readonly cachedInputTokens: number; readonly cacheWriteTokens: number; readonly outputTokens: number; readonly reasoningTokens: number; readonly costUsd: number; readonly estimatedCostUsd: number }
/** A split's key is absent on the one that sums every model or harness past the window's five busiest. A split by model counts model calls only. */
export interface UsageSeriesSplitV1 extends UsageSeriesFiguresV1 { readonly key?: string; readonly label: string }
export interface UsageBucketV1 extends UsageSeriesFiguresV1 { readonly from: string; readonly to: string; readonly splits?: readonly UsageSeriesSplitV1[] }
export interface UsageSeriesV1 { readonly splitBy?: "model" | "harness"; readonly buckets: readonly UsageBucketV1[] }
/** The daemon's answer to one usage query: totals and groups aggregated from
 *  the invocation ledger, the model calls still running, and the latest calls. */
export interface UsageReportV1 { readonly schema: "UsageReportV1"; readonly from: string; readonly to: string; readonly groupBy: UsageDimensionV1; readonly filters: UsageFiltersV1; readonly totals: UsageGroupV1; readonly groups: readonly UsageGroupV1[]; readonly series?: UsageSeriesV1; readonly running: readonly UsageCallV1[]; readonly calls: readonly UsageCallV1[] }
export interface UsageSnapshotV1 { readonly schema: "UsageSnapshotV1"; readonly status: "ready" | "empty" | "degraded"; readonly availableFrom?: string; readonly windows: { readonly today: UsageReportV1; readonly days7: UsageReportV1; readonly days30: UsageReportV1 }; readonly providerLimits: readonly ProviderLimitV1[]; readonly toolCalls: readonly ToolCallLogEntryV1[]; readonly degradation?: "malformed_invocation_ledger" }
/** One limit window as the provider reported it: a plan window such as five
 *  hours or seven days, or an API rate limit on requests or tokens. `name` is
 *  the name the provider's own client shows for a limit beyond its usual ones,
 *  such as a limit on one model, and `limitId` the provider's id for that limit
 *  when the two differ. */
export interface ProviderLimitWindowV1 { readonly measure: "plan" | "requests" | "tokens" | "input_tokens" | "output_tokens"; readonly usedShare: number; readonly windowMinutes?: number; readonly resetAt?: string; readonly name?: string; readonly limitId?: string }
/** What GET /v1/limits on the harness model endpoint answers: each plan the caller's models run on, with the
 *  limits Connect last recorded for it, from a plan use read or an answer's headers. No secret, address or account. */
export interface ProviderLimitsV1 { readonly schema: "ProviderLimitsV1"; readonly connections: readonly { readonly connectionId: string; readonly provider: string; readonly product: string; readonly plan?: string; readonly readAt?: string; readonly source?: "read" | "answer"; readonly windows: readonly ProviderLimitWindowV1[] }[] }
/** How a plan's provider reports its use: a read Connect asks for, the headers of each answer, or not at all. */
export type PlanReportV1 = "read" | "answers" | "none";
/** A connected model connection and the latest limits its provider reported,
 *  from a plan use read or from an answer that passed through Connect.
 *  `planReport` and `product`, the plan's own product name, are set for a plan sign in and absent for a key. */
export interface ProviderLimitV1 { readonly connectionId: string; readonly label: string; readonly provider: string; readonly planReport?: PlanReportV1; readonly product?: string; readonly reading?: { readonly readAt: string; readonly source: "read" | "answer"; readonly plan?: string; readonly windows: readonly ProviderLimitWindowV1[] } }
