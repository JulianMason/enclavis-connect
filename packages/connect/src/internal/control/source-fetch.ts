/*
 * Connect reads a connected Gmail and Google Calendar for Brain, with the token the Enclavis team cloud
 * leases for each call. The first read goes back the source's days; after that one cursor per source
 * follows what changed: Gmail's history id, and Calendar's sync token per calendar. A run reads page by
 * page: it lists a page, keeps its items, then saves the cursor, until RUN_MS is spent; the next run goes
 * on from there. found counts the listed ids that are or will be items, for memory.sources. Reading is
 * plain code; the only model call is Brain's own learning step, so Connect reads only while Brain can learn.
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

/** history: the Gmail id followed. next: the id to follow once the pages now read end. page: Gmail's page token.
 *  after: the first read's start, in seconds. calendars and calendarPages: each calendar's sync and page token.
 *  counted: the Gmail page's ids are in found. listed: the first read listed its last Gmail page.
 *  dropped: ids of the Gmail page that will never be items, already taken out of found. */
type Cursor = { history?: string; next?: string; page?: string; after?: number; calendars?: Record<string, string>; calendarPages?: Record<string, string>; counted?: boolean; listed?: boolean; dropped?: string[] };
type Source = { connection_id: string; service: string; back_days: number; filters_json: string; cursor_json: string; found_done: number; failed_at: string | null };
type Get = (provider: "gmail" | "google", path: string) => Promise<{ status: number; json: any }>;
/** One source's read: its cursor and time, and how it keeps items and saves the cursor with what found gained. */
type Run = { readonly source: Source; readonly cursor: Cursor; readonly until: number; fresh(): boolean; kept(itemId: string): boolean; keep(items: readonly ServiceItemV1[]): boolean; save(found: number): boolean };

/** The reading time of one run, shared by the sources. The clock never starts a run while the last one goes on. */
const RUN_MS = 45_000;
class ProviderError extends Error { constructor(readonly retryAfter?: string) { super("provider_error"); } }
class NeedsSignIn extends Error { constructor() { super("needs_sign_in"); } }
const ok = (status: number): boolean => status >= 200 && status < 300;
const pageOf = (json: any): string | undefined => typeof json?.nextPageToken === "string" ? json.nextPageToken : undefined;
const paged = (page: string | undefined): string => page === undefined ? "" : `&pageToken=${encodeURIComponent(page)}`;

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


/** Gmail, a page at a time. A page's items are kept before its cursor moves on, so an error keeps what was read and the page is read again. */
const mail = async (get: Get, since: number, labels: readonly string[] | undefined, run: Run): Promise<void> => {
  const { cursor, source } = run;
  while (Date.now() < run.until) {
    const following = cursor.history !== undefined;
    const ids: string[] = [];
    let answer: { status: number; json: any }, floor = since;
    if (following) {
      answer = await get("gmail", `/gmail/v1/users/me/history?startHistoryId=${cursor.history}&historyTypes=messageAdded${paged(cursor.page)}`);
      // Gmail no longer holds that history: read the source's days again; items already kept are skipped.
      if (answer.status === 404) { for (const key of ["history", "next", "page", "counted", "dropped"] as const) delete cursor[key]; continue; }
      if (!ok(answer.status)) throw new Error(`Gmail answered ${answer.status} for its history.`);
      for (const entry of Array.isArray(answer.json?.history) ? answer.json.history : []) for (const added of Array.isArray(entry?.messagesAdded) ? entry.messagesAdded : []) if (typeof added?.message?.id === "string") ids.push(added.message.id);
    } else {
      // The history id is taken first, so mail that comes during the first read is read again after it, once.
      if (cursor.next === undefined) {
        const profile = await get("gmail", "/gmail/v1/users/me/profile");
        if (!ok(profile.status) || !/^\d{1,20}$/.test(String(profile.json?.historyId))) throw new Error(`Gmail answered ${profile.status} for the profile.`);
        cursor.next = String(profile.json.historyId);
        cursor.after = Math.floor(since / 1000);
        delete cursor.page;
      }
      // A first read that goes on over runs keeps the start it began with, as Gmail's page token needs the same query.
      floor = Math.min(since, (cursor.after ?? 0) * 1000);
      answer = await get("gmail", `/gmail/v1/users/me/messages?maxResults=100&q=${encodeURIComponent(`after:${cursor.after}`)}${paged(cursor.page)}`);
      if (!ok(answer.status)) throw new Error(`Gmail answered ${answer.status} for the mail list.`);
      for (const each of Array.isArray(answer.json?.messages) ? answer.json.messages : []) if (typeof each?.id === "string") ids.push(each.id);
    }
    const page = pageOf(answer.json), listed = [...new Set(ids)].filter((each) => /^[A-Za-z0-9_-]{1,128}$/.test(each));
    if (!cursor.counted) {
      cursor.counted = true;
      if (!following && page === undefined) cursor.listed = true;
      if (!run.save(listed.filter((id) => run.fresh() || !run.kept(id)).length)) return;
    }
    const items: ServiceItemV1[] = [], dropped: string[] = [];
    let complete = true, failure: unknown;
    try {
      for (const id of listed) {
        if (run.kept(id) || cursor.dropped?.includes(id)) continue;
        // A listed page reads at least one mail, so a run always gets on.
        if (items.length + dropped.length > 0 && Date.now() >= run.until) { complete = false; break; }
        const answer = await get("gmail", `/gmail/v1/users/me/messages/${id}?format=full`);
        if (answer.status === 404) { dropped.push(id); continue; }
        if (!ok(answer.status)) throw new Error(`Gmail answered ${answer.status} for a mail.`);
        const message = answer.json, at = Number(message?.internalDate);
        // ponytail: labels are checked on each mail read, so a filtered source still reads mail outside them.
        if (!Number.isFinite(at) || at < floor || labels !== undefined && !labels.some((label) => (message.labelIds ?? []).includes(label))) { dropped.push(id); continue; }
        const from = header(message, "from");
        items.push({ connectionId: source.connection_id, service: source.service, itemId: id, at: new Date(at).toISOString(), kind: "email", title: header(message, "subject").slice(0, 300), text: `${from === "" ? "" : `From: ${from}\n\n`}${plainMail(message.payload)}`.slice(0, 8000), link: `https://mail.google.com/mail/u/0/#all/${id}` });
      }
    } catch (error) { complete = false; failure = error; }
    const kept = run.keep(items);
    if (complete && kept) {
      delete cursor.counted; delete cursor.dropped;
      if (following && /^\d{1,20}$/.test(String(answer.json?.historyId))) cursor.next = String(answer.json.historyId);
      cursor.page = page;
      if (page === undefined) { cursor.history = cursor.next ?? cursor.history; delete cursor.next; delete cursor.after; delete cursor.listed; }
    } else if (dropped.length > 0) cursor.dropped = [...cursor.dropped ?? [], ...dropped];
    if (!run.save(-dropped.length)) return;
    if (failure !== undefined) throw failure;
    if (!complete || !kept || following && page === undefined) return;
  }
};

/** Calendar, a page at a time: a page's events are kept, then its cursor saved. */
const events = async (get: Get, since: number, calendars: readonly string[], run: Run): Promise<void> => {
  const { cursor, source } = run;
  const tokens = cursor.calendars ??= {}, pages = cursor.calendarPages ??= {};
  for (const calendar of calendars) {
    while (Date.now() < run.until) {
      // A sync token takes no other filter, so the first read lists all and keeps what changed in the source's days.
      const token = tokens[calendar];
      const answer = await get("google", `/calendar/v3/calendars/${encodeURIComponent(calendar)}/events?maxResults=250${token === undefined ? "" : `&syncToken=${encodeURIComponent(token)}`}${paged(pages[calendar])}`);
      if (answer.status === 410 && token !== undefined) { delete tokens[calendar]; delete pages[calendar]; continue; }
      if (!ok(answer.status)) throw new Error(`Calendar answered ${answer.status} for its events.`);
      const items: ServiceItemV1[] = [];
      for (const event of Array.isArray(answer.json?.items) ? answer.json.items : []) {
        const updated = Date.parse(String(event?.updated));
        if (typeof event?.id !== "string" || event.status === "cancelled" || !(updated >= since)) continue;
        const when = (value: any): string => String(value?.dateTime ?? value?.date ?? "");
        const said = [`When: ${when(event.start)} to ${when(event.end)}`, event.location ? `Where: ${event.location}` : "", typeof event.description === "string" ? event.description : ""].filter((line) => line !== "").join("\n\n");
        const link = typeof event.htmlLink === "string" && event.htmlLink.startsWith("https://") ? event.htmlLink : "https://calendar.google.com/calendar/";
        // A changed event is a new item, so Brain reads what changed.
        items.push({ connectionId: source.connection_id, service: source.service, itemId: `${event.id}@${new Date(updated).toISOString()}`.slice(0, 256), at: new Date(updated).toISOString(), kind: "event", title: String(event.summary ?? "").slice(0, 300), text: said.slice(0, 8000), link });
      }
      // ponytail: a calendar that must be read again (410) while the first read lists counts its kept events twice.
      const found = items.filter((item) => run.fresh() || !run.kept(item.itemId)).length;
      if (!run.keep(items)) return;
      const page = pageOf(answer.json);
      if (page !== undefined) pages[calendar] = page;
      else { delete pages[calendar]; if (typeof answer.json?.nextSyncToken === "string") tokens[calendar] = answer.json.nextSyncToken; }
      if (!run.save(found)) return;
      if (page === undefined) break;
    }
  }
};

/** Why Brain cannot learn now, if it cannot: no model it can use, no spend left today, or its connected services private. */
const pausedCause = (database: DatabaseSync): "no_model" | "spend_paused" | "brain_off" | undefined => {
  // SAFETY: the one row of memory_state.
  const chosen = (database.prepare("SELECT chosen_observer FROM memory_state WHERE singleton = 1").get() as { chosen_observer: string | null }).chosen_observer;
  const limit = trustAmount(database, "memory_spend");
  return chosen === null && memoryCandidates(database).length === 0 ? "no_model" : limit !== undefined && memorySpentToday(database, new Date()) >= limit ? "spend_paused"
    : memoryLearningSince(database, servicesAgentId) === undefined ? "brain_off" : undefined;
};

/** How long a source waits after a provider error: Retry-After in seconds or as a date, else the time it has failed so far, from a minute up to an hour. No count of tries. */
const waitMs = (retryAfter: string | undefined, failedAt: number, now: number): number => {
  const said = retryAfter === undefined ? NaN : /^\d{1,9}$/.test(retryAfter.trim()) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now;
  return Number.isFinite(said) && said > 0 ? said : Math.min(Math.max(now - failedAt, 60_000), 3_600_000);
};

/** One source, read and queued until its time is spent. A refused item keeps the cursor, so the next run reads it again. */
const fetchSource = async (database: DatabaseSync, credentials: CredentialStore, row: ToolConnectionRow, source: Source, until: number): Promise<void> => {
  const get: Get = async (provider, path) => {
    const url = `${apiOf(provider).base}${path}`;
    const { secret } = await readCallCredential(credentials, row, url);
    if (secret === undefined) throw new NeedsSignIn();
    const answer = await call(provider, secret, "GET", path);
    noteKeyUse(database, "brain-source-fetch", row, `brain.source GET ${path.split("?")[0]}`, String(answer.status), "Brain");
    if (answer.status === 401) throw new NeedsSignIn();
    if (answer.status === 429 || answer.status >= 500) throw new ProviderError(answer.retryAfter);
    return answer;
  };
  const since = Date.now() - source.back_days * 86_400_000;
  const filters = JSON.parse(source.filters_json) as { labels?: string[]; calendars?: string[] };
  const calendars = filters.calendars ?? ["primary"];
  const kept = database.prepare("SELECT 1 FROM brain_source_items WHERE item_key = ?");
  // A source turned off, or changed, while it was read keeps its row as it is now.
  const saved = database.prepare("UPDATE brain_sources SET cursor_json = ?, found = max(0, found + ?), found_done = max(found_done, ?) WHERE connection_id = ? AND enabled = 1 AND cursor_json = ? AND back_days = ? AND filters_json = ?");
  const mailOn = source.service === "google-mail" || source.service === "google", calendarOn = source.service === "google-calendar" || source.service === "google";
  let current = source.cursor_json, listedAll = source.found_done === 1;
  const run: Run = {
    source, cursor: JSON.parse(current) as Cursor, until,
    // Until the first read has listed all, every listed id counts; after it, only ids not kept yet.
    fresh: () => !listedAll,
    kept: (itemId) => kept.get(`${source.connection_id}:${itemId}`) !== undefined,
    keep: (items) => keepServiceItems(database, items).refused.length === 0,
    save: (found) => {
      const next = JSON.stringify(run.cursor);
      const all = (!mailOn || run.cursor.history !== undefined || run.cursor.listed === true) && (!calendarOn || calendars.every((calendar) => run.cursor.calendars?.[calendar] !== undefined));
      if (Number(saved.run(next, found, Number(all), source.connection_id, current, source.back_days, source.filters_json).changes) === 0) return false;
      current = next;
      listedAll ||= all;
      return true;
    },
  };
  if (mailOn) await mail(get, since, filters.labels, run);
  if (calendarOn) await events(get, since, calendars, run);
};

/** Every minute, each Gmail and Calendar source that is on, and not waiting out a provider error, is read while Brain can learn. */
export const startSourceFetch = (clock: BackgroundClock, database: DatabaseSync, credentials: CredentialStore): void => {
  clock.every({ name: "brain_source_fetch_failed", everyMs: 60_000, now: true, run: async () => {
    // Each source that is on says why Brain does not read it, and stops saying so once Brain can learn again.
    const cause = pausedCause(database);
    if (cause !== undefined) { database.prepare("UPDATE brain_sources SET last_error = ? WHERE enabled = 1 AND last_error IS NOT ?").run(cause, cause); return; }
    database.prepare("UPDATE brain_sources SET last_error = NULL WHERE last_error IN ('no_model', 'spend_paused', 'brain_off')").run();
    const now = new Date().toISOString();
    const due = offeredRows(database).flatMap((row) => {
      // SAFETY: the named columns of brain_sources.
      const source = database.prepare("SELECT connection_id, service, back_days, filters_json, cursor_json, found_done, failed_at FROM brain_sources WHERE connection_id = ? AND enabled = 1 AND service IN ('google-mail', 'google-calendar', 'google') AND (retry_at IS NULL OR retry_at <= ?)").get(cloudConnectionOf(row.accountLabel)!, now) as Source | undefined;
      // After a restart Connect waits for the cloud to offer the source again before it reads.
      return source === undefined || cloudHosts(source.connection_id).length === 0 ? [] : [{ row, source }];
    });
    const end = Date.now() + RUN_MS;
    for (const [index, { row, source }] of due.entries()) {
      // The sources share the run's time; one that ends early leaves its time to the rest.
      try {
        await fetchSource(database, credentials, row, source, Date.now() + (end - Date.now()) / (due.length - index));
        database.prepare("UPDATE brain_sources SET last_read_at = ?, last_error = NULL, retry_at = NULL, failed_at = NULL WHERE connection_id = ?").run(new Date().toISOString(), source.connection_id);
      } catch (error) {
        const code = error instanceof NeedsSignIn ? "needs_sign_in" : "provider_error", at = Date.now();
        const retryAt = code === "needs_sign_in" ? null : new Date(at + waitMs(error instanceof ProviderError ? error.retryAfter : undefined, source.failed_at === null ? at : Date.parse(source.failed_at), at)).toISOString();
        database.prepare("UPDATE brain_sources SET last_error = ?, retry_at = ?, failed_at = coalesce(failed_at, ?) WHERE connection_id = ?").run(code, retryAt, new Date(at).toISOString(), source.connection_id);
        // Fixed fields only: a refusal's words can hold the account's address.
        console.error(JSON.stringify({ event: "brain_source_fetch_failed", service: source.service, code }));
      }
    }
  } });
};
