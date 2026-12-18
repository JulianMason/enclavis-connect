import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";
import { scheduleWrite, wakeSchedule } from "../internal/persistence/schedule-store.js";
import { durationWords, trustAmount } from "../internal/trust/trust-settings.js";
import { VERIFIERS, type WebhookProvider } from "./webhook-signatures.js";

/**
 * Webhook triggers and event addresses sign with the Standard Webhooks scheme
 * (webhook-signatures.ts). Each secret lives in the Keychain under its own locator.
 */
const locator = (id: string) => credentialLocator(id, "webhook_secret", 0);
/* The Keychain keeps the secret with the time it was made, so a lifetime set on the Trust page can end it. */
type Held = { readonly secret: string; readonly madeAt?: number };
const known = new Map<string, Held>();

/** A new secret for a webhook trigger or an event address. The old one stops working at once. */
export const issueWebhookSecret = async (credentials: CredentialStore, id: string): Promise<string> => {
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  const madeAt = Date.now();
  await credentials.put(locator(id), `${secret}@${madeAt}`);
  known.set(id, { secret, madeAt });
  return secret;
};
/** A secret the subscriber chose, kept the same way, for a harness's event subscription. */
export const keepWebhookSecret = async (credentials: CredentialStore, id: string, secret: string): Promise<void> => {
  const madeAt = Date.now();
  await credentials.put(locator(id), `${secret}@${madeAt}`);
  known.set(id, { secret, madeAt });
};
/** A provider's secret is kept apart from the trigger's own, so this Mac's address keeps working with the one shown when it was made. */
export const hookSecretId = (scheduleId: string, provider: WebhookProvider): string => provider === "generic" ? scheduleId : `${scheduleId}.hook`;
export const forgetWebhookSecret = async (credentials: CredentialStore, id: string): Promise<void> => { known.delete(id); await credentials.remove(locator(id)); };
/** The secret, and whether it is older than the lifetime. A secret made before lifetimes existed never ends. */
export const webhookSecret = async (credentials: CredentialStore, id: string, lifetimeMs: number | undefined, now = Date.now()): Promise<{ readonly secret: string; readonly ended: boolean } | undefined> => {
  let held = known.get(id);
  if (held === undefined) {
    const read = await credentials.read(locator(id));
    if (read === undefined) return undefined;
    const [secret, madeAt] = read.split("@");
    held = { secret: secret!, ...(madeAt === undefined ? {} : { madeAt: Number(madeAt) }) };
    known.set(id, held);
  }
  return { secret: held.secret, ended: lifetimeMs !== undefined && held.madeAt !== undefined && now - held.madeAt > lifetimeMs };
};
export { webhookSignature } from "./webhook-signatures.js";

const header = (value: string | string[] | undefined): string => typeof value === "string" ? value : "";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** The local door at /webhooks/<id> takes 64 KiB. A call Enclavis forwards has its own cap, HOSTED_BODY_BYTES. */
export const LOCAL_BODY_BYTES = 65_536;

/**
 * A signed call to a live webhook trigger. It waits in webhook_calls until the
 * schedule runner starts it, under the same scope, approval and hold rules as
 * a timed run. A webhook-id seen before is a replay and runs nothing.
 */
export const receiveWebhook = async (database: DatabaseSync, credentials: CredentialStore, scheduleId: string, headers: IncomingHttpHeaders, body: string, now = Date.now()): Promise<{ readonly status: number; readonly message: string }> => {
  const gone = { status: 404, message: "No webhook trigger is on at this address." };
  if (!isLiveWebhook(database, scheduleId)) return gone;
  const held = await webhookSecret(credentials, scheduleId, trustAmount(database, "webhook_secret_lifetime"), now);
  if (held === undefined) return gone;
  if (held.ended) return { status: 401, message: `This trigger's secret ended after ${durationWords(trustAmount(database, "webhook_secret_lifetime") ?? null)}. Make a new secret on the schedule sheet.` };
  const verified = VERIFIERS.generic(Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, header(value)])), Buffer.from(body), held.secret, now);
  if (typeof verified === "string") return { status: 401, message: verified };
  if (Buffer.byteLength(body, "utf8") > LOCAL_BODY_BYTES) return { status: 413, message: "A webhook body may be at most 64 KiB." };
  let input: unknown;
  try { input = JSON.parse(body); } catch { input = undefined; }
  if (!isObject(input)) return { status: 400, message: "The body must be a JSON object. Its fields go into the tool's input." };
  if (!isLiveWebhook(database, scheduleId)) return gone;
  const admitted = admitWebhookCall(database, scheduleId, verified.key, input, now);
  if (admitted === 429) return { status: 429, message: "A hundred calls already wait to run. Try again later." };
  if (admitted === 200) return { status: 200, message: "This call was already received, so it does not run again." };
  return { status: 202, message: "Received. It runs under the same rules as a schedule." };
};

export const isLiveWebhook = (database: DatabaseSync, scheduleId: string): boolean => {
  const row = database.prepare("SELECT timetable_json FROM schedules WHERE schedule_id = ? AND status = 'live'").get(scheduleId) as { timetable_json: string } | undefined;
  return row !== undefined && (JSON.parse(row.timetable_json) as { kind: string }).kind === "webhook";
};

/**
 * The one way a call joins a trigger's queue, from this Mac's door or from
 * Enclavis: 202 when it waits to run, 200 when its key was seen (a replay),
 * 429 when a hundred already wait. Run calls are kept 8 days for the replay guard,
 * which outlasts every signed time check, read against when Enclavis received a
 * call it held for up to a week. GitHub, Google and Microsoft sign no time, so
 * their keys stay while the trigger lives; a run call keeps only its key.
 */
export const admitWebhookCall = (database: DatabaseSync, scheduleId: string, key: string, input: Record<string, unknown>, now: number): 202 | 200 | 429 => scheduleWrite(database, () => {
  const at = new Date(now).toISOString();
  // ponytail: untimed keys grow by one small row per call; prune them by count if a trigger ever holds millions.
  database.prepare("DELETE FROM webhook_calls WHERE run_id IS NOT NULL AND received_at < ? AND delivery_id NOT LIKE 'github:%' AND delivery_id NOT LIKE 'google:%' AND delivery_id NOT LIKE 'microsoft:%'").run(new Date(now - 8 * 86_400_000).toISOString());
  const waiting = (database.prepare("SELECT COUNT(*) AS waiting FROM webhook_calls WHERE schedule_id = ? AND run_id IS NULL").get(scheduleId) as { waiting: number }).waiting;
  if (waiting >= 100) return 429;
  const added = database.prepare("INSERT INTO webhook_calls (schedule_id, delivery_id, input_json, received_at, run_id) VALUES (?, ?, ?, ?, NULL) ON CONFLICT DO NOTHING").run(scheduleId, key, JSON.stringify(input), at).changes === 1;
  if (!added) return 200;
  wakeSchedule(database, scheduleId, at);
  return 202;
});

export type WebhookCall = { readonly deliveryId: string; readonly input: Record<string, unknown>; readonly receivedAt: string };
/** The oldest call that waits to run, and whether more wait behind it. */
export const nextWebhookCall = (database: DatabaseSync, scheduleId: string): { readonly call?: WebhookCall; readonly more: boolean } => {
  const rows = database.prepare("SELECT delivery_id, input_json, received_at FROM webhook_calls WHERE schedule_id = ? AND run_id IS NULL ORDER BY received_at, delivery_id LIMIT 2").all(scheduleId) as Array<{ delivery_id: string; input_json: string; received_at: string }>;
  const first = rows[0];
  return { ...(first === undefined ? {} : { call: { deliveryId: first.delivery_id, input: JSON.parse(first.input_json) as Record<string, unknown>, receivedAt: first.received_at } }), more: rows.length > 1 };
};
export const claimWebhookCall = (database: DatabaseSync, scheduleId: string, deliveryId: string, runId: number): void => {
  const claimed = database.prepare("UPDATE webhook_calls SET run_id = ?, input_json = '{}' WHERE schedule_id = ? AND delivery_id = ? AND run_id IS NULL").run(runId, scheduleId, deliveryId);
  if (claimed.changes !== 1) throw new Error("The delivery was already claimed.");
};
