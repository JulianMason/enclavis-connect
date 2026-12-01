import type { DatabaseSync } from "node:sqlite";
import type { ScheduleChangeV1, ScheduleV1 } from "../../contracts/built-tool-types.js";
import { toolWords } from "../../contracts/operation-label.js";
import { dropRoute, hookSecretId, routeOfSchedule, saveRoute, setRouteProvider } from "../../catalogue/webhook-public.js";
import { forgetWebhookSecret, issueWebhookSecret, keepWebhookSecret } from "../../catalogue/webhook-trigger.js";
import type { WebhookRoutes } from "../adapters/enclavis/webhook-routes.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import type { CommandResponse } from "./connection-commands.js";

type Place = { readonly credentials: CredentialStore; readonly routes?: WebhookRoutes };
const NAMES = { generic: "", github: "GitHub", linear: "Linear", stripe: "Stripe", slack: "Slack", google: "Google" } as const;
/* GitHub and Google take a secret the person types in; Linear, Stripe and Slack make their own, which the person copies here. */
const MADE_HERE = new Set(["github", "google"]);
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
    await dropPublicWebhook(database, place, before.scheduleId, false);
    return done();
  }
  const provider = asked.provider ?? route?.provider ?? "generic";
  const secretId = hookSecretId(before.scheduleId, provider);
  const switching = route?.provider !== provider;
  if (provider !== "generic" && !MADE_HERE.has(provider) && switching && asked.secret === undefined) return refuse(`Paste the signing secret ${NAMES[provider]} shows for this address.`);
  let publicUrl = route?.publicUrl;
  if (route === undefined) {
    const made = await place.routes.create(`${toolWords(before.tool)} webhook`);
    if (typeof made === "string") return refuse(made);
    saveRoute(database, before.scheduleId, made.routeId, made.publicUrl, provider);
    publicUrl = made.publicUrl;
  } else if (route.provider !== provider) setRouteProvider(database, before.scheduleId, provider);
  // A secret made here shows once, for the person to type in at the provider.
  let shown: string | undefined;
  if (asked.secret !== undefined && provider !== "generic") await keepWebhookSecret(place.credentials, secretId, asked.secret);
  else if (MADE_HERE.has(provider) && switching) shown = await issueWebhookSecret(place.credentials, secretId);
  return done({ publicAddress: publicUrl!, ...(shown === undefined ? {} : { secret: shown }) });
};

/** Forgets a trigger's public address on this Mac, and asks Enclavis to remove it when asked to; a removed schedule never waits on Enclavis. */
export const dropPublicWebhook = async (database: DatabaseSync, place: Place | undefined, scheduleId: string, tellEnclavis: boolean): Promise<void> => {
  const route = routeOfSchedule(database, scheduleId);
  if (route === undefined) return;
  // ponytail: a removal Enclavis never heard of leaves its address answering unknown_route until Enclavis drops it.
  if (tellEnclavis) await place?.routes?.remove(route.routeId).catch(() => undefined);
  dropRoute(database, scheduleId);
  if (place !== undefined) await forgetWebhookSecret(place.credentials, hookSecretId(scheduleId, "github"));
};
