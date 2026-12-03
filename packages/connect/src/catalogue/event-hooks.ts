import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EventDeliveryV1, EventHookChangeV1, EventHookNameV1, EventHooksReadV1 } from "../contracts/built-tool-types.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { sendOutbound } from "../internal/upstream/http-request.js";
import { durationWords, trustAmount } from "../internal/trust/trust-settings.js";
import { endExpiredSubscriptions, queueForHarnesses } from "./event-subscriptions.js";
import { PERSON_EVENT_NAMES, personEventsSince } from "./person-events.js";
import { eventRouter } from "./tool-events.js";
import { forgetWebhookSecret, issueWebhookSecret, webhookSecret, webhookSignature } from "./webhook-trigger.js";

/* Retries follow Executor's outbound webhooks: 5 seconds, doubling to an hour, 14 tries, 10 seconds a try. */
const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 3_600_000;
const MOST_TRIES = 14;
const TRY_MS = 10_000;

/** An address may be https anywhere, or plain http on this Mac only. It carries no user name or password. */
export const eventAddress = (value: unknown): string | { readonly refused: string } => {
  let url: URL;
  try { url = new URL(typeof value === "string" ? value.trim() : ""); } catch { return { refused: "Write a full address, such as https://example.com/hooks." }; }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return { refused: "The address must start with https://. Plain http works only for this Mac." };
  if (url.username !== "" || url.password !== "") return { refused: "Leave the user name and password out of the address." };
  return url.href.length > 2048 ? { refused: "That address is too long." } : url.href;
};

type HookRow = { hook_id: string; address: string; events_json: string; status: "on" | "paused"; created_at: string };
type DeliveryRow = { name: EventHookNameV1; body: string; status: EventDeliveryV1["status"]; attempts: number; response_status: number | null; error: string | null; next_try_at: string | null; created_at: string };

/** Every address and its newest deliveries, for the delivery log. */
export const readEventHooks = (database: DatabaseSync): EventHooksReadV1 => ({
  schema: "EventHooksReadV1",
  hooks: (database.prepare("SELECT hook_id, address, events_json, status, created_at FROM event_hooks WHERE status <> 'removed' AND agent_id IS NULL ORDER BY created_at").all() as HookRow[]).map((row) => ({
    hookId: row.hook_id, address: row.address, events: JSON.parse(row.events_json) as EventHookNameV1[], status: row.status, createdAt: row.created_at,
    deliveries: (database.prepare("SELECT name, body, status, attempts, response_status, error, next_try_at, created_at FROM event_deliveries WHERE hook_id = ? ORDER BY delivery_id DESC LIMIT 25").all(row.hook_id) as DeliveryRow[]).map((item) => ({
      name: item.name, title: String((JSON.parse(item.body) as { data?: { title?: unknown } }).data?.title ?? item.name), status: item.status, attempts: item.attempts, createdAt: item.created_at,
      ...(item.response_status === null ? {} : { responseStatus: item.response_status }), ...(item.error === null ? {} : { error: item.error }), ...(item.status === "waiting" && item.next_try_at !== null ? { nextTryAt: item.next_try_at } : {}),
    })),
  })),
});

/** The person's change to an address. A sentence when it cannot be done; the secret once when one is made. */
export const changeEventHook = async (database: DatabaseSync, credentials: CredentialStore, change: EventHookChangeV1): Promise<string | { readonly hookId: string; readonly secret?: string }> => {
  const at = new Date().toISOString();
  if (change.op === "add") {
    const address = eventAddress(change.address);
    if (typeof address !== "string") return address.refused;
    const events = PERSON_EVENT_NAMES.filter((name) => change.events === undefined || change.events.includes(name));
    if (events.length === 0) return "Choose at least one event to send.";
    if ((database.prepare("SELECT COUNT(*) AS count FROM event_hooks WHERE status <> 'removed' AND agent_id IS NULL").get() as { count: number }).count >= 20) return "Twenty addresses already receive events. Remove one first.";
    const hookId = randomUUID();
    const secret = await issueWebhookSecret(credentials, hookId);
    database.prepare("INSERT INTO event_hooks (hook_id, address, events_json, status, created_at, updated_at) VALUES (?, ?, ?, 'on', ?, ?)").run(hookId, address, JSON.stringify(events), at, at);
    return { hookId, secret };
  }
  const hook = database.prepare("SELECT hook_id, status FROM event_hooks WHERE hook_id = ? AND status <> 'removed' AND agent_id IS NULL").get(change.hookId ?? "") as { hook_id: string; status: string } | undefined;
  if (hook === undefined) return "This address changed. Look again.";
  if (change.op === "new_secret") return { hookId: hook.hook_id, secret: await issueWebhookSecret(credentials, hook.hook_id) };
  const status = change.op === "pause" ? "paused" : change.op === "resume" ? "on" : "removed";
  database.prepare("UPDATE event_hooks SET status = ?, updated_at = ? WHERE hook_id = ?").run(status, at, hook.hook_id);
  // Removing an address ends what still waits to go there, and its secret.
  if (status === "removed") { database.prepare("UPDATE event_deliveries SET status = 'failed', error = 'You removed this address.', next_try_at = NULL, updated_at = ? WHERE hook_id = ? AND status = 'waiting'").run(at, hook.hook_id); await forgetWebhookSecret(credentials, hook.hook_id); }
  return { hookId: hook.hook_id };
};

/**
 * Queues each new happening for every address that is on and wants it, then
 * sends what is due, signed with that address's own secret. A paused address
 * keeps what waits and gets nothing new until it is on again. Redirects are
 * not followed: a 3xx counts as a failed try. Built tool events and
 * Connect's own go to harness subscriptions the same way, with the
 * subscription's id in x-mcp-subscription-id as Executor sends it.
 */
export const startEventSender = (database: DatabaseSync, credentials: CredentialStore): (() => Promise<void>) => {
  let since = new Date(Date.now() - 300_000).toISOString();
  const sending = new Map<number, Promise<void>>();
  const router = eventRouter(database, (row) => { if (queueForHarnesses(database, row, new Date().toISOString())) projectionChanged(database); });
  let ending: Promise<void> | undefined;
  const queue = (now: number): void => {
    const hooks = database.prepare("SELECT hook_id, events_json, created_at FROM event_hooks WHERE status = 'on' AND agent_id IS NULL").all() as Array<{ hook_id: string; events_json: string; created_at: string }>;
    // Read back a little before the last look, since a row may land with a time just before it; the unique key tells each one once.
    const events = hooks.length === 0 ? [] : personEventsSince(database, new Date(Date.parse(since) - 120_000).toISOString());
    since = new Date(now).toISOString();
    const add = database.prepare("INSERT INTO event_deliveries (hook_id, event_id, name, body, status, attempts, next_try_at, response_status, error, created_at, updated_at) VALUES (?, ?, ?, ?, 'waiting', 0, ?, NULL, NULL, ?, ?) ON CONFLICT DO NOTHING");
    let added = false;
    for (const hook of hooks) {
      const wanted = JSON.parse(hook.events_json) as string[];
      for (const event of events.filter((item) => item.at > hook.created_at && wanted.includes(item.name))) {
        const body = JSON.stringify({ type: event.name, timestamp: event.at, data: { title: event.title, ...event.data } });
        added = add.run(hook.hook_id, event.key, event.name, body, since, since, since).changes === 1 || added;
      }
    }
    if (added) projectionChanged(database);
  };
  type Due = { delivery_id: number; hook_id: string; event_id: string; body: string; attempts: number; address: string; agent_id: string | null };
  const send = async (row: Due): Promise<void> => {
    const at = (): string => new Date().toISOString();
    let status: number | undefined;
    let error: string | undefined;
    try {
      // A harness's subscription ends on its own, so its secret ends with it.
      const held = await webhookSecret(credentials, row.hook_id, row.agent_id === null ? trustAmount(database, "webhook_secret_lifetime") : undefined);
      if (held === undefined) throw new Error("This address has no secret. Choose New secret.");
      if (held.ended) throw new Error(`This address's secret ended after ${durationWords(trustAmount(database, "webhook_secret_lifetime") ?? null)}. Choose New secret.`);
      const secret = held.secret;
      const timestamp = String(Math.floor(Date.now() / 1000));
      // The shipped daemon has no fetch that can read an answer, so this goes the one outbound way, which follows no redirect.
      const response = await sendOutbound({ url: row.address, method: "POST", timeoutMs: TRY_MS, overallTimeoutMs: TRY_MS, maximumBytes: 1_048_576, headers: { "content-type": "application/json", "webhook-id": row.event_id, "webhook-timestamp": timestamp, "webhook-signature": webhookSignature(secret, row.event_id, timestamp, row.body), ...(row.agent_id === null ? {} : { "x-mcp-subscription-id": row.hook_id }) }, body: row.body });
      status = response.status;
      if (status < 200 || status > 299) error = status >= 300 && status < 400 ? "The address answered with a redirect, which Connect does not follow." : `The address answered ${status}.`;
    } catch (cause) { error = cause instanceof Error && /in time|longest time/.test(cause.message) ? "The address did not answer within 10 seconds." : cause instanceof Error ? cause.message.slice(0, 300) : "Connect could not reach the address."; }
    const attempts = row.attempts + 1;
    // 410 Gone and 413 Too large end this delivery at once, as they do in Executor.
    const gaveUp = error !== undefined && (status === 410 || status === 413 || attempts >= MOST_TRIES);
    const next = error === undefined || gaveUp ? null : new Date(Date.now() + Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), LAST_RETRY_MS)).toISOString();
    database.prepare("UPDATE event_deliveries SET status = ?, attempts = ?, response_status = ?, error = ?, next_try_at = ?, updated_at = ? WHERE delivery_id = ?")
      .run(error === undefined ? "delivered" : gaveUp ? "failed" : "waiting", attempts, status ?? null, error ?? null, next, at(), row.delivery_id);
    projectionChanged(database);
  };
  const tick = (): void => {
    try {
      const now = Date.now();
      queue(now);
      router.tick(now);
      ending ??= endExpiredSubscriptions(database, credentials, now).catch((cause: unknown) => console.error(JSON.stringify({ event: "subscription_end_failed", message: cause instanceof Error ? cause.message : String(cause) }))).finally(() => { ending = undefined; });
      const iso = new Date(now).toISOString();
      const due = database.prepare("SELECT d.delivery_id, d.hook_id, d.event_id, d.body, d.attempts, h.address, h.agent_id FROM event_deliveries d JOIN event_hooks h ON h.hook_id = d.hook_id WHERE d.status = 'waiting' AND h.status = 'on' AND (h.expires_at IS NULL OR h.expires_at > ?) AND d.next_try_at <= ? ORDER BY d.delivery_id LIMIT 20").all(iso, iso) as Due[];
      for (const row of due.filter((item) => !sending.has(item.delivery_id))) {
        sending.set(row.delivery_id, send(row).catch((cause: unknown) => console.error(JSON.stringify({ event: "event_delivery_failed", message: cause instanceof Error ? cause.message : String(cause) }))).finally(() => sending.delete(row.delivery_id)));
      }
    } catch (error) { console.error(JSON.stringify({ event: "event_tick_failed", message: error instanceof Error ? error.message : String(error) })); }
  };
  const timer = setInterval(tick, 1_000);
  timer.unref();
  return async () => { clearInterval(timer); router.stop(); await Promise.all([ending, ...sending.values()]); };
};
