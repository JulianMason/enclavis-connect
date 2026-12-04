import type { DatabaseSync } from "node:sqlite";
import type { ProviderLimitV1, ProviderLimitWindowV1 } from "../../contracts/usage-types.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import { longestLimitWindowMinutes, planReportOf } from "../agents/provider-limits.js";
import { planOf } from "../credentials/oauth-profile.js";

const measures: readonly ProviderLimitWindowV1["measure"][] = ["plan", "requests", "tokens", "input_tokens", "output_tokens"];
type ReadingSource = NonNullable<ProviderLimitV1["reading"]>["source"];

/**
 * Keeps the newest reading a connection's provider sent, from an answer or from a plan use read.
 * A reading of nothing leaves the last one in place.
 */
export const recordProviderLimits = (db: DatabaseSync, connectionId: string, generation: number, readAt: string, windows: readonly ProviderLimitWindowV1[], source: ReadingSource = "answer", plan?: string): void => {
  if (windows.length === 0) return;
  db.prepare(`INSERT INTO provider_limit_readings (connection_id, generation, read_at, windows_json, source, plan) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (connection_id) DO UPDATE SET generation = excluded.generation, read_at = excluded.read_at, windows_json = excluded.windows_json, source = excluded.source, plan = excluded.plan`).run(connectionId, generation, readAt, JSON.stringify(windows.slice(0, 12)), source, plan === undefined || plan.length === 0 ? null : plan.slice(0, 128));
};

const parseWindow = (value: unknown): ProviderLimitWindowV1 | undefined => {
  const item = parseWireValue(value);
  if (!isWireObject(item) || !isWireText(item.measure) || !(measures as readonly string[]).includes(item.measure) || !isWireNumber(item.usedShare) || item.usedShare < 0 || item.usedShare > 1) return undefined;
  if (item.windowMinutes !== undefined && !(isWireNumber(item.windowMinutes) && Number.isSafeInteger(item.windowMinutes) && item.windowMinutes > 0 && item.windowMinutes <= longestLimitWindowMinutes)) return undefined;
  if (item.resetAt !== undefined && !(isWireText(item.resetAt) && Number.isFinite(Date.parse(item.resetAt)))) return undefined;
  if (item.name !== undefined && !(isWireText(item.name) && item.name.length > 0 && item.name.length <= 128)) return undefined;
  return { measure: item.measure as ProviderLimitWindowV1["measure"], usedShare: item.usedShare, ...(item.windowMinutes === undefined ? {} : { windowMinutes: item.windowMinutes as number }), ...(item.resetAt === undefined ? {} : { resetAt: item.resetAt as string }), ...(item.name === undefined ? {} : { name: item.name as string }) };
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
  const product = planOf(connection)?.product;
  return { connectionId: row.connection_id, label: row.label, provider: row.provider, ...(planReport === undefined ? {} : { planReport }), ...(product === undefined ? {} : { product }), ...(row.read_at === null || windows.length === 0 ? {} : { reading: { readAt: row.read_at, source: row.source === "read" ? "read" : "answer", ...(row.plan === null ? {} : { plan: row.plan }), windows } }) };
});
