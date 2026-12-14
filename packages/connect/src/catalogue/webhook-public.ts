import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { JsonV1, WebhookDeliveryCodeV1, WebhookDeliveryResultV1 } from "@enclavis/connect-sdk/contracts";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { trustAmount, trustOn } from "../internal/trust/trust-settings.js";
import { RUN_INPUT_BYTES } from "../internal/persistence/invocation-store.js";
import { findSchedule } from "../internal/persistence/schedule-store.js";
import { routeById } from "../internal/persistence/webhook-route-store.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { VERIFIERS, WEBHOOK_PROVIDERS, type WebhookProvider } from "./webhook-signatures.js";
import { gmailNews } from "./webhook-registration.js";
import { admitWebhookCall, hookSecretId, isLiveWebhook, webhookSecret } from "./webhook-trigger.js";

/** A call Enclavis forwards may carry up to 1 MiB, the public address's own cap; the run input made from it is held to RUN_INPUT_BYTES. This Mac's door keeps LOCAL_BODY_BYTES. */
export const HOSTED_BODY_BYTES = 1_048_576;

/** Enclavis keeps a call for up to a week while this Mac is away, and a little clock difference either side. */
const HOLD_MS = 7 * 86_400_000;
const SKEW_MS = 300_000;

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, most: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= most;

const printable = (value: unknown, most: number): boolean => text(value, most) && /^[\x21-\x7e]+$/.test(value);
/** A public change Connect can read: only with op public, on true or false, a known provider, a secret of printable characters, and a setup only when turning on. */
export const publicChangeValid = (item: Record<string, unknown>): boolean => {
  const change = item.public;
  if (change === undefined) return item.op !== "public";
  const setup = object(change) ? change.setup : undefined;
  return item.op === "public" && object(change) && Object.keys(change).every((key) => ["on", "provider", "secret", "setup"].includes(key)) && typeof change.on === "boolean"
    && (change.provider === undefined || WEBHOOK_PROVIDERS.includes(change.provider as WebhookProvider)) && (change.secret === undefined || printable(change.secret, 512))
    && (setup === undefined || change.on === true && object(setup) && Object.keys(setup).every((key) => ["connection", "target"].includes(key)) && printable(setup.connection, 128) && (setup.target === undefined || setup.target === "" || printable(setup.target, 256)));
};

/* What the tool gets: a JSON object as it came, form fields (Slack's payload field read as JSON), Google's notice from its headers, Microsoft's notices without their clientState, or else the text as body. Never a header or field with a secret. */
const inputOf = (provider: WebhookProvider, headers: Readonly<Record<string, string>>, raw: Buffer): Record<string, unknown> => {
  if (provider === "microsoft") { const { value } = JSON.parse(raw.toString("utf8")) as { value: Record<string, unknown>[] }; return { value: value.map(({ clientState: _secret, ...notice }) => notice) }; }
  if (provider === "google") return Object.fromEntries(Object.entries(headers).filter(([name]) => name.startsWith("x-goog-") && name !== "x-goog-channel-token").map(([name, value]) => [name.slice("x-goog-".length).replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase()), value]));
  const body = raw.toString("utf8");
  try { const parsed: unknown = JSON.parse(body); if (object(parsed)) return parsed; } catch { /* not JSON */ }
  if ((headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) {
    const fields: Record<string, unknown> = Object.fromEntries(new URLSearchParams(body));
    if (typeof fields.payload === "string") { try { fields.payload = JSON.parse(fields.payload); } catch { /* kept as text */ } }
    return fields;
  }
  return { body };
};

/**
 * One call Enclavis forwarded from a trigger's public address. It is checked
 * here as if it came to this Mac's door: the body against its digest, the
 * route, the signature with the Keychain secret; then it joins the trigger's
 * queue through admitWebhookCall. Only this Mac holds the secret, so a signed
 * time is read against when Enclavis received the call, not against now: a call
 * held while the Mac was away still passes, and receivedAt itself must fall
 * within the hold. The sender cannot set receivedAt; Enclavis does. A deliveryId seen before gets the answer it
 * got then. Only the id, route, time and answer are kept, never body or headers.
 */
export const deliverWebhook = async (database: DatabaseSync, credentials: CredentialStore, payload: JsonV1, now = Date.now()): Promise<WebhookDeliveryResultV1> => {
  if (!object(payload) || !text(payload.deliveryId, 128)) throw new Error("A webhook delivery without a deliveryId cannot be answered.");
  const deliveryId = payload.deliveryId;
  const stored = (): WebhookDeliveryResultV1 => {
    const row = database.prepare("SELECT status, code FROM webhook_deliveries WHERE delivery_id = ?").get(deliveryId) as { status: "accepted" | "refused"; code: WebhookDeliveryCodeV1 | null };
    return { schema: "WebhookDeliveryResultV1", deliveryId, status: row.status, ...(row.code === null ? {} : { code: row.code }) };
  };
  if (database.prepare("SELECT 1 FROM webhook_deliveries WHERE delivery_id = ?").get(deliveryId) !== undefined) return stored();
  const routeId = text(payload.routeId, 128) ? payload.routeId : "";
  const route = routeId === "" ? undefined : routeById(database, routeId);
  const answer = async (): Promise<WebhookDeliveryCodeV1 | undefined> => {
    if (!trustOn(database, "webhooks_from_internet")) return "off";
    if (typeof payload.bodyBase64 !== "string" || typeof payload.bodySha256 !== "string") return "bad_digest";
    // Base64 of 1 MiB is under 1.4 million characters; a longer one is too large before it is read.
    if (payload.bodyBase64.length > Math.ceil(HOSTED_BODY_BYTES / 3) * 4 + 4) return "too_large";
    const raw = Buffer.from(payload.bodyBase64, "base64");
    if (raw.length > HOSTED_BODY_BYTES) return "too_large";
    if (createHash("sha256").update(raw).digest("hex") !== payload.bodySha256.toLowerCase()) return "bad_digest";
    if (route === undefined || !isLiveWebhook(database, route.scheduleId)) return "unknown_route";
    const current = (): boolean => {
      const live = routeById(database, routeId);
      return live?.scheduleId === route.scheduleId && live.provider === route.provider && live.setupConnection === route.setupConnection &&
        live.setupTarget === route.setupTarget && trustOn(database, "webhooks_from_internet") && isLiveWebhook(database, route.scheduleId);
    };
    const headers: Record<string, string> = object(payload.headers) ? Object.fromEntries(Object.entries(payload.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string").map(([name, value]) => [name.toLowerCase(), value])) : {};
    const held = await webhookSecret(credentials, hookSecretId(route.scheduleId, route.provider), trustAmount(database, "webhook_secret_lifetime"), now);
    const receivedAt = typeof payload.receivedAt === "string" ? Date.parse(payload.receivedAt) : Number.NaN;
    if (!(receivedAt <= now + SKEW_MS && receivedAt >= now - HOLD_MS - SKEW_MS)) return "bad_signature";
    const verified = held === undefined || held.ended ? undefined : VERIFIERS[route.provider](headers, raw, held.secret, receivedAt);
    if (verified === undefined || typeof verified === "string") return "bad_signature";
    if (!verified.run) return undefined;
    if (!current()) return "unknown_route";
    // A Gmail push names only a history id; the mail is read from Gmail with the owner's connection, after the replay check so a push sent again reads nothing.
    if (route.provider === "gmail" && database.prepare("SELECT 1 FROM webhook_calls WHERE schedule_id = ? AND delivery_id = ?").get(route.scheduleId, verified.key) !== undefined) return "replayed";
    const input = route.provider === "gmail" ? await gmailNews(database, credentials, route) : inputOf(route.provider, headers, raw);
    if (!current()) return "unknown_route";
    if (route.provider === "gmail" && (input.messages as unknown[]).length === 0 && input.said === undefined) return undefined;
    // The run carries the schedule's input with the call's on top, so a call whose run would pass RUN_INPUT_BYTES is refused here rather than failing its run.
    const canonical = canonicalJson({ ...findSchedule(database, route.scheduleId)?.input, ...input });
    if (canonical === undefined || Buffer.byteLength(canonical) > RUN_INPUT_BYTES) return "too_large";
    const admitted = admitWebhookCall(database, route.scheduleId, verified.key, input, now);
    return admitted === 202 ? undefined : admitted === 200 ? "replayed" : "queue_full";
  };
  const code = await answer();
  database.prepare("DELETE FROM webhook_deliveries WHERE at < ?").run(new Date(now - 8 * 86_400_000).toISOString());
  database.prepare("INSERT INTO webhook_deliveries (delivery_id, route_id, schedule_id, status, code, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .run(deliveryId, routeId === "" ? "none" : routeId, route?.scheduleId ?? null, code === undefined ? "accepted" : "refused", code ?? null, new Date(now).toISOString());
  return stored();
};
