import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { JsonV1, WebhookDeliveryCodeV1, WebhookDeliveryResultV1 } from "@enclavis/connect-sdk/contracts";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { trustAmount, trustOn } from "../internal/trust/trust-settings.js";
import { RUN_INPUT_BYTES } from "../internal/persistence/invocation-store.js";
import { findSchedule } from "../internal/persistence/schedule-store.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { VERIFIERS, WEBHOOK_PROVIDERS, type WebhookProvider } from "./webhook-signatures.js";
import { admitWebhookCall, isLiveWebhook, webhookSecret } from "./webhook-trigger.js";

/** A call Enclavis forwards may carry up to 1 MiB, the public address's own cap; the run input made from it is held to RUN_INPUT_BYTES. This Mac's door keeps LOCAL_BODY_BYTES. */
export const HOSTED_BODY_BYTES = 1_048_576;

export type WebhookRoute = {
  readonly scheduleId: string; readonly routeId: string; readonly publicUrl: string; readonly provider: WebhookProvider;
  readonly setupConnection?: string; readonly setupTarget?: string; readonly setupHook?: string;
  readonly setupState?: "registered" | "retrying" | "failed"; readonly setupSaid?: string; readonly setupTries: number; readonly setupNextAt?: string;
};
type RouteRow = { schedule_id: string; route_id: string; public_url: string; provider: WebhookProvider; setup_connection: string | null; setup_target: string | null; setup_hook: string | null; setup_state: WebhookRoute["setupState"] | null; setup_said: string | null; setup_tries: number; setup_next_at: string | null };
const routeOfRow = (row: RouteRow | undefined): WebhookRoute | undefined => row === undefined ? undefined : {
  scheduleId: row.schedule_id, routeId: row.route_id, publicUrl: row.public_url, provider: row.provider, setupTries: row.setup_tries,
  ...(row.setup_connection === null ? {} : { setupConnection: row.setup_connection }), ...(row.setup_target === null ? {} : { setupTarget: row.setup_target }),
  ...(row.setup_hook === null ? {} : { setupHook: row.setup_hook }), ...(row.setup_state === null ? {} : { setupState: row.setup_state }),
  ...(row.setup_said === null ? {} : { setupSaid: row.setup_said }), ...(row.setup_next_at === null ? {} : { setupNextAt: row.setup_next_at }),
};
export const routeOfSchedule = (database: DatabaseSync, scheduleId: string): WebhookRoute | undefined => routeOfRow(database.prepare("SELECT * FROM webhook_routes WHERE schedule_id = ?").get(scheduleId) as RouteRow | undefined);
export const routeById = (database: DatabaseSync, routeId: string): WebhookRoute | undefined => routeOfRow(database.prepare("SELECT * FROM webhook_routes WHERE route_id = ?").get(routeId) as RouteRow | undefined);
export const allRoutes = (database: DatabaseSync): WebhookRoute[] => (database.prepare("SELECT * FROM webhook_routes ORDER BY created_at").all() as RouteRow[]).map((row) => routeOfRow(row)!);
export const saveRoute = (database: DatabaseSync, scheduleId: string, routeId: string, publicUrl: string, provider: WebhookProvider): void => {
  database.prepare("INSERT INTO webhook_routes (schedule_id, route_id, public_url, provider, created_at) VALUES (?, ?, ?, ?, ?)").run(scheduleId, routeId, publicUrl, provider, new Date().toISOString());
};
export const setRouteProvider = (database: DatabaseSync, scheduleId: string, provider: WebhookProvider): void => { database.prepare("UPDATE webhook_routes SET provider = ? WHERE schedule_id = ?").run(provider, scheduleId); };
export const dropRoute = (database: DatabaseSync, scheduleId: string): void => { database.prepare("DELETE FROM webhook_routes WHERE schedule_id = ?").run(scheduleId); };
/** After a new sign in, every route is made again: Enclavis sends a route's calls only to the sign in that made it. */
export const markRoutesRemake = (database: DatabaseSync): void => { database.prepare("UPDATE webhook_routes SET remake = 1").run(); };
export const routesToRemake = (database: DatabaseSync): { readonly scheduleId: string; readonly routeId: string; readonly tool: string; readonly provider: WebhookProvider }[] =>
  database.prepare("SELECT r.schedule_id AS scheduleId, r.route_id AS routeId, s.tool_name AS tool, r.provider AS provider FROM webhook_routes r JOIN schedules s USING (schedule_id) WHERE r.remake = 1 ORDER BY r.created_at").all() as never;
/** The new address replaces the old one; a hook registered at the provider is registered again for it. */
export const movedRoute = (database: DatabaseSync, scheduleId: string, routeId: string, publicUrl: string): void => {
  database.prepare("UPDATE webhook_routes SET route_id = ?, public_url = ?, remake = 0, setup_state = CASE WHEN setup_hook IS NULL THEN setup_state ELSE 'retrying' END, setup_tries = 0, setup_next_at = CASE WHEN setup_hook IS NULL THEN setup_next_at ELSE ? END WHERE schedule_id = ?")
    .run(routeId, publicUrl, new Date().toISOString(), scheduleId);
};
/** A provider's secret is kept apart from the trigger's own, so this Mac's address keeps working with the one shown when it was made. */
export const hookSecretId = (scheduleId: string, provider: WebhookProvider): string => provider === "generic" ? scheduleId : `${scheduleId}.hook`;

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

/* What the tool gets: a JSON object as it came, form fields (Slack's payload field read as JSON), Google's notice from its headers, or else the text as body. Never a header with a secret. */
const inputOf = (provider: WebhookProvider, headers: Readonly<Record<string, string>>, raw: Buffer): Record<string, unknown> => {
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
 * queue through admitWebhookCall. A deliveryId seen before gets the answer it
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
    const headers: Record<string, string> = object(payload.headers) ? Object.fromEntries(Object.entries(payload.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string").map(([name, value]) => [name.toLowerCase(), value])) : {};
    const held = await webhookSecret(credentials, hookSecretId(route.scheduleId, route.provider), trustAmount(database, "webhook_secret_lifetime"), now);
    const verified = held === undefined || held.ended ? undefined : VERIFIERS[route.provider](headers, raw, held.secret, now);
    if (verified === undefined || typeof verified === "string") return "bad_signature";
    if (!verified.run) return undefined;
    const input = inputOf(route.provider, headers, raw);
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
