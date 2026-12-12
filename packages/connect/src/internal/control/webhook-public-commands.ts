import type { DatabaseSync } from "node:sqlite";
import type { ScheduleChangeV1, ScheduleV1 } from "../../contracts/built-tool-types.js";
import { toolWords } from "../../contracts/operation-label.js";
import { CHANGED, dropHook, NAMES, setupRefusal, setUpHook } from "../../catalogue/webhook-registration.js";
import { forgetWebhookSecret, hookSecretId, issueWebhookSecret, keepWebhookSecret, webhookSecret } from "../../catalogue/webhook-trigger.js";
import type { WebhookRoutes } from "../adapters/enclavis/webhook-routes.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { dropRoute, movedRoute, routeOfSchedule, saveRoute, setRouteProvider } from "../persistence/webhook-route-store.js";
import type { CommandResponse } from "./connection-commands.js";

type Place = { readonly credentials: CredentialStore; readonly routes?: WebhookRoutes };
/* GitHub, Google and Microsoft take a secret the person types in; Linear, Stripe and Slack make their own, which the person copies here. Setting the hook up at the provider makes or fetches it instead, except Slack's. Gmail has no secret: Connect reads the mail itself through the watch it sets up. */
const MADE_HERE = new Set(["github", "google", "microsoft"]);
const refuse = (message: string): CommandResponse => ({ status: 409, body: JSON.stringify({ error: "schedule_changed", message }) });

/** Turns a webhook trigger's public address on or off, or changes who signs the calls that come to it. */
export const changePublicWebhook = async (database: DatabaseSync, place: Place | undefined, before: ScheduleV1 | undefined, change: ScheduleChangeV1): Promise<CommandResponse> => {
  if (before === undefined || before.when.kind !== "webhook" || before.status === "removed" || before.status === "declined") return refuse("Only a webhook trigger can be reachable from the internet.");
  if (place?.routes === undefined) return refuse("Webhooks from the internet need Enclavis, which this Connect does not use.");
  const asked = change.public!;
  const route = routeOfSchedule(database, before.scheduleId);
  const done = (more: Record<string, string> = {}): CommandResponse => { projectionChanged(database); return { status: 200, body: JSON.stringify({ schema: "ScheduleChangedV1", op: "public", ...more }) }; };
  if (!asked.on) {
    if (route === undefined) return done();
    const refused = await place.routes.remove(route.routeId);
    if (refused !== undefined) return refuse(refused);
    await dropPublicWebhook(database, place, before.scheduleId, route.routeId);
    return done();
  }
  const provider = asked.provider ?? route?.provider ?? "generic";
  const secretId = hookSecretId(before.scheduleId, provider);
  const switching = route?.provider !== provider;
  const setup = asked.setup !== undefined && provider !== "slack";
  const refusal = asked.setup === undefined ? undefined : setupRefusal(provider, asked.setup.target ?? "");
  if (refusal !== undefined) return refuse(refusal);
  if (provider === "gmail" && switching && !setup) return refuse("Gmail sends only to a watch Connect sets up. Pick the Gmail connection and the Pub/Sub topic.");
  if (provider !== "generic" && !MADE_HERE.has(provider) && switching && asked.secret === undefined && !setup) return refuse(`Paste the signing secret ${NAMES[provider]} shows for this address.`);
  let publicUrl = route?.publicUrl;
  if (route === undefined) {
    const made = await place.routes.create(`${toolWords(before.tool)} webhook`, provider);
    if (typeof made === "string") return refuse(made);
    if (!saveRoute(database, before.scheduleId, made.routeId, made.publicUrl, provider)) { await place.routes.remove(made.routeId); return refuse(CHANGED); }
    publicUrl = made.publicUrl;
  } else if (route.provider !== provider) {
    // Enclavis answers Slack's address check only on an address made for Slack, so moving to or from Slack takes a new address.
    const moved = (route.provider === "slack") !== (provider === "slack") ? await place.routes.create(`${toolWords(before.tool)} webhook`, provider) : undefined;
    if (typeof moved === "string") return refuse(moved);
    // A hook set up for the provider before goes with it.
    if ((route.setupHook !== undefined && !(await dropHook(database, place.credentials, route))) || (moved !== undefined && !movedRoute(database, before.scheduleId, route.routeId, moved.routeId, moved.publicUrl))) {
      if (moved !== undefined) await place.routes.remove(moved.routeId);
      return refuse(CHANGED);
    }
    if (moved !== undefined) { publicUrl = moved.publicUrl; await place.routes.remove(route.routeId); }
    // One provider's secret is never given to another.
    if (route.provider !== "generic") await forgetWebhookSecret(place.credentials, hookSecretId(before.scheduleId, route.provider));
    if (!setRouteProvider(database, before.scheduleId, moved?.routeId ?? route.routeId, provider)) return refuse(CHANGED);
  }
  if (asked.setup !== undefined) {
    const said = await setUpHook(database, place.credentials, before.scheduleId, asked.setup.connection, asked.setup.target ?? "", provider === "slack" ? asked.secret : undefined);
    if (said !== undefined) { projectionChanged(database); return refuse(said); }
    return done({ publicAddress: publicUrl! });
  }
  // A secret made here shows once, for the person to type in at the provider.
  let shown: string | undefined;
  if (asked.secret !== undefined && provider !== "generic") await keepWebhookSecret(place.credentials, secretId, asked.secret);
  else if (MADE_HERE.has(provider) && (switching || await webhookSecret(place.credentials, secretId, undefined) === undefined)) shown = await issueWebhookSecret(place.credentials, secretId);
  return done({ publicAddress: publicUrl!, ...(shown === undefined ? {} : { secret: shown }) });
};

/**
 * Forgets a trigger's public address on this Mac, and asks Enclavis to remove
 * each address but the one already removed; a removed schedule never waits on
 * Enclavis. A hook or address made meanwhile is taken away before the row goes.
 */
export const dropPublicWebhook = async (database: DatabaseSync, place: Place | undefined, scheduleId: string, removed?: string): Promise<void> => {
  let told = removed;
  for (let route = routeOfSchedule(database, scheduleId); route !== undefined; route = routeOfSchedule(database, scheduleId)) {
    // ponytail: a removal Enclavis never heard of leaves its address answering unknown_route until Enclavis drops it.
    if (route.routeId !== told) { told = route.routeId; await place?.routes?.remove(route.routeId).catch(() => undefined); continue; }
    if (place !== undefined && route.setupConnection !== undefined) { await dropHook(database, place.credentials, route); continue; }
    if (dropRoute(database, route)) break;
  }
  if (place !== undefined) await forgetWebhookSecret(place.credentials, hookSecretId(scheduleId, "github"));
};
