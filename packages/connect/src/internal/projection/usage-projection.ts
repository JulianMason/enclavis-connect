import type { DatabaseSync } from "node:sqlite";
import type { AgentSnapshotV1, ConnectionSnapshotV1, UsageAmountV1, UsageBreakdownV1, UsageCallV1, UsageRangeV1, UsageSnapshotV1, UsageWindowV1 } from "../../contracts/types.js";
import { liveAttachments } from "../persistence/attachment-store.js";

type StoredAttempt = {
  readonly attempt?: number; readonly status?: "admitted" | "settled"; readonly connectionId?: string; readonly connectionGeneration?: number; readonly upstreamModelId?: string;
  readonly admittedAt?: string; readonly settledAt?: string; readonly outputStartedAt?: string; readonly terminalClass?: UsageCallV1["terminalClass"];
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number; readonly cacheReadTokens?: number; readonly cacheWriteTokens?: number; readonly costUsd?: number };
};
type StoredRow = { readonly invocation_id: string; readonly attachment_id: string; readonly route_id: string | null; readonly route_generation: number | null; readonly lifecycle_state: UsageCallV1["lifecycle"] | "accepted" | "approval_pending" | "dispatching"; readonly model_attempts_json: string; readonly model_attempt_format: string };

const unavailable = (): UsageAmountV1 => ({ provenance: "unavailable" });
const reported = (value: number | undefined): UsageAmountV1 => value === undefined ? unavailable() : { value, provenance: "provider_reported" };
const measured = (value: number | undefined): UsageAmountV1 => value === undefined ? unavailable() : { value, provenance: "measured" };
const nameFor = (snapshot: AgentSnapshotV1, attachmentId: string, agentByAttachment: ReadonlyMap<string, string>): string => {
  const agentId = agentByAttachment.get(attachmentId);
  return snapshot.agents.find((agent) => agent.agentId === agentId)?.displayName ?? agentId ?? attachmentId;
};
const connectionName = (connections: readonly ConnectionSnapshotV1[], connectionId: string): string => connections.flatMap((snapshot) => [...snapshot.models, ...snapshot.toolSources]).find((item) => item.connectionId === connectionId)?.label ?? connectionId;
const number = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const time = (value: string | undefined): number | undefined => value === undefined ? undefined : Number.isFinite(Date.parse(value)) ? Date.parse(value) : undefined;
const millis = (from: string | undefined, to: string | undefined): number | undefined => { const left = time(from); const right = time(to); return left === undefined || right === undefined || right < left ? undefined : right - left; };
const lifecycle = (value: StoredRow["lifecycle_state"]): UsageCallV1["lifecycle"] => value === "succeeded" ? "succeeded" : value === "failed" ? "failed" : value === "effect_unknown" ? "effect_unknown" : "in_flight";
const total = (attempt: StoredAttempt): number | undefined => number(attempt.usage?.totalTokens) ?? ((number(attempt.usage?.inputTokens) !== undefined || number(attempt.usage?.outputTokens) !== undefined) ? (number(attempt.usage?.inputTokens) ?? 0) + (number(attempt.usage?.outputTokens) ?? 0) : undefined);

const amountTotal = (items: readonly UsageCallV1[], get: (item: UsageCallV1) => UsageAmountV1): UsageAmountV1 => {
  const values = items.map(get).filter((item): item is Required<UsageAmountV1> => item.value !== undefined);
  return values.length === 0 ? unavailable() : { value: values.reduce((sum, item) => sum + item.value, 0), provenance: values.every((item) => item.provenance === "provider_reported") ? "provider_reported" : values.every((item) => item.provenance === "measured") ? "measured" : "estimate" };
};
const breakdown = (key: string, label: string, calls: readonly UsageCallV1[]): UsageBreakdownV1 => ({
  key, label, calls: calls.length, succeeded: calls.filter((call) => call.lifecycle === "succeeded").length, failed: calls.filter((call) => call.lifecycle === "failed").length, effectUnknown: calls.filter((call) => call.lifecycle === "effect_unknown").length,
  inputTokens: amountTotal(calls, (call) => call.tokens.input), outputTokens: amountTotal(calls, (call) => call.tokens.output), totalTokens: amountTotal(calls, (call) => call.tokens.total), costUsd: amountTotal(calls, (call) => call.costUsd),
});
const grouped = (calls: readonly UsageCallV1[], key: (call: UsageCallV1) => readonly [string, string]): readonly UsageBreakdownV1[] => {
  const groups = new Map<string, { label: string; calls: UsageCallV1[] }>();
  for (const call of calls) { const [id, label] = key(call); const group = groups.get(id) ?? { label, calls: [] }; group.calls.push(call); groups.set(id, group); }
  return [...groups.entries()].map(([id, group]) => breakdown(id, group.label, group.calls)).sort((left, right) => right.calls - left.calls || left.label.localeCompare(right.label));
};
const window = (calls: readonly UsageCallV1[], from: Date, to: Date): UsageWindowV1 => {
  const selected = calls.filter((call) => { const at = new Date(call.occurredAt); return at >= from && at < to; });
  return { from: from.toISOString(), to: to.toISOString(), calls: selected, totals: breakdown("total", "Total", selected), byAgent: grouped(selected, (call) => [call.agent.attachmentId, call.agent.label]), byModel: grouped(selected, (call) => [call.model.upstreamModelId, call.model.upstreamModelId]), byConnection: grouped(selected, (call) => [call.connection.connectionId, call.connection.label]) };
};

/** Reads the existing invocation ledger only; it never materializes a second usage store. */
const readCalls = (database: DatabaseSync, agents: AgentSnapshotV1, connections: readonly ConnectionSnapshotV1[]): { readonly calls: UsageCallV1[]; readonly malformed: boolean } => {
  const agentByAttachment = new Map(liveAttachments(database).map((attachment) => [attachment.attachmentId, attachment.agentId] as const));
  const rows = database.prepare("SELECT invocation_id, attachment_id, route_id, route_generation, lifecycle_state, model_attempts_json, model_attempt_format FROM invocations WHERE model_attempt_format = 'lease_v1' ORDER BY invocation_id").all() as StoredRow[];
  const calls: UsageCallV1[] = [];
  let malformed = false;
  for (const row of rows) {
    let attempts: StoredAttempt[];
    try { attempts = JSON.parse(row.model_attempts_json) as StoredAttempt[]; } catch { malformed = true; continue; }
    if (!Array.isArray(attempts)) { malformed = true; continue; }
    for (const attempt of attempts) {
      if (typeof attempt.attempt !== "number" || typeof attempt.connectionId !== "string" || typeof attempt.connectionGeneration !== "number" || typeof attempt.upstreamModelId !== "string" || typeof attempt.admittedAt !== "string") { malformed = true; continue; }
      calls.push({
        invocationId: row.invocation_id, attempt: attempt.attempt, occurredAt: attempt.admittedAt,
        agent: { attachmentId: row.attachment_id, label: nameFor(agents, row.attachment_id, agentByAttachment) },
        model: { ...(row.route_id === null ? {} : { routeId: row.route_id }), ...(row.route_generation === null ? {} : { routeGeneration: row.route_generation }), upstreamModelId: attempt.upstreamModelId },
        connection: { connectionId: attempt.connectionId, generation: attempt.connectionGeneration, label: connectionName(connections, attempt.connectionId) },
        lifecycle: lifecycle(row.lifecycle_state), ...(attempt.terminalClass === undefined ? {} : { terminalClass: attempt.terminalClass }),
        tokens: { input: reported(number(attempt.usage?.inputTokens)), output: reported(number(attempt.usage?.outputTokens)), total: reported(total(attempt)), cacheRead: reported(number(attempt.usage?.cacheReadTokens)), cacheWrite: reported(number(attempt.usage?.cacheWriteTokens)) },
        costUsd: reported(number(attempt.usage?.costUsd)), latencyMs: measured(millis(attempt.admittedAt, attempt.settledAt)), timeToFirstTokenMs: measured(millis(attempt.admittedAt, attempt.outputStartedAt)),
      });
    }
  }
  calls.sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt) || left.invocationId.localeCompare(right.invocationId) || left.attempt - right.attempt);
  return { calls, malformed };
};

export const projectInvocationUsage = (database: DatabaseSync, agents: AgentSnapshotV1, connections: readonly ConnectionSnapshotV1[], now = new Date()): UsageSnapshotV1 => {
  const { calls, malformed } = readCalls(database, agents, connections);
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  return { schema: "UsageSnapshotV1", status: malformed ? "degraded" : calls.length === 0 ? "empty" : "ready", ...(calls[0] === undefined ? {} : { availableFrom: calls[0].occurredAt }), windows: { today: window(calls, start, now), days7: window(calls, new Date(start.getTime() - 6 * day), now), days30: window(calls, new Date(start.getTime() - 29 * day), now) }, providerLimits: [], ...(malformed ? { degradation: "malformed_invocation_ledger" } : {}) };
};

/** A bounded owner query for the exact custom window selected by the user. */
export const projectInvocationUsageRange = (database: DatabaseSync, agents: AgentSnapshotV1, connections: readonly ConnectionSnapshotV1[], from: Date, to: Date): UsageRangeV1 => {
  const { calls } = readCalls(database, agents, connections);
  return { schema: "UsageRangeV1", window: window(calls, from, to) };
};
