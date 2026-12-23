/*
 * Brain learns from connected services. A source is one account the Enclavis team cloud offered, such as
 * a Gmail or a Calendar. Its items, sent by the cloud or read by Connect's own fetcher, join Brain's
 * queue once each by connectionId:itemId, as Personal (no project). Like all of Brain, they sync to the
 * cloud while Sync Brain with Enclavis is on (brain-sync.ts).
 */
import type { DatabaseSync } from "node:sqlite";
import type { MemoryChangeV1, MemorySourceV1 } from "../../contracts/memory-types.js";
import { forgottenEvidence, remainingEvidence, retiredEvidence } from "../agents/memory-quality.js";
import { turnIdOf } from "../agents/memory-turns.js";
import { redactSecrets } from "../agents/memory-redact.js";
import { memorySpentToday } from "../agents/memory-runner.js";
import { cloudConnectionOf } from "../credentials/cloud-lease.js";
import { keepMemoryTurn, memoryLearningSince, servicesAgentId, sha256 } from "../persistence/memory-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { trustAmount } from "../trust/trust-settings.js";
import { answer, connectionId, invalid, offeredRows, only, text, type Input } from "./cloud-connections.js";
import type { CommandResponse } from "./connection-commands.js";

export type ServiceItemV1 = { readonly connectionId: string; readonly service: string; readonly itemId: string; readonly at: string; readonly kind: "email" | "event" | "file" | "message"; readonly title: string; readonly text: string; readonly link: string };
type SourceRow = { connection_id: string; service: string; enabled: number; back_days: number; filters_json: string; cursor_json: string };

const kinds = ["email", "event", "file", "message"];
const https = (value: unknown): boolean => { try { return typeof value === "string" && value.length <= 2048 && new URL(value).protocol === "https:"; } catch { return false; } };
const instant = (value: unknown): string | undefined => typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;
const itemShape = (item: Input): boolean => only(item, ["connectionId", "service", "itemId", "at", "kind", "title", "text", "link"]) && connectionId(item.connectionId) && text(item.service, 80)
  && text(item.itemId, 256) && instant(item.at) !== undefined && kinds.includes(String(item.kind)) && typeof item.title === "string" && typeof item.text === "string" && https(item.link);

/** A source is on unless its row says off. */
export const sourceRow = (database: DatabaseSync, id: string): SourceRow | undefined =>
  // SAFETY: the named columns of brain_sources.
  database.prepare("SELECT connection_id, service, enabled, back_days, filters_json, cursor_json FROM brain_sources WHERE connection_id = ?").get(id) as SourceRow | undefined;

/** Whether Brain takes a service item now, else the code that says why not. */
const refusal = (database: DatabaseSync, item: ServiceItemV1, linked: ReadonlySet<string>): string | undefined => {
  if (!linked.has(item.connectionId)) return "not_linked";
  if (sourceRow(database, item.connectionId)?.enabled === 0 || memoryLearningSince(database, servicesAgentId) === undefined) return "source_off";
  if (item.title.length > 300 || item.text.length > 8000) return "too_large";
  const limit = trustAmount(database, "memory_spend");
  return limit !== undefined && memorySpentToday(database, new Date()) >= limit ? "spend_paused" : undefined;
};

/** Queues each item once. A repeat is accepted and changes nothing. */
export const keepServiceItems = (database: DatabaseSync, items: readonly ServiceItemV1[]): { accepted: string[]; refused: { itemKey: string; code: string }[] } => {
  const linked = new Set(offeredRows(database).map((row) => cloudConnectionOf(row.accountLabel)!));
  const since = memoryLearningSince(database, servicesAgentId) ?? "";
  const excluded = forgottenEvidence(database, null, true), retired = retiredEvidence(database, null, true);
  const mark = database.prepare("INSERT INTO brain_source_items (item_key, connection_id, at, service, turn_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const kept = database.prepare("SELECT count(*) AS count FROM brain_source_items WHERE connection_id = ?");
  const accepted: string[] = [], refused: { itemKey: string; code: string }[] = [];
  for (const item of items) {
    const itemKey = `${item.connectionId}:${item.itemId}`, code = refusal(database, item, linked);
    if (code !== undefined) { refused.push({ itemKey, code }); continue; }
    accepted.push(itemKey);
    const before = (kept.get(item.connectionId) as { count: number }).count;
    const at = new Date(item.at).toISOString();
    const said = redactSecrets(`[${item.kind} from ${item.service}] ${item.title}\n\n${item.text}\n\n${item.link}`);
    const left = at > since ? remainingEvidence(said, "", (line) => excluded(line, true) || retired(line, at)) : undefined;
    // ponytail: ten items to a queue session, so one observer call reads at most ten; group by thread if notes need it.
    const sessionHash = sha256(`${servicesAgentId}:${item.connectionId}:${Math.floor(before / 10)}`);
    // The turn Brain will keep for this item, so brain.changes can name the item it came from.
    if (Number(mark.run(itemKey, item.connectionId, new Date().toISOString(), item.service, left === undefined ? null : turnIdOf(sessionHash, at, left.user, "")).changes) === 0) continue;
    if (left !== undefined) keepMemoryTurn(database, { sessionHash, agentId: servicesAgentId, project: null, at, humanDigest: sha256(`${itemKey}:${left.user}`), userText: left.user, assistantText: "" });
  }
  return { accepted, refused };
};

/** brain.observe with source service: the cloud's items from a connected service. */
export const observeService = (database: DatabaseSync, input: Input): CommandResponse => {
  const { items } = input;
  const shaped = Array.isArray(items) && items.length >= 1 && items.length <= 50 && items.every((item) => typeof item === "object" && item !== null && !Array.isArray(item) && itemShape(item as Input));
  if (!only(input, ["source", "items"]) || !shaped) return invalid("Send source service and 1 to 50 items, each with connectionId, service, itemId, at, kind email, event, file or message, title, text and an https link.");
  return answer(200, { schema: "BrainObservedV1", ...keepServiceItems(database, items as ServiceItemV1[]) });
};

/** Every offered source with its settings and how many items it gave. */
export const readSources = (database: DatabaseSync): MemorySourceV1[] => offeredRows(database).flatMap((row) => {
  const id = cloudConnectionOf(row.accountLabel)!, source = sourceRow(database, id);
  if (source === undefined) return [];
  const items = (database.prepare("SELECT count(*) AS count FROM brain_source_items WHERE connection_id = ?").get(id) as { count: number }).count;
  return [{ connectionId: id, service: source.service, label: row.label, enabled: source.enabled === 1, back: source.back_days as MemorySourceV1["back"], filters: JSON.parse(source.filters_json) as MemorySourceV1["filters"], items, spend: null }];
});

/** On, off, how far back, or which labels and calendars. A new back or filter reads the source again from the start. */
export const changeSource = (database: DatabaseSync, change: Extract<MemoryChangeV1, { readonly op: "source" }>): CommandResponse => {
  const source = sourceRow(database, change.connectionId);
  if (source === undefined || !offeredRows(database).some((row) => cloudConnectionOf(row.accountLabel) === change.connectionId)) return answer(404, { error: "not_found" });
  const filters = change.filters === undefined ? source.filters_json : JSON.stringify(change.filters);
  const back = change.back ?? source.back_days;
  const restart = back !== source.back_days || filters !== source.filters_json;
  database.prepare("UPDATE brain_sources SET enabled = ?, back_days = ?, filters_json = ?, cursor_json = CASE WHEN ? THEN '{}' ELSE cursor_json END WHERE connection_id = ?")
    .run(change.enabled === undefined ? source.enabled : Number(change.enabled), back, filters, Number(restart), change.connectionId);
  projectionChanged(database);
  return answer(200, { schema: "MemoryChangedV1" });
};
