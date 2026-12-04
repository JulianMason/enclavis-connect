import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { webhookDeliveryCapabilityV1, type JsonV1 } from "@enclavis/connect-sdk/contracts";
import { toolWords } from "../../../contracts/operation-label.js";
import { deliverWebhook } from "../../../catalogue/webhook-public.js";
import { reconcileHooks } from "../../../catalogue/webhook-registration.js";
import type { WebhookProvider } from "../../../catalogue/webhook-signatures.js";
import type { CredentialStore } from "../../credentials/os-credential-store.js";
import { allRoutes, markRoutesRemake, movedRoute, recoverSetups, routesToRemake } from "../../persistence/webhook-route-store.js";
import { trustOn } from "../../trust/trust-settings.js";
import type { BackgroundClock } from "../../background-clock.js";
import type { RemoteChannel } from "./remote-channel.js";

const tickMs = 5_000;
export const SIGNED_OUT = "Sign in to Enclavis to make this trigger reachable from the internet. Enclavis gives it a public address and keeps calls for up to a week while this Mac is away.";
export const SWITCHED_OFF = "Webhooks from the internet is off on the Permissions page.";
export const NOT_OFFERED = "Enclavis does not take webhooks from the internet yet, so this trigger works only on this Mac.";

/** Makes and removes a trigger's public address at Enclavis. A string is the plain reason it could not. */
export interface WebhookRoutes {
  /** Why no public address can be made now, or undefined when one can. */
  unavailable(): string | undefined;
  /** The provider lets Enclavis answer Slack's address check itself; it reads no other call. */
  create(label: string, provider: WebhookProvider): Promise<{ readonly routeId: string; readonly publicUrl: string } | string>;
  remove(routeId: string): Promise<string | undefined>;
}
export type WebhookRoutesOptions = { readonly clock: BackgroundClock; readonly channel: RemoteChannel; readonly accountReady: () => boolean; readonly database: DatabaseSync; readonly credentials: CredentialStore };

const object = (value: JsonV1): value is { readonly [key: string]: JsonV1 } => typeof value === "object" && value !== null && !Array.isArray(value);
type RouteAnswer = { readonly status: string; readonly routeId?: string; readonly publicUrl?: string; readonly code?: string };
const REFUSED: Readonly<Record<string, string>> = {
  off: "Enclavis has webhooks from the internet turned off for now. Try again later.",
  too_many_routes: "This account has as many public addresses as Enclavis allows. Turn one off first.",
};
const routeResult = (value: JsonV1, requestId: string): RouteAnswer | undefined =>
  object(value) && value.schema === "WebhookRouteResultV1" && value.requestId === requestId && typeof value.status === "string" ? value as never : undefined;
const webAddress = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 2048) return false;
  try { const url = new URL(value); return url.protocol === "https:" || url.protocol === "http:"; } catch { return false; }
};
const routeMade = (answer: RouteAnswer): answer is RouteAnswer & { readonly routeId: string; readonly publicUrl: string } =>
  typeof answer.routeId === "string" && answer.routeId.length >= 1 && answer.routeId.length <= 128 && webAddress(answer.publicUrl);

/**
 * The owner of public webhooks on this Mac. The socket stays open while a
 * trigger has a public address, so Enclavis can hand over what it holds; each
 * call is checked and answered by deliverWebhook.
 */
export const startWebhookRoutes = (options: WebhookRoutesOptions): WebhookRoutes & { deliver(payload: JsonV1): Promise<void>; signedIn(): void; close(): void } => {
  const { clock, channel, accountReady, database, credentials } = options;
  let lease: (() => void) | undefined; let closed = false;
  let remaking = false; let reconciling = false;
  // A route belongs to the sign in that made it, so routes are made again only on a socket opened after the sign in.
  let remakeFrom = 0;
  const tick = (): void => {
    if (closed) return;
    // Hooks at providers are checked whether or not Enclavis is reachable now.
    if (!reconciling) { reconciling = true; void reconcileHooks(database, credentials).catch(() => undefined).finally(() => { reconciling = false; }); }
    if (!accountReady() || allRoutes(database).length === 0) { lease?.(); lease = undefined; return; }
    if (lease === undefined || channel.snapshot().state === "idle") { const previous = lease; lease = channel.acquireLease(); previous?.(); }
    if (!remaking && channel.snapshot().state === "ready" && channel.snapshot().socketGeneration >= remakeFrom) { remaking = true; void remake().finally(() => { remaking = false; }); }
  };
  // A route that cannot be made again now keeps its mark and is tried on a later tick.
  const remake = async (): Promise<void> => {
    for (const route of routesToRemake(database)) {
      const made = await ask({ action: "create", label: `${toolWords(route.tool)} webhook`.slice(0, 80), provider: route.provider });
      if (typeof made === "string" || made.status !== "created" || !routeMade(made)) return;
      // A trigger turned off meanwhile does not keep the new address.
      if (!movedRoute(database, route.scheduleId, route.routeId, made.routeId, made.publicUrl)) { await ask({ action: "remove", routeId: made.routeId }); continue; }
      await ask({ action: "remove", routeId: route.routeId });
      console.error(JSON.stringify({ event: "webhook_route_remade" }));
    }
  };
  const unavailable = (): string | undefined => !accountReady() ? SIGNED_OUT : !trustOn(database, "webhooks_from_internet") ? SWITCHED_OFF
    : channel.snapshot().state === "ready" && !channel.negotiated(webhookDeliveryCapabilityV1) ? NOT_OFFERED : undefined;
  const ask = async (payload: Record<string, JsonV1>): Promise<RouteAnswer | string> => {
    // Taking an address away needs only the account; the switch and the offer limit new ones.
    const before = payload.action === "remove" ? (accountReady() ? undefined : SIGNED_OUT) : unavailable(); if (before !== undefined) return before;
    try {
      await channel.limits();
      if (!channel.negotiated(webhookDeliveryCapabilityV1)) return NOT_OFFERED;
      const requestId = randomUUID();
      return routeResult(await channel.request("webhook.route", { schema: "WebhookRouteRequestV1", requestId, ...payload }), requestId) ?? "Enclavis gave an answer Connect cannot read. Try again.";
    } catch { return "Connect could not reach Enclavis. Try again when this Mac is online."; }
  };
  recoverSetups(database);
  clock.every({ name: "webhook_tick_failed", everyMs: tickMs, now: true, run: tick });
  return {
    unavailable,
    create: async (label, provider) => {
      const answer = await ask({ action: "create", label: label.slice(0, 80), provider });
      if (typeof answer === "string") return answer;
      if (answer.status !== "created" || !routeMade(answer)) return REFUSED[answer.code ?? ""] ?? "Enclavis did not make a public address. Try again later.";
      tick();
      return { routeId: answer.routeId, publicUrl: answer.publicUrl };
    },
    remove: async (routeId) => {
      const answer = await ask({ action: "remove", routeId });
      if (typeof answer === "string") return answer;
      // A route Enclavis does not know is already gone.
      return answer.status === "removed" || answer.code === "unknown_route" ? undefined : REFUSED[answer.code ?? ""] ?? "Enclavis did not remove the public address. Try again later.";
    },
    // ponytail: an answer that cannot be sent leaves the call with Enclavis, which hands it over again on the next connect.
    deliver: async (payload) => {
      const result = await deliverWebhook(database, credentials, payload);
      console.error(JSON.stringify({ event: "webhook_delivered", status: result.status, ...(result.code === undefined ? {} : { code: result.code }) }));
      await channel.request("webhook.result", result as unknown as JsonV1);
    },
    signedIn: () => { remakeFrom = channel.snapshot().socketGeneration + 1; markRoutesRemake(database); tick(); },
    close: () => { closed = true; lease?.(); lease = undefined; },
  };
};
