import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { AgentSnapshotV1, ConnectionSnapshotV1 } from "../../contracts/types.js";
import type { UsageAmountV1, UsageBucketV1, UsageCallV1, UsageDimensionV1, UsageFiltersV1, UsageGroupV1, UsageModelCallV1, UsageQueryV1, UsageReportV1, UsageSeriesFiguresV1, UsageSeriesQueryV1, UsageSeriesSplitV1, UsageTimingV1 } from "../../contracts/usage-types.js";
import { routeOperationLabel } from "../../contracts/operation-label.js";
import { writeCounter } from "../persistence/write-counter.js";
import { isPlan } from "../credentials/oauth-profile.js";
import { agentLabelResolver, callerLabelFor } from "./agent-label.js";
import { isToolCall } from "./tool-call-log.js";

export interface UsageContext { readonly agents: AgentSnapshotV1; readonly connections: readonly ConnectionSnapshotV1[] }
export const usageDimensions: readonly UsageDimensionV1[] = ["provider", "model", "harness", "connection", "skill", "tool", "billing"];
export const usageCallsDefault = 20;
export const usageCallsMaximum = 10_000;
/** The longest window one query may read, so no query scans the whole ledger. */
export const usageLongestWindowMs = 366 * 86_400_000;
/** The most groups a report names; the rest are summed into one remainder row. */
export const usageGroupsMaximum = 50;
/** A usage window as the ledger stores time: canonical UTC text with a four
 *  digit year, so SQLite's text comparison orders it the way the clock does.
 *  Any other spelling of the same instant compares as text and moves the bound. */
export const usageWindow = (fromText: string, toText: string): { readonly from: string; readonly to: string } | undefined => {
  const from = Date.parse(fromText); const to = Date.parse(toText);
  if (!(Number.isFinite(from) && Number.isFinite(to) && from < to && to - from <= usageLongestWindowMs)) return undefined;
  const window = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  return /^\d{4}-/.test(window.from) && /^\d{4}-/.test(window.to) ? window : undefined;
};
/** The most buckets one series may ask for: an hour each over the longest window fits. */
export const usageBucketsMaximum = 10_000;
/** A series' boundaries in the ledger's spelling of time, when they ascend from the window's from to its to. */
export const usageSeriesBoundaries = (window: { readonly from: string; readonly to: string }, series: UsageSeriesQueryV1): readonly string[] | undefined => {
  if (series.boundaries.length < 2 || series.boundaries.length > usageBucketsMaximum + 1) return undefined;
  const times = series.boundaries.map((text) => Date.parse(text));
  if (!times.every((time, index) => Number.isFinite(time) && (index === 0 || time > times[index - 1]!))) return undefined;
  const boundaries = times.map((time) => new Date(time).toISOString());
  return boundaries[0] === window.from && boundaries.at(-1) === window.to ? boundaries : undefined;
};
const runningMaximum = 50;
/* An invocation's last attempt is admitted within a day of its creation: at
   most sixteen attempts, each held to one five minute pass and at most an
   hour of provider retry wait. So an attempt in the window belongs to an
   invocation created no earlier than a day before the window opens. */
const invocationSpanMs = 86_400_000;

/* Why an attempt did not answer: its own recorded failure; for the last attempt of
   an older row, the invocation's failure or effect reason; else its terminal class. */
const attemptFailure = (part: "reason" | "message", failed: string, unknown: string, otherwise: string): string => `CASE
      WHEN attempt.failure_${part} IS NOT NULL THEN attempt.failure_${part}
      WHEN attempt.status <> 'settled' OR attempt.terminal_class = 'success' THEN NULL
      WHEN attempt.final AND model_row.lifecycle_state = 'failed' THEN model_row.${failed}
      WHEN attempt.final AND model_row.lifecycle_state = 'effect_unknown' THEN ${unknown.startsWith("'") ? unknown : `model_row.${unknown}`}
      ELSE ${otherwise} END`;
const harnessOf = (row: string): string => `coalesce(attachment.agent_id, CASE WHEN ${row}.attachment_id LIKE 'grant:%' THEN substr(${row}.attachment_id, 7) WHEN ${row}.attachment_id = 'local-agent' THEN 'local' END, ${row}.attachment_id)`;

/* Every model attempt and every tool call in the window, as one row each.
   Rows are first narrowed on the indexed (model_attempt_format, created_at)
   pair, bounded on both ends; an attempt is never admitted before its
   invocation was created, nor after the invocation was last written. Each
   attempt's figures come from invocation_attempts, written with the attempt. */
const uses = `
model_row AS (
  SELECT invocation.* FROM invocations AS invocation WHERE invocation.connection_check = 0 AND invocation.model_attempt_format = 'lease_v1' AND invocation.created_at >= :earliest AND invocation.created_at < :to AND invocation.updated_at >= :from
),
model_use AS (
  SELECT 'model' AS kind, model_row.invocation_id, model_row.attachment_id, model_row.route_id, model_row.route_generation,
    attempt.attempt, attempt.admitted_at AS occurred_at,
    CASE WHEN model_row.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') THEN model_row.lifecycle_state ELSE 'in_flight' END AS lifecycle,
    attempt.terminal_class,
    ${harnessOf("model_row")} AS harness,
    attempt.connection_id AS connection, attempt.connection_generation AS generation,
    coalesce((SELECT named.value ->> '$.provider' FROM json_each(:names) AS named WHERE named.key = attempt.connection_id), model_connection.provider) AS provider,
    attempt.upstream_model_id AS model, NULL AS tool, NULL AS skill, NULL AS skill_label, model_connection.label AS connection_label,
    attempt.input_tokens, attempt.output_tokens, attempt.total_tokens, attempt.cache_read_tokens, attempt.cache_write_tokens, attempt.reasoning_tokens, attempt.cost_usd,
    attempt.reply_ms, attempt.first_reply_ms,
    ${attemptFailure("reason", "failure_reason", "effect_reason", "attempt.terminal_class")} AS failure_reason,
    ${attemptFailure("message", "failure_message", "'Connect does not know whether this call finished.'", "'The model did not answer.'")} AS failure_message,
    attempt.estimated_cost_usd, attempt.cache_savings_usd,
    coalesce(attempt.billing, CASE WHEN attempt.connection_id IN (SELECT value FROM json_each(:plans)) THEN 'plan' ELSE 'pay_per_token' END) AS billing,
    CASE WHEN attempt.terminal_class = 'provider_failure' THEN model_row.model_attempts_json ->> ('$[' || attempt.position || '].providerStatus') END AS provider_status
  FROM model_row JOIN invocation_attempts AS attempt ON attempt.invocation_id = model_row.invocation_id
  LEFT JOIN attachments AS attachment ON attachment.attachment_id = model_row.attachment_id
  LEFT JOIN model_connections AS model_connection ON model_connection.connection_id = attempt.connection_id
),
tool_row AS (
  SELECT invocation.*, CASE WHEN json_valid(invocation.resource_address) THEN invocation.resource_address ELSE '{}' END AS address
  FROM invocations AS invocation WHERE invocation.connection_check = 0 AND invocation.model_attempt_format = 'legacy' AND invocation.created_at >= :from AND invocation.created_at < :to
),
tool_use AS (
  SELECT 'tool' AS kind, tool_row.invocation_id, tool_row.attachment_id, NULL AS route_id, NULL AS route_generation, 0 AS attempt, tool_row.created_at AS occurred_at,
    CASE WHEN tool_row.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') THEN tool_row.lifecycle_state ELSE 'in_flight' END AS lifecycle, NULL AS terminal_class,
    ${harnessOf("tool_row")} AS harness,
    tool_row.address ->> '$.connectionId' AS connection, tool_row.address ->> '$.connectionGeneration' AS generation, NULL AS provider, NULL AS model,
    CASE WHEN tool_row.address ->> '$.schema' = 'ConductorAddressV1' THEN 'execute' ELSE tool_row.address ->> '$.operationKey' END AS tool,
    tool_connection.package_id AS skill, package.manifest_json ->> '$.label' AS skill_label, tool_connection.label AS connection_label,
    NULL AS input_tokens, NULL AS output_tokens, NULL AS total_tokens, NULL AS cache_read_tokens, NULL AS cache_write_tokens, NULL AS reasoning_tokens, NULL AS cost_usd,
    CASE WHEN tool_row.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') THEN nullif(max(-1, CAST(round((julianday(tool_row.updated_at) - julianday(tool_row.created_at)) * 86400000) AS INTEGER)), -1) END AS reply_ms,
    NULL AS first_reply_ms,
    CASE WHEN tool_row.lifecycle_state = 'failed' THEN tool_row.failure_reason WHEN tool_row.lifecycle_state = 'effect_unknown' THEN tool_row.effect_reason END AS failure_reason,
    CASE WHEN tool_row.lifecycle_state = 'failed' THEN tool_row.failure_message WHEN tool_row.lifecycle_state = 'effect_unknown' THEN 'Connect does not know whether this call finished.' END AS failure_message,
    NULL AS estimated_cost_usd, NULL AS cache_savings_usd, NULL AS billing, NULL AS provider_status
  FROM tool_row
  LEFT JOIN attachments AS attachment ON attachment.attachment_id = tool_row.attachment_id
  LEFT JOIN tool_connections AS tool_connection ON tool_connection.connection_id = tool_row.address ->> '$.connectionId'
  LEFT JOIN package_revisions AS package ON package.package_id = tool_connection.package_id AND package.revision = tool_connection.package_revision
  WHERE ${isToolCall("tool_row.address")}
)`;

const filtered = (filters: UsageFiltersV1): string => usageDimensions
  .filter((dimension) => filters[dimension] !== undefined)
  .map((dimension) => ` AND ${dimension} IN (SELECT value FROM json_each(:filter_${dimension}))`).join("");
/* Only the columns a statement reads are kept, so the rows it holds stay narrow. */
const picked = (columns: string, filters: UsageFiltersV1, failedOnly: boolean): string => `WITH ${uses},
picked AS MATERIALIZED (SELECT ${columns} FROM (SELECT * FROM model_use UNION ALL SELECT * FROM tool_use) WHERE occurred_at >= :from AND occurred_at < :to${filtered(filters)}${failedOnly ? " AND failure_reason IS NOT NULL" : ""})`;

/** The calls each dimension names: a model or provider only model calls, a tool or skill only tool calls. */
const reaches: Record<UsageDimensionV1, string> = { provider: " AND kind = 'model'", model: " AND kind = 'model'", billing: " AND kind = 'model'", tool: " AND kind = 'tool'", skill: " AND kind = 'tool'", harness: "", connection: "" };

/* The times of one measure in a group, sorted, and the time at rank ceil(n/2)
   and at rank ceil(n * 19/20), written in whole numbers. */
const sortedTimes = (name: string, taken: string, only: string): string => `json_group_array(${taken} ORDER BY ${taken}) FILTER (WHERE ${only}${taken} IS NOT NULL) AS ${name}_sorted, count(${taken}) FILTER (WHERE ${only}1) AS ${name}_counted`;
const rankedTimes = (name: string): string => `CASE WHEN ${name}_counted > 0 THEN ${name}_sorted ->> ((${name}_counted + 1) / 2 - 1) END AS ${name}_typical, CASE WHEN ${name}_counted > 0 THEN ${name}_sorted ->> ((${name}_counted * 95 + 99) / 100 - 1) END AS ${name}_slowest`;

/* One statement aggregates the whole window and each group of it together.
   Only the busiest groups are named; every other group is summed into one
   remainder row, so the groups still add up to the calls they cover. The
   middle and slowest times are ranked in the same pass as the totals. */
const groupColumns = (dimension: UsageDimensionV1): string => [...new Set([dimension, "kind", "lifecycle", "connection", "connection_label", "skill_label", "input_tokens", "output_tokens", "total_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "cost_usd", "reply_ms", "first_reply_ms", "terminal_class", "estimated_cost_usd", "cache_savings_usd", "billing", "provider_status"])].join(", ");
/* How the failed model attempts ended. A provider failure is told apart by the status the provider
   answered with. invocation_attempts keeps no column for it, so only these few rows read it from
   the attempt JSON. A failure with no status is one the provider could not be reached for. */
const providerFailed = "terminal_class = 'provider_failure' AND ";
const endings = {
  provider_refusal: "terminal_class = 'provider_refusal'",
  rate_limited: `${providerFailed}provider_status = 429`,
  sign_in_expired: `${providerFailed}provider_status = 401`,
  provider_unavailable: `${providerFailed}coalesce(provider_status, 500) >= 500`,
  request_refused: `${providerFailed}provider_status < 500 AND provider_status NOT IN (401, 429)`,
  local_failure: "terminal_class = 'local_failure'",
  partial_stream: "terminal_class = 'partial_stream'",
  effect_unknown: "terminal_class = 'effect_unknown'",
} as const;
/* The figures of one group. The whole window is one group; a named group or the remainder is another. */
const groupFigures = (dimension: UsageDimensionV1): string => `count(DISTINCT member) AS members, count(*) FILTER (WHERE kind = 'model') AS model_calls, count(*) FILTER (WHERE kind = 'tool') AS tool_calls,
    count(*) FILTER (WHERE lifecycle = 'succeeded') AS succeeded, count(*) FILTER (WHERE lifecycle = 'failed') AS failed, count(*) FILTER (WHERE lifecycle = 'effect_unknown') AS effect_unknown, count(*) FILTER (WHERE lifecycle = 'in_flight') AS running,
    sum(input_tokens) AS input_tokens, count(input_tokens) AS input_reported, sum(output_tokens) AS output_tokens, count(output_tokens) AS output_reported,
    sum(total_tokens) AS total_tokens, count(total_tokens) AS total_reported, sum(cache_read_tokens) AS cache_read_tokens, count(cache_read_tokens) AS cache_read_reported,
    sum(cache_write_tokens) AS cache_write_tokens, count(cache_write_tokens) AS cache_write_reported,
    sum(reasoning_tokens) AS reasoning_tokens, count(reasoning_tokens) AS reasoning_reported, sum(cost_usd) AS cost_usd, count(cost_usd) AS cost_reported,
    sum(estimated_cost_usd) FILTER (WHERE billing = 'pay_per_token') AS estimated_usd, count(estimated_cost_usd) FILTER (WHERE billing = 'pay_per_token') AS estimated_calls,
    sum(estimated_cost_usd) FILTER (WHERE billing = 'plan') AS api_value_usd, count(estimated_cost_usd) FILTER (WHERE billing = 'plan') AS api_value_calls,
    count(*) FILTER (WHERE kind = 'model' AND cost_usd IS NULL AND estimated_cost_usd IS NULL AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)) AS unpriced_calls,
    count(*) FILTER (WHERE kind = 'model' AND lifecycle = 'succeeded' AND cost_usd IS NULL AND estimated_cost_usd IS NULL AND input_tokens IS NULL AND output_tokens IS NULL) AS no_usage_calls,
    sum(cache_savings_usd) AS cache_savings_usd, count(cache_savings_usd) AS cache_savings_calls,
    ${Object.entries(endings).map(([ending, when]) => `count(*) FILTER (WHERE ${when}) AS ended_${ending}`).join(", ")},
    max(connection_label) AS connection_label, max(skill_label) AS skill_label,
    CASE WHEN grouped IS NOT NULL AND (count(DISTINCT connection) = 1${dimension === "provider" ? " OR 1" : ""}) THEN max(connection) END AS a_connection,
    ${sortedTimes("first_reply", "first_reply_ms", "")}, ${sortedTimes("reply", "reply_ms", "kind = 'model' AND ")}, ${sortedTimes("tool", "reply_ms", "kind = 'tool' AND ")}`;
const groupStatement = (dimension: UsageDimensionV1, filters: UsageFiltersV1, failedOnly: boolean): string => `${picked(groupColumns(dimension), filters, failedOnly)},
kept AS (SELECT ${dimension} AS member FROM picked WHERE ${dimension} IS NOT NULL${reaches[dimension]} GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT :groups),
totals AS (
  SELECT 1 AS whole, 0 AS other, NULL AS grouped, ${groupFigures(dimension)} FROM (SELECT NULL AS member, NULL AS grouped, picked.* FROM picked) HAVING count(*) > 0
  UNION ALL
  SELECT 0, other, grouped, ${groupFigures(dimension)} FROM (
    SELECT CASE WHEN ${dimension} IS NULL OR ${dimension} IN (SELECT member FROM kept) THEN 0 ELSE 1 END AS other, CASE WHEN ${dimension} IN (SELECT member FROM kept) THEN ${dimension} END AS grouped, ${dimension} AS member, picked.*
    FROM picked WHERE 1${reaches[dimension]}
  ) GROUP BY other, grouped
)
SELECT whole, other, grouped, members, model_calls, tool_calls, succeeded, failed, effect_unknown, running, input_tokens, input_reported, output_tokens, output_reported, total_tokens, total_reported,
  cache_read_tokens, cache_read_reported, cache_write_tokens, cache_write_reported, reasoning_tokens, reasoning_reported, cost_usd, cost_reported, estimated_usd, estimated_calls, api_value_usd, api_value_calls, unpriced_calls, no_usage_calls, cache_savings_usd, cache_savings_calls,
  ${Object.keys(endings).map((ending) => `ended_${ending}`).join(", ")}, connection_label, skill_label, a_connection,
  ${rankedTimes("first_reply")}, ${rankedTimes("reply")}, ${rankedTimes("tool")}
FROM totals ORDER BY whole DESC, other, model_calls + tool_calls DESC, grouped`;

/* Model and tool calls together, newest first: the calls still running and
   the latest calls, read from one pass over the window. */
const callColumns = `kind, invocation_id, attachment_id, route_id, route_generation, attempt, occurred_at, lifecycle, terminal_class, connection, generation, model, tool, connection_label,
  input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, estimated_cost_usd, billing, reply_ms, first_reply_ms, failure_reason, failure_message`;
const newest = "ORDER BY occurred_at DESC, invocation_id, attempt DESC";
const callStatement = (filters: UsageFiltersV1, failedOnly: boolean): string => `${picked(callColumns, filters, failedOnly)}
SELECT * FROM (SELECT 1 AS running, ${callColumns} FROM picked WHERE lifecycle = 'in_flight' ${newest} LIMIT :running)
UNION ALL SELECT * FROM (SELECT 0, ${callColumns} FROM picked ${newest} LIMIT :limit)`;

/* The window cut at each boundary. Each boundary's start is sorted in among the
   calls, so a running count of the starts before a call names its bucket in one
   pass. A split keeps the five busiest models or harnesses of the whole window
   and sums the rest. */
const seriesColumns = "occurred_at, kind, lifecycle, billing, model, harness, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens, cost_usd, estimated_cost_usd";
const seriesFigures = `count(*) AS calls, count(*) FILTER (WHERE lifecycle = 'failed') AS failed, coalesce(sum(input_tokens), 0) AS input_tokens, coalesce(sum(cache_read_tokens), 0) AS cache_read_tokens,
  coalesce(sum(cache_write_tokens), 0) AS cache_write_tokens, coalesce(sum(output_tokens), 0) AS output_tokens, coalesce(sum(reasoning_tokens), 0) AS reasoning_tokens, coalesce(sum(cost_usd), 0) AS cost_usd, coalesce(sum(estimated_cost_usd) FILTER (WHERE billing = 'pay_per_token'), 0) AS estimated_usd`;
const seriesStatement = (filters: UsageFiltersV1, failedOnly: boolean, splitBy: "model" | "harness" | undefined): string => `${picked(seriesColumns, filters, failedOnly)},${splitBy === undefined ? "" : `
top AS (SELECT ${splitBy} AS member FROM picked WHERE ${splitBy} IS NOT NULL${reaches[splitBy]} GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 5),`}
placed AS MATERIALIZED (SELECT * FROM (
  SELECT sum(mark) OVER (ORDER BY occurred_at, mark DESC ROWS UNBOUNDED PRECEDING) - 1 AS position, * FROM (
    SELECT 0 AS mark, ${seriesColumns} FROM picked UNION ALL SELECT 1, value, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM json_each(:starts))
) WHERE mark = 0)
SELECT position, 1 AS whole, NULL AS member, ${seriesFigures} FROM placed GROUP BY position${splitBy === undefined ? "" : `
UNION ALL
SELECT position, 0, CASE WHEN ${splitBy} IN (SELECT member FROM top) THEN ${splitBy} END AS member, ${seriesFigures} FROM placed WHERE 1${reaches[splitBy]} GROUP BY 1, 3`}`;

type Figure = number | null;
type GroupRow = { readonly whole: number; readonly other: number; readonly grouped: string | null; readonly members: number; readonly model_calls: number; readonly tool_calls: number; readonly succeeded: number; readonly failed: number; readonly effect_unknown: number; readonly running: number; readonly input_tokens: Figure; readonly input_reported: number; readonly output_tokens: Figure; readonly output_reported: number; readonly total_tokens: Figure; readonly total_reported: number; readonly cache_read_tokens: Figure; readonly cache_read_reported: number; readonly cache_write_tokens: Figure; readonly cache_write_reported: number; readonly reasoning_tokens: Figure; readonly reasoning_reported: number; readonly cost_usd: Figure; readonly cost_reported: number; readonly estimated_usd: Figure; readonly estimated_calls: number; readonly api_value_usd: Figure; readonly api_value_calls: number; readonly unpriced_calls: number; readonly no_usage_calls: number; readonly cache_savings_usd: Figure; readonly cache_savings_calls: number; readonly ended_provider_refusal: number; readonly ended_rate_limited: number; readonly ended_sign_in_expired: number; readonly ended_provider_unavailable: number; readonly ended_request_refused: number; readonly ended_local_failure: number; readonly ended_partial_stream: number; readonly ended_effect_unknown: number; readonly connection_label: string | null; readonly skill_label: string | null; readonly a_connection: string | null; readonly first_reply_typical: Figure; readonly first_reply_slowest: Figure; readonly reply_typical: Figure; readonly reply_slowest: Figure; readonly tool_typical: Figure; readonly tool_slowest: Figure };
type CallRow = { readonly running: number; readonly kind: "model" | "tool"; readonly invocation_id: string; readonly attachment_id: string; readonly route_id: string | null; readonly route_generation: number | null; readonly attempt: number; readonly occurred_at: string; readonly lifecycle: UsageCallV1["lifecycle"]; readonly terminal_class: UsageModelCallV1["terminalClass"] | null; readonly connection: string | null; readonly generation: number | null; readonly model: string | null; readonly tool: string | null; readonly connection_label: string | null; readonly input_tokens: Figure; readonly output_tokens: Figure; readonly total_tokens: Figure; readonly cache_read_tokens: Figure; readonly cache_write_tokens: Figure; readonly reasoning_tokens: Figure; readonly cost_usd: Figure; readonly estimated_cost_usd: Figure; readonly billing: UsageModelCallV1["billing"] | null; readonly reply_ms: Figure; readonly first_reply_ms: Figure; readonly failure_reason: string | null; readonly failure_message: string | null };

const estimated = (value: Figure, calls: number): UsageAmountV1 => value === null ? { provenance: "unavailable" } : { value, provenance: "estimate", reportedCalls: calls };
type SeriesRow = { readonly position: number; readonly whole: number; readonly member: string | null; readonly calls: number; readonly failed: number; readonly input_tokens: number; readonly cache_read_tokens: number; readonly cache_write_tokens: number; readonly output_tokens: number; readonly reasoning_tokens: number; readonly cost_usd: number; readonly estimated_usd: number };
const reported = (value: Figure): UsageAmountV1 => value === null ? { provenance: "unavailable" } : { value, provenance: "provider_reported" };
const measured = (value: Figure): UsageAmountV1 => value === null ? { provenance: "unavailable" } : { value, provenance: "measured" };
const summed = (value: Figure, reportedCalls: number): UsageAmountV1 => value === null ? { provenance: "unavailable" } : { value, provenance: "derived_sum", reportedCalls };
const timing = (typical: Figure, slowest: Figure): UsageTimingV1 => ({ typical: measured(typical), slowest: measured(slowest) });

/** The names the snapshots give each connection, and the provider each model connection reaches. */
const namesOf = (connections: readonly ConnectionSnapshotV1[]): ReadonlyMap<string, { readonly label: string; readonly provider?: string }> => new Map([
  ...connections.flatMap((snapshot) => snapshot.toolSources.map((item) => [item.connectionId, { label: item.label }] as const)),
  ...connections.flatMap((snapshot) => snapshot.models.map((item) => [item.connectionId, { label: item.label, provider: item.provider }] as const)),
]);

/** A tool's name for people. A catalogue stored by an older build labels an OpenAPI
 *  operation the spec gave no summary with its key, so that key reads as words too. */
const toolName = (operationKey: string, label?: string): string =>
  label !== undefined && label !== operationKey ? label : routeOperationLabel(operationKey) ?? label ?? operationKey;

/** The catalogue name of each tool a connected source offers. */
const toolNamesOf = (connections: readonly ConnectionSnapshotV1[]): ReadonlyMap<string, string> => new Map(
  connections.flatMap((snapshot) => snapshot.toolSources.flatMap((item) => (item.detail?.operations ?? []).map((operation) => [operation.operationKey, toolName(operation.operationKey, operation.label)] as const))),
);

/* Every write that can change what these reads return: the ledger, and the columns they join for names. */
const usageWrites = [
  "INSERT ON invocations", "UPDATE ON invocations", "DELETE ON invocations",
  "INSERT ON attachments", "DELETE ON attachments", "UPDATE OF agent_id ON attachments",
  "INSERT ON model_connections", "DELETE ON model_connections", "UPDATE OF label, provider, subscription_profile, endpoint, account_label ON model_connections",
  "INSERT ON tool_connections", "DELETE ON tool_connections", "UPDATE OF label, package_id, package_revision ON tool_connections",
  "INSERT ON package_revisions", "DELETE ON package_revisions", "UPDATE OF manifest_json ON package_revisions",
];
/* The rows of each usage read, held until one of those writes, so a status
   with nothing new reads no ledger. A few reads at most are held at a time. */
type Held = { readonly writes: () => number; seen: number; rows: Map<string, readonly unknown[]> };
const held = new WeakMap<DatabaseSync, Held>();
const ledgerRows = <Row>(database: DatabaseSync, sql: string, parameters: Record<string, SQLInputValue> = {}): readonly Row[] => {
  let memo = held.get(database);
  if (memo === undefined) { memo = { writes: writeCounter(database, usageWrites), seen: 0, rows: new Map() }; held.set(database, memo); }
  if (memo.seen !== memo.writes() || memo.rows.size >= 16) { memo.seen = memo.writes(); memo.rows = new Map(); }
  const key = `${sql}\u0000${JSON.stringify(parameters)}`;
  const rows = memo.rows.get(key) ?? database.prepare(sql).all(parameters);
  memo.rows.set(key, rows);
  return rows as readonly Row[];
};

/* The connections paid for by plan now, read for an attempt that was admitted before attempts recorded it. */
const plansOf = (database: DatabaseSync): readonly string[] =>
  (database.prepare("SELECT connection_id, subscription_profile, endpoint, account_label FROM model_connections").all() as Array<{ connection_id: string; subscription_profile: string; endpoint: string; account_label: string | null }>)
    .filter((row) => isPlan({ subscriptionProfile: row.subscription_profile, endpoint: row.endpoint, accountLabel: row.account_label ?? undefined })).map((row) => row.connection_id);

/**
 * Answers one usage query from the invocation ledger. SQLite does the
 * counting, summing and ranking; this function only names what it returns.
 */
export const queryUsage = (database: DatabaseSync, context: UsageContext, query: UsageQueryV1): UsageReportV1 => {
  const window = usageWindow(query.from, query.to);
  if (window === undefined) throw new RangeError("A usage query reads one bounded window of at most 366 days.");
  const filters = query.filters ?? {};
  const names = namesOf(context.connections);
  const toolNames = toolNamesOf(context.connections);
  const connectionLabel = (connectionId: string | null, stored: string | null): string => (connectionId === null ? undefined : names.get(connectionId)?.label) ?? stored ?? "Removed connection";
  const parameters: Record<string, SQLInputValue> = { from: window.from, to: window.to, earliest: new Date(Date.parse(window.from) - invocationSpanMs).toISOString(), names: JSON.stringify(Object.fromEntries(names)), plans: JSON.stringify(plansOf(database)) };
  for (const dimension of usageDimensions) { const keys = filters[dimension]; if (keys !== undefined) parameters[`filter_${dimension}`] = JSON.stringify(keys); }
  const label = (row: GroupRow): string | undefined => {
    if (row.grouped === null) return undefined;
    if (query.groupBy === "harness") return callerLabelFor(database, context.agents, row.grouped);
    if (query.groupBy === "connection") return connectionLabel(row.grouped, row.connection_label);
    if (query.groupBy === "skill") return row.skill_label ?? "Removed skill";
    if (query.groupBy === "tool") return toolNames.get(row.grouped) ?? toolName(row.grouped);
    return row.grouped;
  };
  const group = (row: GroupRow): UsageGroupV1 => ({
    ...(row.grouped === null ? {} : { key: row.grouped, label: label(row) }), ...(row.other === 1 ? { folded: row.members } : {}),
    ...(row.a_connection === null ? {} : { connectionId: row.a_connection }),
    modelCalls: row.model_calls, toolCalls: row.tool_calls, succeeded: row.succeeded, failed: row.failed, effectUnknown: row.effect_unknown, running: row.running,
    inputTokens: summed(row.input_tokens, row.input_reported), outputTokens: summed(row.output_tokens, row.output_reported), totalTokens: summed(row.total_tokens, row.total_reported),
    cachedInputTokens: summed(row.cache_read_tokens, row.cache_read_reported), cacheWriteTokens: summed(row.cache_write_tokens, row.cache_write_reported), reasoningTokens: summed(row.reasoning_tokens, row.reasoning_reported), costUsd: summed(row.cost_usd, row.cost_reported),
    estimatedCostUsd: estimated(row.estimated_usd, row.estimated_calls), apiValueUsd: estimated(row.api_value_usd, row.api_value_calls), unpricedCalls: row.unpriced_calls, unpricedByReason: { no_price: row.unpriced_calls, no_usage: row.no_usage_calls }, cacheSavingsUsd: estimated(row.cache_savings_usd, row.cache_savings_calls),
    failures: { providerRefusal: row.ended_provider_refusal, rateLimited: row.ended_rate_limited, signInExpired: row.ended_sign_in_expired, providerUnavailable: row.ended_provider_unavailable, requestRefused: row.ended_request_refused, localFailure: row.ended_local_failure, partialStream: row.ended_partial_stream, effectUnknown: row.ended_effect_unknown },
    firstReplyMs: timing(row.first_reply_typical, row.first_reply_slowest), replyMs: timing(row.reply_typical, row.reply_slowest), toolMs: timing(row.tool_typical, row.tool_slowest),
  });
  const rows = ledgerRows<GroupRow>(database, groupStatement(query.groupBy, filters, query.failed === true), { ...parameters, groups: usageGroupsMaximum });
  const whole = rows.find((row) => row.whole === 1);
  const agentLabel = agentLabelResolver(database, context.agents);
  const call = (row: CallRow): UsageCallV1 => {
    const base = { invocationId: row.invocation_id, attempt: row.attempt, occurredAt: row.occurred_at, agent: { attachmentId: row.attachment_id, label: agentLabel(row.attachment_id) }, lifecycle: row.lifecycle, latencyMs: measured(row.reply_ms), ...(row.failure_reason === null ? {} : { failure: { reason: row.failure_reason, message: row.failure_message ?? "The call did not answer." } }) };
    const connection = row.connection === null ? undefined : { connectionId: row.connection, ...(row.generation === null ? {} : { generation: Number(row.generation) }), label: connectionLabel(row.connection, row.connection_label) };
    if (row.kind === "tool") return { kind: "tool", ...base, tool: { operationKey: row.tool ?? "", label: row.tool === null ? "Tool" : toolNames.get(row.tool) ?? toolName(row.tool) }, ...(connection === undefined ? {} : { connection }) };
    return {
      kind: "model", ...base,
      model: { ...(row.route_id === null ? {} : { routeId: row.route_id }), ...(row.route_generation === null ? {} : { routeGeneration: row.route_generation }), upstreamModelId: row.model ?? "" },
      connection: connection ?? { connectionId: "", label: "Removed connection" }, ...(row.terminal_class === null ? {} : { terminalClass: row.terminal_class }),
      tokens: { input: reported(row.input_tokens), output: reported(row.output_tokens), total: reported(row.total_tokens), cacheRead: reported(row.cache_read_tokens), cacheWrite: reported(row.cache_write_tokens), reasoning: reported(row.reasoning_tokens) },
      costUsd: reported(row.cost_usd), estimatedCostUsd: row.estimated_cost_usd === null ? { provenance: "unavailable" } : { value: row.estimated_cost_usd, provenance: "estimate" }, billing: row.billing ?? "pay_per_token", timeToFirstTokenMs: measured(row.first_reply_ms),
    };
  };
  const callRows = ledgerRows<CallRow>(database, callStatement(filters, query.failed === true), { ...parameters, running: runningMaximum, limit: Math.min(Math.max(query.calls ?? usageCallsDefault, 1), usageCallsMaximum) });
  const empty: GroupRow = { whole: 1, other: 0, grouped: null, members: 0, model_calls: 0, tool_calls: 0, succeeded: 0, failed: 0, effect_unknown: 0, running: 0, input_tokens: null, input_reported: 0, output_tokens: null, output_reported: 0, total_tokens: null, total_reported: 0, cache_read_tokens: null, cache_read_reported: 0, cache_write_tokens: null, cache_write_reported: 0, reasoning_tokens: null, reasoning_reported: 0, cost_usd: null, cost_reported: 0, estimated_usd: null, estimated_calls: 0, api_value_usd: null, api_value_calls: 0, unpriced_calls: 0, no_usage_calls: 0, cache_savings_usd: null, cache_savings_calls: 0, ended_provider_refusal: 0, ended_rate_limited: 0, ended_sign_in_expired: 0, ended_provider_unavailable: 0, ended_request_refused: 0, ended_local_failure: 0, ended_partial_stream: 0, ended_effect_unknown: 0, connection_label: null, skill_label: null, a_connection: null, first_reply_typical: null, first_reply_slowest: null, reply_typical: null, reply_slowest: null, tool_typical: null, tool_slowest: null };
  const series = query.series === undefined ? undefined : (() => {
    const boundaries = usageSeriesBoundaries(window, query.series);
    if (boundaries === undefined) throw new RangeError("A usage series cuts its window at ascending boundaries from its from to its to.");
    const splitBy = query.series.splitBy;
    const figures = (row: SeriesRow): UsageSeriesFiguresV1 => ({ calls: row.calls, failed: row.failed, inputTokens: row.input_tokens, cachedInputTokens: row.cache_read_tokens, cacheWriteTokens: row.cache_write_tokens, outputTokens: row.output_tokens, reasoningTokens: row.reasoning_tokens, costUsd: row.cost_usd, estimatedCostUsd: row.estimated_usd });
    const zero: UsageSeriesFiguresV1 = { calls: 0, failed: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0, estimatedCostUsd: 0 };
    const seriesRows = ledgerRows<SeriesRow>(database, seriesStatement(filters, query.failed === true, splitBy), { ...parameters, starts: JSON.stringify(boundaries.slice(0, -1)) });
    const splitLabel = (key: string | null): string => key === null ? "Other" : splitBy === "harness" ? callerLabelFor(database, context.agents, key) : key;
    const byPosition = new Map<number, SeriesRow[]>();
    for (const row of seriesRows) byPosition.set(row.position, [...byPosition.get(row.position) ?? [], row]);
    const buckets = boundaries.slice(0, -1).map((from, position): UsageBucketV1 => {
      const here = byPosition.get(position) ?? [];
      const bucket = here.find((row) => row.whole === 1);
      const splits = here.filter((row) => row.whole === 0).sort((left, right) => Number(left.member === null) - Number(right.member === null) || right.calls - left.calls).map((row): UsageSeriesSplitV1 => ({ ...(row.member === null ? {} : { key: row.member }), label: splitLabel(row.member), ...figures(row) }));
      return { from, to: boundaries[position + 1]!, ...(bucket === undefined ? zero : figures(bucket)), ...(splitBy === undefined ? {} : { splits }) };
    });
    return { ...(splitBy === undefined ? {} : { splitBy }), buckets };
  })();
  return {
    schema: "UsageReportV1", from: window.from, to: window.to, groupBy: query.groupBy, filters,
    totals: group(whole ?? empty), groups: rows.filter((row) => row.whole === 0).map(group), ...(series === undefined ? {} : { series }),
    running: callRows.filter((row) => row.running === 1).map(call), calls: callRows.filter((row) => row.running === 0).map(call),
  };
};

/** Whether any model attempt in the ledger cannot be read, so its totals may be low. */
export const usageLedgerMalformed = (database: DatabaseSync): boolean => ledgerRows<{ malformed: number }>(database, `SELECT EXISTS (
  SELECT 1 FROM invocation_attempts_unreadable AS unreadable JOIN invocations AS invocation ON invocation.invocation_id = unreadable.invocation_id WHERE invocation.model_attempt_format = 'lease_v1')
  AS malformed`)[0]?.malformed === 1;

/** When the first model or tool call in the ledger began, or nothing when there is none. */
export const usageAvailableFrom = (database: DatabaseSync): string | undefined => ledgerRows<{ first: string | null }>(database, `SELECT min(created_at) AS first FROM invocations
  WHERE connection_check = 0 AND (model_attempt_format = 'lease_v1' OR (model_attempt_format = 'legacy' AND json_valid(resource_address) AND ${isToolCall("resource_address")}))`)[0]?.first ?? undefined;
