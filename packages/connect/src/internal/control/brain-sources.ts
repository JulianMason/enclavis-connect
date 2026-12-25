/*
 * Brain learns from connected services. A source is one account the Enclavis team cloud offered, such as
 * a Gmail or a Calendar. Its items, sent by the cloud or read by Connect's own fetcher, join Brain's
 * queue once each by connectionId:itemId, as Personal (no project). Like all of Brain, they sync to the
 * cloud while Sync Brain with Enclavis is on (brain-sync.ts).
 */
import type { DatabaseSync } from "node:sqlite";
import type { MemoryChangeV1, MemorySourceProgressV1, MemorySourceV1 } from "../../contracts/memory-types.js";
import { forgottenEvidence, remainingEvidence, retiredEvidence } from "../agents/memory-quality.js";
import { turnIdOf } from "../agents/memory-turns.js";
import { redactSecrets } from "../agents/memory-redact.js";
import { memorySpentToday, observeTokens } from "../agents/memory-runner.js";
import { cloudConnectionOf } from "../credentials/cloud-lease.js";
import { keepMemoryTurn, memoryLearningSince, roughTokens, servicesAgentId, sha256 } from "../persistence/memory-store.js";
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
  const mark = database.prepare("INSERT INTO brain_source_items (item_key, connection_id, at, service, turn_id, session_hash, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const lastSession = database.prepare("SELECT session_hash FROM brain_source_items WHERE connection_id = ? AND session_hash IS NOT NULL ORDER BY rowid DESC LIMIT 1");
  const queued = database.prepare("SELECT coalesce(sum(tokens), 0) AS tokens FROM memory_turns WHERE session_hash = ?");
  const sessions = new Map<string, { hash: string; tokens: number }>();
  const accepted: string[] = [], refused: { itemKey: string; code: string }[] = [];
  for (const item of items) {
    const itemKey = `${item.connectionId}:${item.itemId}`, code = refusal(database, item, linked);
    if (code !== undefined) { refused.push({ itemKey, code }); continue; }
    accepted.push(itemKey);
    const at = new Date(item.at).toISOString();
    const said = redactSecrets(`[${item.kind} from ${item.service}] ${item.title}\n\n${item.text}\n\n${item.link}`);
    const left = at > since ? remainingEvidence(said, "", (line) => excluded(line, true) || retired(line, at)) : undefined;
    // A queue session fills to the observer's batch, then the next item starts one named after itself, so one observer call reads about observeTokens.
    let session = sessions.get(item.connectionId);
    if (session === undefined) {
      const last = (lastSession.get(item.connectionId) as { session_hash: string } | undefined)?.session_hash;
      const tokens = last === undefined ? 0 : (queued.get(last) as { tokens: number }).tokens;
      if (tokens > 0) session = { hash: last!, tokens };
    }
    if (session === undefined || session.tokens >= observeTokens) session = { hash: sha256(`${servicesAgentId}:${itemKey}`), tokens: 0 };
    sessions.set(item.connectionId, session);
    const now = new Date().toISOString();
    // The turn Brain will keep for this item, so brain.changes can name the item it came from. An item with no turn has nothing left to observe.
    if (Number(mark.run(itemKey, item.connectionId, now, item.service, left === undefined ? null : turnIdOf(session.hash, at, left.user, ""), session.hash, left === undefined ? now : null).changes) === 0) continue;
    if (left === undefined) continue;
    keepMemoryTurn(database, { sessionHash: session.hash, agentId: servicesAgentId, project: null, at, humanDigest: sha256(`${itemKey}:${left.user}`), userText: left.user, assistantText: "" });
    session.tokens += roughTokens(left.user);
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

type ProgressRow = SourceRow & { found: number; found_done: number; last_read_at: string | null; last_error: MemorySourceProgressV1["lastError"]; retry_at: string | null };

/** How far Brain got with each offered source, from counts and the newest note only. */
export const readSourceProgress = (database: DatabaseSync): MemorySourceProgressV1[] => offeredRows(database).flatMap((row) => {
  const id = cloudConnectionOf(row.accountLabel)!;
  // SAFETY: the named columns of brain_sources.
  const source = database.prepare("SELECT connection_id, service, enabled, back_days, filters_json, cursor_json, found, found_done, last_read_at, last_error, retry_at FROM brain_sources WHERE connection_id = ?").get(id) as ProgressRow | undefined;
  if (source === undefined) return [];
  // SAFETY: one aggregate row.
  const counts = database.prepare(`SELECT count(*) AS read, count(observed_at) AS observed,
    count(CASE WHEN observed_at IS NULL AND turn_id IS NOT NULL AND session_hash IN (SELECT session_hash FROM memory_turns WHERE agent_id = ?) THEN 1 END) AS waiting
    FROM brain_source_items WHERE connection_id = ?`).get(servicesAgentId, id) as { read: number; observed: number; waiting: number };
  const cited = "FROM memory_items i, json_each(i.sources_json) s, json_each(s.value, '$.turns') t JOIN brain_source_items b ON b.turn_id = json_extract(t.value, '$.turnId') WHERE i.state = 'active' AND b.connection_id = ?";
  // SAFETY: one aggregate row, and the newest note's text and time.
  const notes = (database.prepare(`SELECT count(DISTINCT i.id) AS notes ${cited}`).get(id) as { notes: number }).notes;
  const newest = database.prepare(`SELECT i.text, i.learned_at ${cited} ORDER BY i.learned_at DESC, i.id DESC LIMIT 1`).get(id) as { text: string; learned_at: string } | undefined;
  const cursor = JSON.parse(source.cursor_json) as { history?: string; calendars?: Record<string, string> };
  const calendars = (JSON.parse(source.filters_json) as { calendars?: string[] }).calendars ?? ["primary"];
  const firstReadDone = (source.service === "google-calendar" || cursor.history !== undefined) && (source.service === "google-mail" || calendars.every((calendar) => cursor.calendars?.[calendar] !== undefined));
  const enabled = source.enabled === 1, error = source.last_error;
  const state = !enabled || error === "no_model" || error === "spend_paused" || error === "brain_off" ? "paused" : error === "needs_sign_in" || error === "provider_error" ? "failed" : !firstReadDone ? "reading" : counts.waiting > 0 ? "learning" : "following";
  return [{ connectionId: id, service: source.service, label: row.label, enabled, back: source.back_days as MemorySourceV1["back"], state, found: source.found, ...counts, notes,
    lastReadAt: source.last_read_at, lastError: error, retryAt: source.retry_at, foundDone: source.found_done === 1, firstReadDone, newestNote: newest === undefined ? null : { text: redactSecrets(newest.text), learnedAt: newest.learned_at } }];
});

/** On, off, how far back, or which labels and calendars. A new back or filter reads the source again from the start. */
export const changeSource = (database: DatabaseSync, change: Extract<MemoryChangeV1, { readonly op: "source" }>): CommandResponse => {
  const source = sourceRow(database, change.connectionId);
  if (source === undefined || !offeredRows(database).some((row) => cloudConnectionOf(row.accountLabel) === change.connectionId)) return answer(404, { error: "not_found" });
  const filters = change.filters === undefined ? source.filters_json : JSON.stringify(change.filters);
  const back = change.back ?? source.back_days;
  const restart = back !== source.back_days || filters !== source.filters_json;
  database.prepare("UPDATE brain_sources SET enabled = ?, back_days = ?, filters_json = ?, cursor_json = CASE WHEN ? THEN '{}' ELSE cursor_json END, found = CASE WHEN ? THEN 0 ELSE found END, found_done = CASE WHEN ? THEN 0 ELSE found_done END WHERE connection_id = ?")
    .run(change.enabled === undefined ? source.enabled : Number(change.enabled), back, filters, Number(restart), Number(restart), Number(restart), change.connectionId);
  projectionChanged(database);
  return answer(200, { schema: "MemoryChangedV1" });
};
