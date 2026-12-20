/*
 * Connect reads a connected Gmail and Google Calendar for Brain, with the token the Enclavis team cloud
 * leases for each call. The first read goes back the source's days; after that one cursor per source
 * follows what changed: Gmail's history id, and Calendar's sync token per calendar. Reading is plain
 * code; the only model call is Brain's own learning step, so Connect reads only while Brain can learn.
 */
import type { DatabaseSync } from "node:sqlite";
import { apiOf, call } from "../../catalogue/webhook-registration.js";
import type { BackgroundClock } from "../background-clock.js";
import { memoryCandidates } from "../agents/memory-models.js";
import { memorySpentToday } from "../agents/memory-runner.js";
import { readCallCredential } from "../credentials/connection-secret.js";
import { cloudConnectionOf, cloudHosts } from "../credentials/cloud-lease.js";
import { noteKeyUse } from "../credentials/key-uses.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { memoryLearningSince, servicesAgentId } from "../persistence/memory-store.js";
import type { ToolConnectionRow } from "../persistence/tool-connection-store.js";
import { trustAmount } from "../trust/trust-settings.js";
import { keepServiceItems, type ServiceItemV1 } from "./brain-sources.js";
import { offeredRows } from "./cloud-connections.js";

type Cursor = { history?: string; calendars?: Record<string, string> };
type Source = { connection_id: string; service: string; back_days: number; filters_json: string; cursor_json: string };
type Read = { items: ServiceItemV1[]; cursor: Cursor };
type Get = (provider: "gmail" | "google", path: string) => Promise<{ status: number; json: any }>;

const PAGES = 20;
const ok = (status: number): boolean => status >= 200 && status < 300;

/** A mail's own words: plain text first, quoted replies and the signature cut. */
const plainMail = (payload: any): string => {
  const parts: any[] = [];
  const walk = (part: any): void => { if (part === null || typeof part !== "object") return; parts.push(part); for (const child of Array.isArray(part.parts) ? part.parts : []) walk(child); };
  walk(payload);
  const body = (type: string): string | undefined => { const data = parts.find((part) => part.mimeType === type && typeof part.body?.data === "string")?.body.data; return data === undefined ? undefined : Buffer.from(data, "base64url").toString("utf8"); };
  const html = body("text/html");
  const raw = body("text/plain") ?? (html === undefined ? "" : html.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
  const kept: string[] = [];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (line === "-- " || /^On .{1,300} wrote:\s*$/.test(line) || /^-{2,}\s*Original Message\s*-{2,}$/i.test(line.trim())) break;
    if (!line.startsWith(">")) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
};

const header = (message: any, name: string): string => String((Array.isArray(message.payload?.headers) ? message.payload.headers : []).find((each: any) => String(each?.name).toLowerCase() === name)?.value ?? "");

const mail = async (get: Get, source: Source, since: number, labels: readonly string[] | undefined): Promise<Read> => {
  const cursor = JSON.parse(source.cursor_json) as Cursor;
  const ids: string[] = [];
  let history = cursor.history;
  if (history !== undefined) {
    let page: string | undefined;
    for (let pages = 0; pages < PAGES; pages += 1) {
      const answer = await get("gmail", `/gmail/v1/users/me/history?startHistoryId=${history}&historyTypes=messageAdded${page === undefined ? "" : `&pageToken=${encodeURIComponent(page)}`}`);
      // Gmail no longer holds that history: read the source's days again; items already kept are skipped.
      if (answer.status === 404) { history = undefined; ids.length = 0; break; }
      if (!ok(answer.status)) throw new Error(`Gmail answered ${answer.status} for its history.`);
      for (const entry of Array.isArray(answer.json?.history) ? answer.json.history : []) for (const added of Array.isArray(entry?.messagesAdded) ? entry.messagesAdded : []) if (typeof added?.message?.id === "string") ids.push(added.message.id);
      if (/^\d{1,20}$/.test(String(answer.json?.historyId))) cursor.history = String(answer.json.historyId);
      page = typeof answer.json?.nextPageToken === "string" ? answer.json.nextPageToken : undefined;
      if (page === undefined) break;
    }
  }
  if (history === undefined) {
    // The history id is taken first, so mail that comes during the first read is read again after it, once.
    const profile = await get("gmail", "/gmail/v1/users/me/profile");
    if (!ok(profile.status) || !/^\d{1,20}$/.test(String(profile.json?.historyId))) throw new Error(`Gmail answered ${profile.status} for the profile.`);
    cursor.history = String(profile.json.historyId);
    let page: string | undefined;
    // ponytail: twenty pages of a hundred mails for the first read; ask Gmail for more pages if a source needs it.
    for (let pages = 0; pages < PAGES && since < Date.now(); pages += 1) {
      const answer = await get("gmail", `/gmail/v1/users/me/messages?maxResults=100&q=${encodeURIComponent(`after:${Math.floor(since / 1000)}`)}${page === undefined ? "" : `&pageToken=${encodeURIComponent(page)}`}`);
      if (!ok(answer.status)) throw new Error(`Gmail answered ${answer.status} for the mail list.`);
      for (const each of Array.isArray(answer.json?.messages) ? answer.json.messages : []) if (typeof each?.id === "string") ids.push(each.id);
      page = typeof answer.json?.nextPageToken === "string" ? answer.json.nextPageToken : undefined;
      if (page === undefined) break;
    }
  }
  const items: ServiceItemV1[] = [];
  for (const id of [...new Set(ids)].filter((each) => /^[A-Za-z0-9_-]{1,128}$/.test(each))) {
    const answer = await get("gmail", `/gmail/v1/users/me/messages/${id}?format=full`);
    if (answer.status === 404) continue;
    if (!ok(answer.status)) throw new Error(`Gmail answered ${answer.status} for a mail.`);
    const message = answer.json, at = Number(message?.internalDate);
    // ponytail: labels are checked on each mail read, so a filtered source still reads mail outside them.
    if (!Number.isFinite(at) || at < since || labels !== undefined && !labels.some((label) => (message.labelIds ?? []).includes(label))) continue;
    const from = header(message, "from");
    items.push({ connectionId: source.connection_id, service: source.service, itemId: id, at: new Date(at).toISOString(), kind: "email", title: header(message, "subject").slice(0, 300), text: `${from === "" ? "" : `From: ${from}\n\n`}${plainMail(message.payload)}`.slice(0, 8000), link: `https://mail.google.com/mail/u/0/#all/${id}` });
  }
  return { items, cursor };
};

const events = async (get: Get, source: Source, since: number, calendars: readonly string[]): Promise<Read> => {
  const cursor = JSON.parse(source.cursor_json) as Cursor;
  const tokens = { ...cursor.calendars };
  const items: ServiceItemV1[] = [];
  for (const calendar of calendars) {
    let token: string | undefined = tokens[calendar], page: string | undefined, next: string | undefined;
    const found: any[] = [];
    for (let pages = 0; pages < PAGES; pages += 1) {
      // A sync token takes no other filter, so the first read lists all and keeps what changed in the source's days.
      const answer = await get("google", `/calendar/v3/calendars/${encodeURIComponent(calendar)}/events?maxResults=250${token === undefined ? "" : `&syncToken=${encodeURIComponent(token)}`}${page === undefined ? "" : `&pageToken=${encodeURIComponent(page)}`}`);
      if (answer.status === 410 && token !== undefined) { token = undefined; page = undefined; found.length = 0; continue; }
      if (!ok(answer.status)) throw new Error(`Calendar answered ${answer.status} for its events.`);
      found.push(...(Array.isArray(answer.json?.items) ? answer.json.items : []));
      page = typeof answer.json?.nextPageToken === "string" ? answer.json.nextPageToken : undefined;
      if (page === undefined) { next = typeof answer.json?.nextSyncToken === "string" ? answer.json.nextSyncToken : undefined; break; }
    }
    if (next !== undefined) tokens[calendar] = next;
    for (const event of found) {
      const updated = Date.parse(String(event?.updated));
      if (typeof event?.id !== "string" || event.status === "cancelled" || !(updated >= since)) continue;
      const when = (value: any): string => String(value?.dateTime ?? value?.date ?? "");
      const said = [`When: ${when(event.start)} to ${when(event.end)}`, event.location ? `Where: ${event.location}` : "", typeof event.description === "string" ? event.description : ""].filter((line) => line !== "").join("\n\n");
      const link = typeof event.htmlLink === "string" && event.htmlLink.startsWith("https://") ? event.htmlLink : "https://calendar.google.com/calendar/";
      // A changed event is a new item, so Brain reads what changed.
      items.push({ connectionId: source.connection_id, service: source.service, itemId: `${event.id}@${new Date(updated).toISOString()}`.slice(0, 256), at: new Date(updated).toISOString(), kind: "event", title: String(event.summary ?? "").slice(0, 300), text: said.slice(0, 8000), link });
    }
  }
  return { items, cursor: { ...cursor, calendars: tokens } };
};

/** Whether Brain may learn now: a model it can use, spend left today, and its connected services not private. */
const learning = (database: DatabaseSync): boolean => {
  // SAFETY: the one row of memory_state.
  const chosen = (database.prepare("SELECT chosen_observer FROM memory_state WHERE singleton = 1").get() as { chosen_observer: string | null }).chosen_observer;
  const limit = trustAmount(database, "memory_spend");
  return (chosen !== null || memoryCandidates(database).length > 0) && (limit === undefined || memorySpentToday(database, new Date()) < limit) && memoryLearningSince(database, servicesAgentId) !== undefined;
};

/** One source, read and queued. A refused item keeps the cursor, so the next run reads it again. */
const fetchSource = async (database: DatabaseSync, credentials: CredentialStore, row: ToolConnectionRow, source: Source): Promise<void> => {
  const get: Get = async (provider, path) => {
    const url = `${apiOf(provider).base}${path}`;
    const { secret, refused } = await readCallCredential(credentials, row, url);
    if (secret === undefined) throw new Error(refused ?? "Enclavis gave no token for this source.");
    const answer = await call(provider, secret, "GET", path);
    noteKeyUse(database, "brain-source-fetch", row, `brain.source GET ${path.split("?")[0]}`, String(answer.status), "Brain");
    return answer;
  };
  const since = Date.now() - source.back_days * 86_400_000;
  const filters = JSON.parse(source.filters_json) as { labels?: string[]; calendars?: string[] };
  let read: Read = { items: [], cursor: JSON.parse(source.cursor_json) as Cursor };
  if (source.service === "google-mail" || source.service === "google") read = await mail(get, source, since, filters.labels);
  if (source.service === "google-calendar" || source.service === "google") {
    const calendar = await events(get, { ...source, cursor_json: JSON.stringify(read.cursor) }, since, filters.calendars ?? ["primary"]);
    read = { items: [...read.items, ...calendar.items], cursor: calendar.cursor };
  }
  const kept = keepServiceItems(database, read.items);
  // A source turned off, or changed, while it was read keeps its row as it is now.
  if (kept.refused.length === 0) database.prepare("UPDATE brain_sources SET cursor_json = ? WHERE connection_id = ? AND enabled = 1 AND cursor_json = ? AND back_days = ? AND filters_json = ?").run(JSON.stringify(read.cursor), source.connection_id, source.cursor_json, source.back_days, source.filters_json);
};

/** Every minute, each Gmail and Calendar source that is on is read while Brain can learn. */
export const startSourceFetch = (clock: BackgroundClock, database: DatabaseSync, credentials: CredentialStore): void => {
  clock.every({ name: "brain_source_fetch_failed", everyMs: 60_000, now: true, run: async () => {
    if (!learning(database)) return;
    for (const row of offeredRows(database)) {
      // SAFETY: the named columns of brain_sources.
      const source = database.prepare("SELECT connection_id, service, back_days, filters_json, cursor_json FROM brain_sources WHERE connection_id = ? AND enabled = 1 AND service IN ('google-mail', 'google-calendar', 'google')").get(cloudConnectionOf(row.accountLabel)!) as Source | undefined;
      // After a restart Connect waits for the cloud to offer the source again before it reads.
      if (source === undefined || cloudHosts(source.connection_id).length === 0) continue;
      try { await fetchSource(database, credentials, row, source); } catch (error) { console.error(JSON.stringify({ event: "brain_source_fetch_failed", message: error instanceof Error ? error.message : String(error) })); }
    }
  } });
};
