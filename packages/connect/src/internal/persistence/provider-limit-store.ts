import type { DatabaseSync } from "node:sqlite";
import type { ProviderLimitV1, ProviderLimitWindowV1 } from "../../contracts/usage-types.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireValue, type WireValue } from "../agents/wire-value.js";
import { longestLimitWindowMinutes, planReadGapMs, planReportOf } from "../agents/provider-limits.js";
import { planProductOf } from "../credentials/oauth-profile.js";

const measures: readonly ProviderLimitWindowV1["measure"][] = ["plan", "requests", "tokens", "input_tokens", "output_tokens"];
type ReadingSource = NonNullable<ProviderLimitV1["reading"]>["source"];

/**
 * Keeps the newest reading a connection's provider sent, from an answer or from a plan use read.
 * An answer's reading of nothing leaves the last one in place; a read that answered with no limit
 * is kept, so the screen can say the provider reports none. An answer does not replace a read
 * from the last read gap, since a read says more than an answer's headers.
 */
export const recordProviderLimits = (db: DatabaseSync, connectionId: string, generation: number, readAt: string, windows: readonly ProviderLimitWindowV1[], source: ReadingSource = "answer", plan?: string): void => {
  if (windows.length === 0 && source === "answer") return;
  db.prepare(`INSERT INTO provider_limit_readings (connection_id, generation, read_at, windows_json, source, plan) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (connection_id) DO UPDATE SET generation = excluded.generation, read_at = excluded.read_at, windows_json = excluded.windows_json, source = excluded.source, plan = excluded.plan
    WHERE excluded.source = 'read' OR provider_limit_readings.source <> 'read' OR provider_limit_readings.generation <> excluded.generation OR provider_limit_readings.read_at < ?`).run(connectionId, generation, readAt, JSON.stringify(windows), source, plan === undefined || plan.length === 0 ? null : plan.slice(0, 128), new Date(Date.parse(readAt) - planReadGapMs).toISOString());
};

const parseWindow = (value: unknown): ProviderLimitWindowV1 | undefined => {
  const item = parseWireValue(value);
  if (!isWireObject(item) || !isWireText(item.measure) || !(measures as readonly string[]).includes(item.measure) || !isWireNumber(item.usedShare) || item.usedShare < 0 || item.usedShare > 1) return undefined;
  if (item.windowMinutes !== undefined && !(isWireNumber(item.windowMinutes) && Number.isSafeInteger(item.windowMinutes) && item.windowMinutes > 0 && item.windowMinutes <= longestLimitWindowMinutes)) return undefined;
  if (item.resetAt !== undefined && !(isWireText(item.resetAt) && Number.isFinite(Date.parse(item.resetAt)))) return undefined;
  const named = (value: WireValue | undefined): value is string | undefined => value === undefined || (isWireText(value) && value.length > 0 && value.length <= 128);
  if (!named(item.name) || !named(item.limitId)) return undefined;
  return { measure: item.measure as ProviderLimitWindowV1["measure"], usedShare: item.usedShare, ...(item.windowMinutes === undefined ? {} : { windowMinutes: item.windowMinutes as number }), ...(item.resetAt === undefined ? {} : { resetAt: item.resetAt as string }), ...(item.name === undefined ? {} : { name: item.name }), ...(item.limitId === undefined ? {} : { limitId: item.limitId }) };
};

/**
 * Every connected model connection with the reading its provider last gave for
 * the connection as it is now, and how its provider reports plan use. A reading
 * from before a reconnect is not shown.
 */
export const readProviderLimits = (db: DatabaseSync): readonly ProviderLimitV1[] => (db.prepare(`SELECT connection.connection_id, connection.label, connection.provider, connection.endpoint, connection.account_label, connection.subscription_profile, reading.read_at, reading.windows_json, reading.source, reading.plan
  FROM model_connections AS connection LEFT JOIN provider_limit_readings AS reading ON reading.connection_id = connection.connection_id AND reading.generation = connection.generation
  WHERE connection.lifecycle_state = 'connected' ORDER BY connection.label, connection.connection_id`).all() as Array<{ connection_id: string; label: string; provider: string; endpoint: string; account_label: string | null; subscription_profile: string | null; read_at: string | null; windows_json: string | null; source: ReadingSource | null; plan: string | null }>).map((row) => {
  const stored = row.windows_json === null ? undefined : parseWireValue(JSON.parse(row.windows_json));
  const windows = isWireArray(stored) ? stored.flatMap((item) => parseWindow(item) ?? []) : [];
  const connection = { endpoint: row.endpoint, accountLabel: row.account_label ?? undefined, subscriptionProfile: row.subscription_profile ?? "" };
  const planReport = planReportOf(connection);
  const product = planProductOf(connection);
  return { connectionId: row.connection_id, label: row.label, provider: row.provider, ...(planReport === undefined ? {} : { planReport }), ...(product === undefined ? {} : { product }), ...(row.read_at === null || (windows.length === 0 && row.source !== "read") ? {} : { reading: { readAt: row.read_at, source: row.source === "read" ? "read" : "answer", ...(row.plan === null ? {} : { plan: row.plan }), windows } }) };
});
