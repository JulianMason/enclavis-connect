import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";

/**
 * Webhook triggers and event addresses sign with the Standard Webhooks scheme:
 * webhook-id, webhook-timestamp and webhook-signature
 * `v1,base64(HMAC-SHA256(key, id.timestamp.body))`, the key being the bytes
 * after `whsec_`. Each secret lives in the Keychain under its own locator.
 */
const locator = (id: string) => credentialLocator(id, "webhook_secret", 0);
const known = new Map<string, string>();

/** A new secret for a webhook trigger or an event address. The old one stops working at once. */
export const issueWebhookSecret = async (credentials: CredentialStore, id: string): Promise<string> => {
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  await credentials.put(locator(id), secret);
  known.set(id, secret);
  return secret;
};
export const forgetWebhookSecret = async (credentials: CredentialStore, id: string): Promise<void> => { known.delete(id); await credentials.remove(locator(id)); };
export const webhookSecret = async (credentials: CredentialStore, id: string): Promise<string | undefined> => {
  const held = known.get(id);
  if (held !== undefined) return held;
  const read = await credentials.read(locator(id));
  if (read !== undefined) known.set(id, read);
  return read;
};
export const webhookSignature = (secret: string, id: string, timestamp: string, body: string): string =>
  `v1,${createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64")}`;

const header = (value: string | string[] | undefined): string => typeof value === "string" ? value : "";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A signed call to a live webhook trigger. It waits in webhook_calls until the
 * schedule runner starts it, under the same scope, approval and hold rules as
 * a timed run. A webhook-id seen before is a replay and runs nothing.
 */
export const receiveWebhook = async (database: DatabaseSync, credentials: CredentialStore, scheduleId: string, headers: IncomingHttpHeaders, body: string, now = Date.now()): Promise<{ readonly status: number; readonly message: string }> => {
  const gone = { status: 404, message: "No webhook trigger is on at this address." };
  const row = database.prepare("SELECT timetable_json FROM schedules WHERE schedule_id = ? AND status = 'live'").get(scheduleId) as { timetable_json: string } | undefined;
  if (row === undefined || (JSON.parse(row.timetable_json) as { kind: string }).kind !== "webhook") return gone;
  const secret = await webhookSecret(credentials, scheduleId);
  if (secret === undefined) return gone;
  const id = header(headers["webhook-id"]);
  const timestamp = header(headers["webhook-timestamp"]);
  if (!/^[\w.:-]{1,128}$/.test(id) || !/^\d{1,12}$/.test(timestamp)) return { status: 401, message: "Send the webhook-id, webhook-timestamp and webhook-signature headers." };
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return { status: 401, message: "The webhook-timestamp is more than five minutes away from now." };
  const expected = Buffer.from(webhookSignature(secret, id, timestamp, body));
  const signed = header(headers["webhook-signature"]).split(" ").some((given) => { const sent = Buffer.from(given); return sent.length === expected.length && timingSafeEqual(sent, expected); });
  if (!signed) return { status: 401, message: "The signature does not match this trigger's secret." };
  if (Buffer.byteLength(body, "utf8") > 65_536) return { status: 413, message: "A webhook body may be at most 64 KiB." };
  let input: unknown;
  try { input = JSON.parse(body); } catch { input = undefined; }
  if (!isObject(input)) return { status: 400, message: "The body must be a JSON object. Its fields go into the tool's input." };
  const at = new Date(now).toISOString();
  database.prepare("DELETE FROM webhook_calls WHERE run_id IS NOT NULL AND received_at < ?").run(new Date(now - 86_400_000).toISOString());
  const waiting = (database.prepare("SELECT COUNT(*) AS waiting FROM webhook_calls WHERE schedule_id = ? AND run_id IS NULL").get(scheduleId) as { waiting: number }).waiting;
  if (waiting >= 100) return { status: 429, message: "A hundred calls already wait to run. Try again later." };
  const added = database.prepare("INSERT INTO webhook_calls (schedule_id, delivery_id, input_json, received_at, run_id) VALUES (?, ?, ?, ?, NULL) ON CONFLICT DO NOTHING").run(scheduleId, id, JSON.stringify(input), at).changes === 1;
  if (!added) return { status: 200, message: "This call was already received, so it does not run again." };
  database.prepare("UPDATE schedules SET next_at = COALESCE(next_at, ?), updated_at = ? WHERE schedule_id = ? AND status = 'live'").run(at, at, scheduleId);
  return { status: 202, message: "Received. It runs under the same rules as a schedule." };
};

export type WebhookCall = { readonly deliveryId: string; readonly input: Record<string, unknown>; readonly receivedAt: string };
/** The oldest call that waits to run, and whether more wait behind it. */
export const nextWebhookCall = (database: DatabaseSync, scheduleId: string): { readonly call?: WebhookCall; readonly more: boolean } => {
  const rows = database.prepare("SELECT delivery_id, input_json, received_at FROM webhook_calls WHERE schedule_id = ? AND run_id IS NULL ORDER BY received_at, delivery_id LIMIT 2").all(scheduleId) as Array<{ delivery_id: string; input_json: string; received_at: string }>;
  const first = rows[0];
  return { ...(first === undefined ? {} : { call: { deliveryId: first.delivery_id, input: JSON.parse(first.input_json) as Record<string, unknown>, receivedAt: first.received_at } }), more: rows.length > 1 };
};
export const claimWebhookCall = (database: DatabaseSync, scheduleId: string, deliveryId: string, runId: number): void => {
  database.prepare("UPDATE webhook_calls SET run_id = ? WHERE schedule_id = ? AND delivery_id = ? AND run_id IS NULL").run(runId, scheduleId, deliveryId);
};
