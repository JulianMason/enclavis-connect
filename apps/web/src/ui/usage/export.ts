import { count } from "../../data/say";
import type { UsageCallV1, UsageModelCallV1, UsageReportV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { number } from "./words";

/* A usage export holds counts, times and costs per call. It never holds prompts or keys. */
interface UsageExportCallV1 {
  readonly kind: UsageCallV1["kind"];
  readonly occurredAt: string;
  readonly attempt: number;
  readonly agent: string;
  readonly model?: string;
  readonly tool?: string;
  readonly connection?: string;
  readonly connectionGeneration?: number;
  readonly lifecycle: UsageCallV1["lifecycle"];
  readonly terminalClass?: string;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly estimatedCostUsd?: number;
  readonly billing?: UsageModelCallV1["billing"];
  readonly latencyMs?: number;
  readonly timeToFirstTokenMs?: number;
}
/** A token count, whole, as the screen says it. */
const whole = (value: number | undefined): number | undefined => value === undefined ? undefined : Math.round(value);
const exportCall = (call: UsageCallV1): UsageExportCallV1 => {
  const shared = { kind: call.kind, occurredAt: call.occurredAt, attempt: call.attempt, agent: call.agent.label, connection: call.connection?.label, connectionGeneration: call.connection?.generation, lifecycle: call.lifecycle, latencyMs: call.latencyMs.value };
  if (call.kind === "tool") return { ...shared, tool: call.tool.label };
  return {
    ...shared, model: call.model.upstreamModelId, terminalClass: call.terminalClass,
    inputTokens: whole(call.tokens.input.value), cachedInputTokens: whole(call.tokens.cacheRead.value), cacheWriteTokens: whole(call.tokens.cacheWrite.value), outputTokens: whole(call.tokens.output.value), reasoningTokens: whole(call.tokens.reasoning.value), totalTokens: whole(call.tokens.total.value),
    costUsd: call.costUsd.value, estimatedCostUsd: call.estimatedCostUsd.value, billing: call.billing, timeToFirstTokenMs: call.timeToFirstTokenMs.value,
  };
};
const csv = (report: UsageReportV1): string => {
  const header = ["window_from", "window_to", "kind", "occurred_at", "attempt", "agent", "model", "tool", "connection", "connection_generation", "lifecycle", "terminal_class", "input_tokens", "cached_input_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "total_tokens", "cost_usd", "estimated_cost_usd", "billing", "latency_ms", "ttft_ms"];
  const quote = (value: unknown): string => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const calls = report.calls.map(exportCall);
  const rows = calls.length === 0 ? [[report.from, report.to]] : calls.map((call) => [report.from, report.to, call.kind, call.occurredAt, call.attempt, call.agent, call.model, call.tool, call.connection, call.connectionGeneration, call.lifecycle, call.terminalClass, call.inputTokens, call.cachedInputTokens, call.cacheWriteTokens, call.outputTokens, call.reasoningTokens, call.totalTokens, call.costUsd, call.estimatedCostUsd, call.billing, call.latencyMs, call.timeToFirstTokenMs]);
  return [header.join(","), ...rows.map((row) => row.map(quote).join(","))].join("\n");
};
export const exportLimit = 10_000;
/** The file one export saves, and what to say once it is saved. */
export const exportFile = (full: UsageReportV1, format: "csv" | "json"): { readonly name: string; readonly body: string; readonly mediaType: "text/csv" | "application/json"; readonly said: string } => {
  const body = format === "csv" ? csv(full) : JSON.stringify({ schema: "UsageExportV1", window: { from: full.from, to: full.to }, filters: full.filters, calls: full.calls.map(exportCall) }, null, 2);
  const all = full.totals.modelCalls + full.totals.toolCalls;
  const held = full.calls.length < all ? ` It holds the latest ${number(full.calls.length)} of ${count(all, "call")}.` : "";
  return { name: `connect-usage-${full.from.slice(0, 10)}-${full.to.slice(0, 10)}.${format}`, body, mediaType: format === "csv" ? "text/csv" : "application/json", said: `Saved to Downloads.${held}` };
};
