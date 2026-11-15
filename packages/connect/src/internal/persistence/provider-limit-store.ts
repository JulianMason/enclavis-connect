import type { DatabaseSync } from "node:sqlite";
import type { ProviderLimitV1, ProviderLimitWindowV1 } from "../../contracts/usage-types.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import { longestLimitWindowMinutes } from "../agents/provider-limits.js";

const measures: readonly ProviderLimitWindowV1["measure"][] = ["plan", "requests", "tokens", "input_tokens", "output_tokens"];

/** Keeps the newest reading a connection's provider sent; an answer that reported nothing leaves the last one in place. */
export const recordProviderLimits = (db: DatabaseSync, connectionId: string, generation: number, readAt: string, windows: readonly ProviderLimitWindowV1[]): void => {
  if (windows.length === 0) return;
  db.prepare(`INSERT INTO provider_limit_readings (connection_id, generation, read_at, windows_json) VALUES (?, ?, ?, ?)
    ON CONFLICT (connection_id) DO UPDATE SET generation = excluded.generation, read_at = excluded.read_at, windows_json = excluded.windows_json`).run(connectionId, generation, readAt, JSON.stringify(windows.slice(0, 12)));
};

const parseWindow = (value: unknown): ProviderLimitWindowV1 | undefined => {
  const item = parseWireValue(value);
  if (!isWireObject(item) || !isWireText(item.measure) || !(measures as readonly string[]).includes(item.measure) || !isWireNumber(item.usedShare) || item.usedShare < 0 || item.usedShare > 1) return undefined;
  if (item.windowMinutes !== undefined && !(isWireNumber(item.windowMinutes) && Number.isSafeInteger(item.windowMinutes) && item.windowMinutes > 0 && item.windowMinutes <= longestLimitWindowMinutes)) return undefined;
  if (item.resetAt !== undefined && !(isWireText(item.resetAt) && Number.isFinite(Date.parse(item.resetAt)))) return undefined;
  return { measure: item.measure as ProviderLimitWindowV1["measure"], usedShare: item.usedShare, ...(item.windowMinutes === undefined ? {} : { windowMinutes: item.windowMinutes as number }), ...(item.resetAt === undefined ? {} : { resetAt: item.resetAt as string }) };
};

/**
 * Every connected model connection with the reading its provider last sent for
 * the connection as it is now. A reading from before a reconnect is not shown.
 */
export const readProviderLimits = (db: DatabaseSync): readonly ProviderLimitV1[] => (db.prepare(`SELECT connection.connection_id, connection.label, connection.provider, reading.read_at, reading.windows_json
  FROM model_connections AS connection LEFT JOIN provider_limit_readings AS reading ON reading.connection_id = connection.connection_id AND reading.generation = connection.generation
  WHERE connection.lifecycle_state = 'connected' ORDER BY connection.label, connection.connection_id`).all() as Array<{ connection_id: string; label: string; provider: string; read_at: string | null; windows_json: string | null }>).map((row) => {
  const stored = row.windows_json === null ? undefined : parseWireValue(JSON.parse(row.windows_json));
  const windows = isWireArray(stored) ? stored.flatMap((item) => parseWindow(item) ?? []) : [];
  return { connectionId: row.connection_id, label: row.label, provider: row.provider, ...(row.read_at === null || windows.length === 0 ? {} : { reading: { readAt: row.read_at, windows } }) };
});
