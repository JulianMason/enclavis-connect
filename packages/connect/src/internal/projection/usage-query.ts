import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { AgentSnapshotV1, ConnectionSnapshotV1 } from "../../contracts/types.js";
import type { UsageAmountV1, UsageCallV1, UsageDimensionV1, UsageFiltersV1, UsageGroupV1, UsageQueryV1, UsageReportV1, UsageTimingV1 } from "../../contracts/usage-types.js";
import { agentLabelFor, agentLabelResolver } from "./agent-label.js";
import { isToolCall } from "./tool-call-log.js";

export interface UsageContext { readonly agents: AgentSnapshotV1; readonly connections: readonly ConnectionSnapshotV1[] }
export const usageDimensions: readonly UsageDimensionV1[] = ["provider", "model", "harness", "connection", "skill", "tool"];
export const usageCallsDefault = 20;
export const usageCallsMaximum = 10_000;
const runningMaximum = 50;

/* One reading of a figure inside an attempt: a number at or above zero, or nothing. */
const attemptNumber = (path: string): string => `CASE WHEN json_type(attempt.value, '${path}') IN ('integer', 'real') AND attempt.value ->> '${path}' >= 0 THEN attempt.value ->> '${path}' END`;
const attemptMillis = (from: string, to: string): string => `CASE WHEN json_type(attempt.value, '${to}') = 'text' THEN nullif(max(-1, CAST(round((julianday(attempt.value ->> '${to}') - julianday(attempt.value ->> '${from}')) * 86400000) AS INTEGER)), -1) END`;
const harnessOf = (row: string): string => `coalesce(attachment.agent_id, CASE WHEN ${row}.attachment_id LIKE 'grant:%' THEN substr(${row}.attachment_id, 7) WHEN ${row}.attachment_id = 'local-agent' THEN 'local' END, ${row}.attachment_id)`;

/* Every model attempt and every tool call in the window, as one row each.
   Rows are first narrowed on the indexed (model_attempt_format, created_at)
   pair; an attempt is never admitted before its invocation was created, nor
   after the invocation was last written. */
const uses = `
model_row AS (
  SELECT invocation.*, CASE WHEN json_valid(invocation.model_attempts_json) AND json_type(invocation.model_attempts_json) = 'array' THEN invocation.model_attempts_json ELSE '[]' END AS attempts
  FROM invocations AS invocation WHERE invocation.model_attempt_format = 'lease_v1' AND invocation.created_at < :to AND invocation.updated_at >= :from
),
model_use AS (
  SELECT 'model' AS kind, model_row.invocation_id, model_row.attachment_id, model_row.route_id, model_row.route_generation,
    attempt.value ->> '$.attempt' AS attempt, attempt.value ->> '$.admittedAt' AS occurred_at,
    CASE WHEN model_row.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') THEN model_row.lifecycle_state ELSE 'in_flight' END AS lifecycle,
    attempt.value ->> '$.terminalClass' AS terminal_class,
    ${harnessOf("model_row")} AS harness,
    attempt.value ->> '$.connectionId' AS connection, attempt.value ->> '$.connectionGeneration' AS generation,
    coalesce((SELECT named.value ->> '$.provider' FROM json_each(:names) AS named WHERE named.key = attempt.value ->> '$.connectionId'), model_connection.provider) AS provider,
    attempt.value ->> '$.upstreamModelId' AS model, NULL AS tool, NULL AS skill, NULL AS skill_label, model_connection.label AS connection_label,
    ${attemptNumber("$.usage.inputTokens")} AS input_tokens, ${attemptNumber("$.usage.outputTokens")} AS output_tokens,
    coalesce(${attemptNumber("$.usage.totalTokens")}, CASE WHEN ${attemptNumber("$.usage.inputTokens")} IS NOT NULL OR ${attemptNumber("$.usage.outputTokens")} IS NOT NULL THEN coalesce(${attemptNumber("$.usage.inputTokens")}, 0) + coalesce(${attemptNumber("$.usage.outputTokens")}, 0) END) AS total_tokens,
    ${attemptNumber("$.usage.cacheReadTokens")} AS cache_read_tokens, ${attemptNumber("$.usage.cacheWriteTokens")} AS cache_write_tokens, ${attemptNumber("$.usage.costUsd")} AS cost_usd,
    ${attemptMillis("$.admittedAt", "$.settledAt")} AS reply_ms, ${attemptMillis("$.admittedAt", "$.outputStartedAt")} AS first_reply_ms
  FROM model_row, json_each(model_row.attempts) AS attempt
  LEFT JOIN attachments AS attachment ON attachment.attachment_id = model_row.attachment_id
  LEFT JOIN model_connections AS model_connection ON model_connection.connection_id = attempt.value ->> '$.connectionId'
  WHERE json_type(attempt.value, '$.attempt') = 'integer' AND json_type(attempt.value, '$.connectionId') = 'text' AND json_type(attempt.value, '$.connectionGeneration') = 'integer'
    AND json_type(attempt.value, '$.upstreamModelId') = 'text' AND json_type(attempt.value, '$.admittedAt') = 'text'
),
tool_row AS (
  SELECT invocation.*, CASE WHEN json_valid(invocation.resource_address) THEN invocation.resource_address ELSE '{}' END AS address
  FROM invocations AS invocation WHERE invocation.model_attempt_format = 'legacy' AND invocation.created_at >= :from AND invocation.created_at < :to
),
tool_use AS (
  SELECT 'tool' AS kind, tool_row.invocation_id, tool_row.attachment_id, NULL AS route_id, NULL AS route_generation, 0 AS attempt, tool_row.created_at AS occurred_at,
    CASE WHEN tool_row.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') THEN tool_row.lifecycle_state ELSE 'in_flight' END AS lifecycle, NULL AS terminal_class,
    ${harnessOf("tool_row")} AS harness,
    tool_row.address ->> '$.connectionId' AS connection, tool_row.address ->> '$.connectionGeneration' AS generation, NULL AS provider, NULL AS model,
    CASE WHEN tool_row.address ->> '$.schema' = 'ConductorAddressV1' THEN 'execute' ELSE tool_row.address ->> '$.operationKey' END AS tool,
    tool_connection.package_id AS skill, package.manifest_json ->> '$.label' AS skill_label, tool_connection.label AS connection_label,
    NULL AS input_tokens, NULL AS output_tokens, NULL AS total_tokens, NULL AS cache_read_tokens, NULL AS cache_write_tokens, NULL AS cost_usd,
    CASE WHEN tool_row.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') THEN nullif(max(-1, CAST(round((julianday(tool_row.updated_at) - julianday(tool_row.created_at)) * 86400000) AS INTEGER)), -1) END AS reply_ms,
    NULL AS first_reply_ms
  FROM tool_row
  LEFT JOIN attachments AS attachment ON attachment.attachment_id = tool_row.attachment_id
  LEFT JOIN tool_connections AS tool_connection ON tool_connection.connection_id = tool_row.address ->> '$.connectionId'
  LEFT JOIN package_revisions AS package ON package.package_id = tool_connection.package_id AND package.revision = tool_connection.package_revision
  WHERE ${isToolCall("tool_row.address")}
)`;

const filtered = (filters: UsageFiltersV1): string => usageDimensions
  .filter((dimension) => filters[dimension] !== undefined)
  .map((dimension) => ` AND ${dimension} IN (SELECT value FROM json_each(:filter_${dimension}))`).join("");
const picked = (filters: UsageFiltersV1): string => `WITH ${uses},
picked AS (SELECT * FROM (SELECT * FROM model_use UNION ALL SELECT * FROM tool_use) WHERE occurred_at >= :from AND occurred_at < :to${filtered(filters)})`;

/* One statement aggregates the whole window and each group of it together.
   The middle and slowest times are ranked in SQL: the call at rank ceil(n/2)
   and the call at rank ceil(n * 19/20), written in whole numbers. */
const groupStatement = (dimension: UsageDimensionV1, filters: UsageFiltersV1): string => `${picked(filters)},
scoped AS (SELECT 1 AS whole, NULL AS grouped, * FROM picked UNION ALL SELECT 0 AS whole, ${dimension} AS grouped, * FROM picked),
timed AS (
  SELECT whole, grouped, 'first_reply' AS measure, first_reply_ms AS taken FROM scoped WHERE first_reply_ms IS NOT NULL
  UNION ALL SELECT whole, grouped, 'reply', reply_ms FROM scoped WHERE kind = 'model' AND reply_ms IS NOT NULL
  UNION ALL SELECT whole, grouped, 'tool', reply_ms FROM scoped WHERE kind = 'tool' AND reply_ms IS NOT NULL
),
ranked AS (SELECT whole, grouped, measure, taken, row_number() OVER (PARTITION BY whole, grouped, measure ORDER BY taken) AS place, count(*) OVER (PARTITION BY whole, grouped, measure) AS counted FROM timed),
timing AS (
  SELECT whole, grouped,
    max(CASE WHEN measure = 'first_reply' AND place = (counted + 1) / 2 THEN taken END) AS first_reply_typical, max(CASE WHEN measure = 'first_reply' AND place = (counted * 95 + 99) / 100 THEN taken END) AS first_reply_slowest,
    max(CASE WHEN measure = 'reply' AND place = (counted + 1) / 2 THEN taken END) AS reply_typical, max(CASE WHEN measure = 'reply' AND place = (counted * 95 + 99) / 100 THEN taken END) AS reply_slowest,
    max(CASE WHEN measure = 'tool' AND place = (counted + 1) / 2 THEN taken END) AS tool_typical, max(CASE WHEN measure = 'tool' AND place = (counted * 95 + 99) / 100 THEN taken END) AS tool_slowest
  FROM ranked GROUP BY whole, grouped
),
totals AS (
  SELECT whole, grouped, count(*) FILTER (WHERE kind = 'model') AS model_calls, count(*) FILTER (WHERE kind = 'tool') AS tool_calls,
    count(*) FILTER (WHERE lifecycle = 'succeeded') AS succeeded, count(*) FILTER (WHERE lifecycle = 'failed') AS failed, count(*) FILTER (WHERE lifecycle = 'effect_unknown') AS effect_unknown, count(*) FILTER (WHERE lifecycle = 'in_flight') AS running,
    sum(input_tokens) AS input_tokens, count(input_tokens) AS input_reported, sum(output_tokens) AS output_tokens, count(output_tokens) AS output_reported,
    sum(total_tokens) AS total_tokens, count(total_tokens) AS total_reported, sum(cost_usd) AS cost_usd, count(cost_usd) AS cost_reported,
    max(connection_label) AS connection_label, max(skill_label) AS skill_label
  FROM scoped GROUP BY whole, grouped
)
SELECT totals.*, timing.first_reply_typical, timing.first_reply_slowest, timing.reply_typical, timing.reply_slowest, timing.tool_typical, timing.tool_slowest
FROM totals LEFT JOIN timing ON timing.whole = totals.whole AND timing.grouped IS totals.grouped
ORDER BY totals.whole DESC, totals.model_calls + totals.tool_calls DESC, totals.grouped`;

const callStatement = (filters: UsageFiltersV1, running: boolean): string => `${picked(filters)}
SELECT invocation_id, attachment_id, route_id, route_generation, attempt, occurred_at, lifecycle, terminal_class, connection, generation, model, connection_label,
  input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost_usd, reply_ms, first_reply_ms
FROM picked WHERE kind = 'model'${running ? " AND lifecycle = 'in_flight'" : ""} ORDER BY occurred_at DESC, invocation_id, attempt DESC LIMIT :limit`;

type Figure = number | null;
type GroupRow = { readonly whole: number; readonly grouped: string | null; readonly model_calls: number; readonly tool_calls: number; readonly succeeded: number; readonly failed: number; readonly effect_unknown: number; readonly running: number; readonly input_tokens: Figure; readonly input_reported: number; readonly output_tokens: Figure; readonly output_reported: number; readonly total_tokens: Figure; readonly total_reported: number; readonly cost_usd: Figure; readonly cost_reported: number; readonly connection_label: string | null; readonly skill_label: string | null; readonly first_reply_typical: Figure; readonly first_reply_slowest: Figure; readonly reply_typical: Figure; readonly reply_slowest: Figure; readonly tool_typical: Figure; readonly tool_slowest: Figure };
type CallRow = { readonly invocation_id: string; readonly attachment_id: string; readonly route_id: string | null; readonly route_generation: number | null; readonly attempt: number; readonly occurred_at: string; readonly lifecycle: UsageCallV1["lifecycle"]; readonly terminal_class: UsageCallV1["terminalClass"] | null; readonly connection: string; readonly generation: number; readonly model: string; readonly connection_label: string | null; readonly input_tokens: Figure; readonly output_tokens: Figure; readonly total_tokens: Figure; readonly cache_read_tokens: Figure; readonly cache_write_tokens: Figure; readonly cost_usd: Figure; readonly reply_ms: Figure; readonly first_reply_ms: Figure };

const reported = (value: Figure): UsageAmountV1 => value === null ? { provenance: "unavailable" } : { value, provenance: "provider_reported" };
const measured = (value: Figure): UsageAmountV1 => value === null ? { provenance: "unavailable" } : { value, provenance: "measured" };
const summed = (value: Figure, reportedCalls: number): UsageAmountV1 => value === null ? { provenance: "unavailable" } : { value, provenance: "provider_reported", reportedCalls };
const timing = (typical: Figure, slowest: Figure): UsageTimingV1 => ({ typical: measured(typical), slowest: measured(slowest) });

/** The names the snapshots give each connection, and the provider each model connection reaches. */
const namesOf = (connections: readonly ConnectionSnapshotV1[]): ReadonlyMap<string, { readonly label: string; readonly provider?: string }> => new Map([
  ...connections.flatMap((snapshot) => snapshot.toolSources.map((item) => [item.connectionId, { label: item.label }] as const)),
  ...connections.flatMap((snapshot) => snapshot.models.map((item) => [item.connectionId, { label: item.label, provider: item.provider }] as const)),
]);

/** The catalogue name of each tool a connected source offers. */
const toolNamesOf = (connections: readonly ConnectionSnapshotV1[]): ReadonlyMap<string, string> => new Map(
  connections.flatMap((snapshot) => snapshot.toolSources.flatMap((item) => (item.detail?.operations ?? []).map((operation) => [operation.operationKey, operation.label] as const))),
);

/**
 * Answers one usage query from the invocation ledger. SQLite does the
 * counting, summing and ranking; this function only names what it returns.
 */
export const queryUsage = (database: DatabaseSync, context: UsageContext, query: UsageQueryV1): UsageReportV1 => {
  const filters = query.filters ?? {};
  const names = namesOf(context.connections);
  const toolNames = toolNamesOf(context.connections);
  const connectionLabel = (connectionId: string | null, stored: string | null): string => (connectionId === null ? undefined : names.get(connectionId)?.label) ?? stored ?? "Removed connection";
  const parameters: Record<string, SQLInputValue> = { from: query.from, to: query.to, names: JSON.stringify(Object.fromEntries(names)) };
  for (const dimension of usageDimensions) { const keys = filters[dimension]; if (keys !== undefined) parameters[`filter_${dimension}`] = JSON.stringify(keys); }
  const label = (row: GroupRow): string | undefined => {
    if (row.grouped === null) return undefined;
    if (query.groupBy === "harness") return agentLabelFor(context.agents, row.grouped);
    if (query.groupBy === "connection") return connectionLabel(row.grouped, row.connection_label);
    if (query.groupBy === "skill") return row.skill_label ?? "Removed skill";
    if (query.groupBy === "tool") return toolNames.get(row.grouped) ?? row.grouped;
    return row.grouped;
  };
  const group = (row: GroupRow): UsageGroupV1 => ({
    ...(row.grouped === null ? {} : { key: row.grouped, label: label(row) }),
    modelCalls: row.model_calls, toolCalls: row.tool_calls, succeeded: row.succeeded, failed: row.failed, effectUnknown: row.effect_unknown, running: row.running,
    inputTokens: summed(row.input_tokens, row.input_reported), outputTokens: summed(row.output_tokens, row.output_reported), totalTokens: summed(row.total_tokens, row.total_reported), costUsd: summed(row.cost_usd, row.cost_reported),
    firstReplyMs: timing(row.first_reply_typical, row.first_reply_slowest), replyMs: timing(row.reply_typical, row.reply_slowest), toolMs: timing(row.tool_typical, row.tool_slowest),
  });
  const rows = database.prepare(groupStatement(query.groupBy, filters)).all(parameters) as GroupRow[];
  const whole = rows.find((row) => row.whole === 1);
  const agentLabel = agentLabelResolver(database, context.agents);
  const call = (row: CallRow): UsageCallV1 => ({
    invocationId: row.invocation_id, attempt: row.attempt, occurredAt: row.occurred_at,
    agent: { attachmentId: row.attachment_id, label: agentLabel(row.attachment_id) },
    model: { ...(row.route_id === null ? {} : { routeId: row.route_id }), ...(row.route_generation === null ? {} : { routeGeneration: row.route_generation }), upstreamModelId: row.model },
    connection: { connectionId: row.connection, generation: row.generation, label: connectionLabel(row.connection, row.connection_label) },
    lifecycle: row.lifecycle, ...(row.terminal_class === null ? {} : { terminalClass: row.terminal_class }),
    tokens: { input: reported(row.input_tokens), output: reported(row.output_tokens), total: reported(row.total_tokens), cacheRead: reported(row.cache_read_tokens), cacheWrite: reported(row.cache_write_tokens) },
    costUsd: reported(row.cost_usd), latencyMs: measured(row.reply_ms), timeToFirstTokenMs: measured(row.first_reply_ms),
  });
  const calls = (running: boolean, limit: number): UsageCallV1[] => (database.prepare(callStatement(filters, running)).all({ ...parameters, limit }) as CallRow[]).map(call);
  const empty: GroupRow = { whole: 1, grouped: null, model_calls: 0, tool_calls: 0, succeeded: 0, failed: 0, effect_unknown: 0, running: 0, input_tokens: null, input_reported: 0, output_tokens: null, output_reported: 0, total_tokens: null, total_reported: 0, cost_usd: null, cost_reported: 0, connection_label: null, skill_label: null, first_reply_typical: null, first_reply_slowest: null, reply_typical: null, reply_slowest: null, tool_typical: null, tool_slowest: null };
  return {
    schema: "UsageReportV1", from: query.from, to: query.to, groupBy: query.groupBy, filters,
    totals: group(whole ?? empty), groups: rows.filter((row) => row.whole === 0).map(group),
    running: calls(true, runningMaximum), calls: calls(false, Math.min(Math.max(query.calls ?? usageCallsDefault, 1), usageCallsMaximum)),
  };
};

/** Whether any model attempt in the ledger cannot be read, so its totals may be low. */
export const usageLedgerMalformed = (database: DatabaseSync): boolean => (database.prepare(`SELECT EXISTS (
  SELECT 1 FROM invocations AS invocation WHERE invocation.model_attempt_format = 'lease_v1' AND (NOT json_valid(invocation.model_attempts_json) OR json_type(invocation.model_attempts_json) <> 'array' OR EXISTS (
    SELECT 1 FROM json_each(CASE WHEN json_valid(invocation.model_attempts_json) AND json_type(invocation.model_attempts_json) = 'array' THEN invocation.model_attempts_json ELSE '[]' END) AS attempt
    WHERE NOT (json_type(attempt.value, '$.attempt') = 'integer' AND json_type(attempt.value, '$.connectionId') = 'text' AND json_type(attempt.value, '$.connectionGeneration') = 'integer' AND json_type(attempt.value, '$.upstreamModelId') = 'text' AND json_type(attempt.value, '$.admittedAt') = 'text'))))
  AS malformed`).get() as { malformed: number }).malformed === 1;

/** When the first model or tool call in the ledger began, or nothing when there is none. */
export const usageAvailableFrom = (database: DatabaseSync): string | undefined => (database.prepare(`SELECT min(created_at) AS first FROM invocations
  WHERE model_attempt_format = 'lease_v1' OR (model_attempt_format = 'legacy' AND json_valid(resource_address) AND ${isToolCall("resource_address")})`).get() as { first: string | null }).first ?? undefined;
