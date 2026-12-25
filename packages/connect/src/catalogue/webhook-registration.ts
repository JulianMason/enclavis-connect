import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { readConnectionSecret } from "../internal/credentials/connection-secret.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { allRoutes, CLEARED, moveSetup, routeOfSchedule, setupHeld, type WebhookRoute } from "../internal/persistence/webhook-route-store.js";
import { sendOutbound } from "../internal/upstream/http-request.js";
import type { WebhookProvider } from "./webhook-signatures.js";
import { forgetWebhookSecret, hookSecretId, keepWebhookSecret, webhookSecret } from "./webhook-trigger.js";

/*
 * Setting up a trigger's hook at the provider with the person's own connection:
 * Connect asks the provider to send to the trigger's public address, keeps the
 * signing secret in the Keychain, takes the hook away when the address goes,
 * and checks now and then that the provider still has it.
 */
export const NAMES: Readonly<Record<WebhookProvider, string>> = { generic: "", github: "GitHub", linear: "Linear", stripe: "Stripe", slack: "Slack", google: "Google", gmail: "Gmail", microsoft: "Microsoft" };
const API: Readonly<Record<string, string>> = { github: "https://api.github.com", linear: "https://api.linear.app", stripe: "https://api.stripe.com", slack: "https://slack.com", google: "https://www.googleapis.com", gmail: "https://gmail.googleapis.com", microsoft: "https://graph.microsoft.com" };
/* Slack, Google, Gmail and Microsoft are signed in to through Enclavis's own app there. Until the owner gives that app's client, no hook can be set up at any of them. */
const SIGN_IN_CLIENT: Readonly<Record<string, string>> = { slack: "ENCLAVIS_CONNECT_SLACK_CLIENT_ID", google: "ENCLAVIS_CONNECT_GOOGLE_CLIENT_ID", gmail: "ENCLAVIS_CONNECT_GOOGLE_CLIENT_ID", microsoft: "ENCLAVIS_CONNECT_MICROSOFT_CLIENT_ID" };
export const WAITING = "Waiting for sign in setup";
export const CHANGED = "This trigger changed while Connect set up its hook. Look again.";
/** Providers whose sign in setup the owner has not given yet. */
export const setupWaiting = (): WebhookProvider[] => (["slack", "google", "gmail", "microsoft"] as const).filter((provider) => !process.env[SIGN_IN_CLIENT[provider]!]);
const DAY_MS = 86_400_000;
const CHECK_MS = 3_600_000;
const TRIES = 14;
const later = (tries: number): number => Math.min(5_000 * 2 ** tries, CHECK_MS);

type Answer = { readonly status: number; readonly json: any; readonly retryAfter?: string };
// ponytail: an address given in the environment is used only on this Mac's loopback, for a stand in (http, or https with its own certificate). A real provider's fixed host is checked as public on a direct call, and goes through the owner's proxy as the proxy resolves it, like a host the owner named.
export const apiOf = (provider: WebhookProvider): { readonly base: string; readonly checked: boolean } => {
  const given = process.env[`ENCLAVIS_CONNECT_PROVIDER_API_${provider.toUpperCase()}`];
  try { const url = new URL(given ?? ""); if ((url.protocol === "http:" || url.protocol === "https:") && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) return { base: url.origin, checked: false }; } catch { /* the real address */ }
  return { base: API[provider]!, checked: true };
};
export const call = async (provider: WebhookProvider, token: string, method: "GET" | "POST" | "DELETE" | "PATCH", path: string, body?: unknown, form = false): Promise<Answer> => {
  const { base, checked } = apiOf(provider);
  const auth = provider === "linear" && token.startsWith("lin_api_") ? token : `Bearer ${token}`;
  const headers: Record<string, string> = { authorization: auth, accept: provider === "github" ? "application/vnd.github+json" : "application/json", "user-agent": "Enclavis-Connect", ...(provider === "github" ? { "x-github-api-version": "2022-11-28" } : {}) };
  if (body !== undefined) headers["content-type"] = form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8";
  const response = await sendOutbound({ url: `${base}${path}`, method, headers, ...(body === undefined ? {} : { body: form ? String(body) : JSON.stringify(body) }), timeoutMs: 10_000, overallTimeoutMs: 15_000, maximumBytes: 1_048_576, ...(checked ? { requireCheckedAddress: "when_direct" as const } : {}) });
  let json: unknown;
  try { json = JSON.parse(response.body); } catch { json = undefined; }
  return { status: response.status, json, retryAfter: response.headers["retry-after"] };
};
const refused = (provider: WebhookProvider, answer: Answer): string => answer.status === 401 || answer.status === 403
  ? `${NAMES[provider]} did not accept the connection's key, or the key cannot manage hooks there.` : `${NAMES[provider]} refused it (answer ${answer.status}).`;
const ok = (answer: Answer): boolean => answer.status >= 200 && answer.status < 300;
const gone = (answer: Answer): boolean => answer.status === 404 || answer.status === 410;
const linearFound = (answer: Answer): boolean => !(answer.json?.errors ?? []).some((error: { message?: unknown }) => /not found/i.test(String(error.message)));

type Made = { readonly hook: string; readonly secret?: string };
type Registrar = {
  /** What the person names at the provider, if anything, and the words for the field. */
  readonly target: RegExp;
  /** previous is the hook this one replaces when Connect makes it again. */
  make(token: string, target: string, url: string, secret: string, previous?: string): Promise<Made | string>;
  drop(token: string, target: string, hook: string): Promise<string | undefined>;
  /** Whether the provider still sends to url; a string when it could not tell. */
  holds(token: string, target: string, hook: string, url: string, now: number): Promise<boolean | string>;
  /** The provider's hooks that send to url, where it can list them; a string when it could not tell. */
  find?(token: string, target: string, url: string): Promise<readonly string[] | string>;
};
const linearQuery = (token: string, query: string, variables: Record<string, unknown>): Promise<Answer> => call("linear", token, "POST", "/graphql", { query, variables });
const LINEAR_EVENTS = ["Issue", "Comment", "Project", "ProjectUpdate", "Cycle", "Document", "IssueLabel", "Reaction"];
const exportSlack = async (token: string, app: string): Promise<{ manifest: any } | string> => {
  const answer = await call("slack", token, "POST", "/api/apps.manifest.export", { app_id: app });
  return ok(answer) && answer.json?.ok === true && typeof answer.json.manifest === "object" ? { manifest: answer.json.manifest } : answer.json?.error === "app_not_found" ? "gone" : refused("slack", answer);
};
const updateSlack = async (token: string, app: string, manifest: unknown): Promise<string | undefined> => {
  const answer = await call("slack", token, "POST", "/api/apps.manifest.update", { app_id: app, manifest: JSON.stringify(manifest) });
  return ok(answer) && answer.json?.ok === true ? undefined : `Slack refused it (${typeof answer.json?.error === "string" ? answer.json.error.slice(0, 80) : `answer ${answer.status}`}).`;
};

const REGISTRARS: Readonly<Partial<Record<WebhookProvider, Registrar>>> = {
  github: {
    target: /^(?!\.\.?\/)[\w.-]{1,100}\/(?!\.\.?$)[\w.-]{1,100}$/,
    make: async (token, target, url, secret) => {
      const answer = await call("github", token, "POST", `/repos/${target}/hooks`, { name: "web", active: true, events: ["*"], config: { url, content_type: "json", secret, insecure_ssl: "0" } });
      return ok(answer) && Number.isSafeInteger(answer.json?.id) ? { hook: String(answer.json.id) } : refused("github", answer);
    },
    drop: async (token, target, hook) => { const answer = await call("github", token, "DELETE", `/repos/${target}/hooks/${hook}`); return ok(answer) || gone(answer) ? undefined : refused("github", answer); },
    holds: async (token, target, hook, url) => { const answer = await call("github", token, "GET", `/repos/${target}/hooks/${hook}`); return ok(answer) ? answer.json?.config?.url === url && answer.json?.active !== false : gone(answer) ? false : refused("github", answer); },
    find: async (token, target, url) => { const answer = await call("github", token, "GET", `/repos/${target}/hooks?per_page=100`); return ok(answer) && Array.isArray(answer.json) ? answer.json.filter((hook: any) => hook?.config?.url === url).map((hook: any) => String(hook.id)) : refused("github", answer); },
  },
  linear: {
    target: /^(?:|[0-9a-f-]{36})$/,
    make: async (token, target, url, secret) => {
      const input = { url, secret, label: "Enclavis Connect", resourceTypes: LINEAR_EVENTS, ...(target === "" ? { allPublicTeams: true } : { teamId: target }) };
      const answer = await linearQuery(token, "mutation Make($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id } } }", { input });
      const made = answer.json?.data?.webhookCreate;
      return ok(answer) && made?.success === true && typeof made.webhook?.id === "string" ? { hook: made.webhook.id } : refused("linear", answer);
    },
    drop: async (token, _target, hook) => {
      const answer = await linearQuery(token, "mutation Drop($id: String!) { webhookDelete(id: $id) { success } }", { id: hook });
      return ok(answer) && (answer.json?.data?.webhookDelete?.success === true || !linearFound(answer)) ? undefined : refused("linear", answer);
    },
    holds: async (token, _target, hook, url) => {
      const answer = await linearQuery(token, "query Hook($id: String!) { webhook(id: $id) { url enabled } }", { id: hook });
      if (!ok(answer)) return refused("linear", answer);
      if (!linearFound(answer)) return false;
      const held = answer.json?.data?.webhook;
      return held === undefined ? refused("linear", answer) : held?.url === url && held?.enabled !== false;
    },
    find: async (token, _target, url) => {
      const answer = await linearQuery(token, "query Hooks { webhooks(first: 100) { nodes { id url } } }", {});
      const nodes = answer.json?.data?.webhooks?.nodes;
      return ok(answer) && Array.isArray(nodes) ? nodes.filter((hook: any) => hook?.url === url).map((hook: any) => String(hook.id)) : refused("linear", answer);
    },
  },
  stripe: {
    target: /^$/,
    make: async (token, _target, url) => {
      const answer = await call("stripe", token, "POST", "/v1/webhook_endpoints", new URLSearchParams([["url", url], ["enabled_events[]", "*"], ["description", "Enclavis Connect"]]), true);
      return ok(answer) && typeof answer.json?.id === "string" && typeof answer.json?.secret === "string" ? { hook: answer.json.id, secret: answer.json.secret } : refused("stripe", answer);
    },
    drop: async (token, _target, hook) => { const answer = await call("stripe", token, "DELETE", `/v1/webhook_endpoints/${encodeURIComponent(hook)}`); return ok(answer) || gone(answer) ? undefined : refused("stripe", answer); },
    holds: async (token, _target, hook, url) => { const answer = await call("stripe", token, "GET", `/v1/webhook_endpoints/${encodeURIComponent(hook)}`); return ok(answer) ? answer.json?.url === url && answer.json?.status === "enabled" : gone(answer) ? false : refused("stripe", answer); },
    find: async (token, _target, url) => { const answer = await call("stripe", token, "GET", "/v1/webhook_endpoints?limit=100"); return ok(answer) && Array.isArray(answer.json?.data) ? answer.json.data.filter((hook: any) => hook?.url === url).map((hook: any) => String(hook.id)) : refused("stripe", answer); },
  },
  // The person's own Slack app, by its app id: its events go to the public address. Slack keeps the signing secret, which the person pastes.
  slack: {
    target: /^A[A-Z0-9]{4,20}$/,
    make: async (token, target, url) => {
      const read = await exportSlack(token, target);
      if (typeof read === "string") return read === "gone" ? "Slack does not know that app." : read;
      const events = read.manifest.settings?.event_subscriptions;
      if (events === undefined) return "Turn on event subscriptions in the Slack app first, so Connect knows which events to ask for.";
      const said = await updateSlack(token, target, { ...read.manifest, settings: { ...read.manifest.settings, event_subscriptions: { ...events, request_url: url } } });
      return said ?? { hook: target };
    },
    drop: async (token, target) => {
      const read = await exportSlack(token, target);
      if (read === "gone") return undefined;
      if (typeof read === "string") return read;
      const { event_subscriptions: _dropped, ...settings } = read.manifest.settings ?? {};
      return updateSlack(token, target, { ...read.manifest, settings });
    },
    holds: async (token, target, _hook, url) => { const read = await exportSlack(token, target); return read === "gone" ? false : typeof read === "string" ? read : read.manifest.settings?.event_subscriptions?.request_url === url; },
  },
  // A watch on one calendar, the primary one when none is named. Google ends a watch after a week, so it is made again a day before.
  google: {
    target: /^(?:|[\w.@-]{1,200})$/,
    make: async (token, target, url, secret) => {
      const answer = await call("google", token, "POST", `/calendar/v3/calendars/${encodeURIComponent(target || "primary")}/events/watch`, { id: randomUUID(), type: "web_hook", address: url, token: secret, params: { ttl: "604800" } });
      const made = answer.json;
      return ok(answer) && typeof made?.id === "string" && typeof made?.resourceId === "string" && /^\d{1,15}$/.test(String(made.expiration)) ? { hook: `${made.id} ${made.resourceId} ${made.expiration}` } : refused("google", answer);
    },
    drop: async (token, _target, hook) => {
      const [id, resourceId] = hook.split(" ");
      const answer = await call("google", token, "POST", "/calendar/v3/channels/stop", { id, resourceId });
      return ok(answer) || gone(answer) ? undefined : refused("google", answer);
    },
    holds: async (_token, _target, hook, _url, now) => Number(hook.split(" ")[2]) - now > DAY_MS,
  },
  /*
   * A watch on the inbox. Gmail tells the owner's Pub/Sub topic, named as the
   * target, and the topic's push subscription sends to the public address. The
   * hook keeps the last history id read and when the watch ends. Gmail ends a
   * watch after a week, so it is made again a day before. A watch made again
   * keeps the last history id read, so mail whose push Enclavis still holds is read too.
   */
  gmail: {
    target: /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/[A-Za-z][\w.~+%-]{2,200}$/,
    make: async (token, target, _url, _secret, previous) => {
      const answer = await call("gmail", token, "POST", "/gmail/v1/users/me/watch", { topicName: target, labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE" });
      const read = previous?.split(" ")[0];
      return ok(answer) && /^\d{1,20}$/.test(String(answer.json?.historyId)) && /^\d{1,15}$/.test(String(answer.json?.expiration)) ? { hook: `${read !== undefined && /^\d{1,20}$/.test(read) ? read : answer.json.historyId} ${answer.json.expiration}` } : refused("gmail", answer);
    },
    // ponytail: Gmail stops every watch of the account at once; a second Gmail trigger on the same account would lose its watch until its own check makes it again.
    drop: async (token) => { const answer = await call("gmail", token, "POST", "/gmail/v1/users/me/stop", {}); return ok(answer) || gone(answer) ? undefined : refused("gmail", answer); },
    holds: async (_token, _target, hook, _url, now) => Number(hook.split(" ")[1]) - now > DAY_MS,
  },
  // A Graph subscription to new mail in the inbox, or to a resource under me/ when one is named. Connect makes it for three days and makes it again a day before it ends.
  microsoft: {
    target: /^(?:|me\/[\w/'(),.-]{1,200})$/,
    make: async (token, target, url, secret) => {
      const answer = await call("microsoft", token, "POST", "/v1.0/subscriptions", { changeType: "created", notificationUrl: url, resource: target || "me/mailFolders('Inbox')/messages", expirationDateTime: new Date(Date.now() + 3 * DAY_MS).toISOString(), clientState: secret });
      const ends = Date.parse(String(answer.json?.expirationDateTime));
      return ok(answer) && typeof answer.json?.id === "string" && /^[\w-]{1,128}$/.test(answer.json.id) && Number.isFinite(ends) ? { hook: `${answer.json.id} ${ends}` } : refused("microsoft", answer);
    },
    drop: async (token, _target, hook) => { const answer = await call("microsoft", token, "DELETE", `/v1.0/subscriptions/${encodeURIComponent(hook.split(" ")[0]!)}`); return ok(answer) || gone(answer) ? undefined : refused("microsoft", answer); },
    holds: async (token, _target, hook, url, now) => {
      if (Number(hook.split(" ")[1]) - now <= DAY_MS) return false;
      const answer = await call("microsoft", token, "GET", `/v1.0/subscriptions/${encodeURIComponent(hook.split(" ")[0]!)}`);
      return ok(answer) ? answer.json?.notificationUrl === url : gone(answer) ? false : refused("microsoft", answer);
    },
    find: async (token, _target, url) => { const answer = await call("microsoft", token, "GET", "/v1.0/subscriptions"); return ok(answer) && Array.isArray(answer.json?.value) ? answer.json.value.filter((hook: any) => hook?.notificationUrl === url).map((hook: any) => String(hook.id)) : refused("microsoft", answer); },
  },
};

const tokenOf = async (database: DatabaseSync, credentials: CredentialStore, connectionId: string): Promise<string> => {
  const connection = listToolConnections(database).find((row) => row.connectionId === connectionId && row.lifecycleState === "connected" && row.enabled);
  const token = connection === undefined ? undefined : await readConnectionSecret(credentials, connection);
  if (token === undefined) throw new Error("The connection picked for this hook is gone, off, or has no key.");
  return token;
};
const reached = async <T>(work: () => Promise<T>, provider: WebhookProvider): Promise<T | string> => {
  try { return await work(); } catch (error) { return error instanceof Error && error.message.startsWith("The connection") ? error.message : `Connect could not reach ${NAMES[provider]}.`; }
};

const drop = (database: DatabaseSync, credentials: CredentialStore, route: WebhookRoute, registrar: Registrar, hook: string): Promise<string | undefined> =>
  reached(async () => registrar.drop(await tokenOf(database, credentials, route.setupConnection!), route.setupTarget ?? "", hook), route.provider);

/* Takes away the hooks the provider sends to the address with that were made but never kept here. A set up that began after the route was read moved it first, so its hook is never taken. */
const sweep = async (database: DatabaseSync, credentials: CredentialStore, route: WebhookRoute, registrar: Registrar): Promise<string | undefined> => {
  if (registrar.find === undefined) return undefined;
  const found = await reached(async () => registrar.find!(await tokenOf(database, credentials, route.setupConnection!), route.setupTarget ?? "", route.publicUrl), route.provider);
  if (typeof found === "string") return found;
  if (!setupHeld(database, route)) return CHANGED;
  for (const hook of found) { const said = await drop(database, credentials, route, registrar, hook); if (said !== undefined) return said; }
  return undefined;
};

/* Makes the hook for the route's address, kept only while the route is as read; a hook it may not keep is taken away again. The secret already held is used again, so calls signed with it keep passing; Stripe gives its own. */
const make = async (database: DatabaseSync, credentials: CredentialStore, route: WebhookRoute, registrar: Registrar, pasted?: string, previous?: string): Promise<string | undefined> => {
  const held = pasted ?? (await webhookSecret(credentials, hookSecretId(route.scheduleId, route.provider), undefined))?.secret;
  if (route.provider === "slack" && held === undefined) return "Paste the signing secret Slack shows for the app.";
  const secret = held ?? randomBytes(32).toString("hex");
  const made = await reached(async () => registrar.make(await tokenOf(database, credentials, route.setupConnection!), route.setupTarget ?? "", route.publicUrl, secret, previous), route.provider);
  if (typeof made === "string") return made;
  if (!setupHeld(database, route) || (await keepWebhookSecret(credentials, hookSecretId(route.scheduleId, route.provider), made.secret ?? secret), !moveSetup(database, route, "register", "registered", { hook: made.hook, said: null, tries: 0, next: Date.now() + CHECK_MS }))) {
    const now = routeOfSchedule(database, route.scheduleId);
    if (now?.setupHook !== made.hook) await drop(database, credentials, route, registrar, made.hook);
    if (now === undefined) await forgetWebhookSecret(credentials, hookSecretId(route.scheduleId, route.provider));
    return CHANGED;
  }
  console.error(JSON.stringify({ event: "webhook_hook_registered", provider: route.provider }));
  return undefined;
};

const MAIL_PAGES = 5;
/**
 * The new inbox mail since the watch's last history id, read from Gmail with
 * the owner's connection, and the history id moved on past it. Empty when
 * nothing new came. A watch Gmail no longer has history for starts again from
 * now and says so, so the tool can look at the inbox itself.
 */
export const gmailNews = async (database: DatabaseSync, credentials: CredentialStore, route: WebhookRoute): Promise<Record<string, unknown>> => {
  const [start, ends] = (route.setupHook ?? "").split(" ");
  if (route.setupConnection === undefined || !/^\d{1,20}$/.test(start ?? "") || ends === undefined) return { messages: [], said: "Connect has no Gmail watch for this trigger, so it read no mail. Set the watch up again." };
  const read = await reached(async () => {
    const token = await tokenOf(database, credentials, route.setupConnection!);
    const messages: { readonly id: string; readonly threadId?: string }[] = [];
    let last = start!; let page: string | undefined;
    // ponytail: five pages of history per call; more than that says more and the tool reads the inbox itself.
    for (let pages = 0; pages < MAIL_PAGES; pages += 1) {
      const answer = await call("gmail", token, "GET", `/gmail/v1/users/me/history?startHistoryId=${start}&historyTypes=messageAdded&labelId=INBOX${page === undefined ? "" : `&pageToken=${encodeURIComponent(page)}`}`);
      if (answer.status === 404) {
        const profile = await call("gmail", token, "GET", "/gmail/v1/users/me/profile");
        return ok(profile) && /^\d{1,20}$/.test(String(profile.json?.historyId)) ? { messages, last: String(profile.json.historyId), said: "Gmail no longer had the history since the last call, so Connect starts again from now. Look in the inbox for mail that came meanwhile." } : refused("gmail", profile);
      }
      if (!ok(answer)) return refused("gmail", answer);
      for (const entry of Array.isArray(answer.json?.history) ? answer.json.history : []) for (const added of Array.isArray(entry?.messagesAdded) ? entry.messagesAdded : []) {
        if (typeof added?.message?.id === "string" && !messages.some((each) => each.id === added.message.id)) messages.push({ id: added.message.id, ...(typeof added.message.threadId === "string" ? { threadId: added.message.threadId } : {}) });
      }
      if (/^\d{1,20}$/.test(String(answer.json?.historyId))) last = String(answer.json.historyId);
      page = typeof answer.json?.nextPageToken === "string" ? answer.json.nextPageToken : undefined;
      if (page === undefined) return { messages, last };
    }
    return { messages, last, said: "More new mail came than Connect lists in one call. Look in the inbox for the rest." };
  }, "gmail");
  // A failed read keeps the history id, so the next push reads this mail too.
  if (typeof read === "string") return { messages: [], said: read };
  // ponytail: two pushes read at once may both name the same mail; the tool keys its work by message id.
  if (read.last !== start) moveSetup(database, route, "check", "registered", { hook: `${read.last} ${ends}` });
  return { messages: read.messages, ...(read.said === undefined ? {} : { said: read.said }) };
};

/** Why a hook cannot be set up for this provider and target, known before anything changes. */
export const setupRefusal = (provider: WebhookProvider, target: string): string | undefined => {
  const registrar = REGISTRARS[provider];
  if (registrar === undefined) return "Pick who signs its calls first.";
  if (setupWaiting().includes(provider)) return `${WAITING}: Enclavis cannot sign in to ${NAMES[provider]} yet.`;
  if (!registrar.target.test(target)) return provider === "github" ? "Name the repository as owner/name." : `Connect cannot read that ${NAMES[provider]} name.`;
  return undefined;
};

/** Sets up the hook at the trigger's provider with the connection picked; a string is why it could not. */
export const setUpHook = async (database: DatabaseSync, credentials: CredentialStore, scheduleId: string, connectionId: string, target: string, pasted?: string): Promise<string | undefined> => {
  const route = routeOfSchedule(database, scheduleId);
  if (route === undefined) return CHANGED;
  const refusal = setupRefusal(route.provider, target);
  if (refusal !== undefined) return refusal;
  const registrar = REGISTRARS[route.provider]!;
  if (route.setupHook !== undefined && !(await dropHook(database, credentials, route))) return CHANGED;
  const cleared = routeOfSchedule(database, scheduleId);
  if (cleared === undefined || cleared.setupHook !== undefined || !moveSetup(database, cleared, "begin", null, { ...CLEARED, connection: connectionId, target: target === "" ? null : target })) return CHANGED;
  const begun = routeOfSchedule(database, scheduleId)!;
  const said = await make(database, credentials, begun, registrar, pasted);
  if (said !== undefined && said !== CHANGED) moveSetup(database, begun, "clear", null, CLEARED);
  return said;
};

/** Takes the hook away at the provider, when it can, and forgets it here; false when the route changed meanwhile. */
export const dropHook = async (database: DatabaseSync, credentials: CredentialStore, route: WebhookRoute): Promise<boolean> => {
  const registrar = REGISTRARS[route.provider];
  if (registrar !== undefined && route.setupHook !== undefined && route.setupConnection !== undefined) {
    // ponytail: a hook the provider would not take away now stays there, sending to an address that answers removed.
    const said = await drop(database, credentials, route, registrar, route.setupHook);
    console.error(JSON.stringify({ event: "webhook_hook_removed", provider: route.provider, ...(said === undefined ? {} : { left: true }) }));
  } else if (registrar !== undefined && route.setupState === "retrying" && route.setupConnection !== undefined) await sweep(database, credentials, route, registrar);
  return moveSetup(database, route, "clear", null, CLEARED);
};

/**
 * Each due hook: a registered one is checked, and one the provider lost or one
 * whose address moved is made again, waiting longer after each failure, from
 * five seconds up to an hour, until it has failed TRIES times.
 */
export const reconcileHooks = async (database: DatabaseSync, credentials: CredentialStore, now = Date.now()): Promise<void> => {
  for (const { scheduleId } of allRoutes(database)) {
    let route = routeOfSchedule(database, scheduleId);
    const registrar = route === undefined ? undefined : REGISTRARS[route.provider];
    if (route === undefined || registrar === undefined || route.setupConnection === undefined || route.setupState === undefined || route.setupState === "failed") continue;
    if (route.setupNextAt !== undefined && Date.parse(route.setupNextAt) > now) continue;
    if (route.setupState === "registered") {
      const holds = await reached(async () => registrar.holds(await tokenOf(database, credentials, route!.setupConnection!), route!.setupTarget ?? "", route!.setupHook!, route!.publicUrl, now), route.provider);
      if (holds === true) { moveSetup(database, route, "check", "registered", { said: null, tries: 0, next: now + CHECK_MS }); continue; }
      if (typeof holds === "string") { moveSetup(database, route, "check", "registered", { said: holds, next: now + later(route.setupTries) }); continue; }
      console.error(JSON.stringify({ event: "webhook_hook_lost", provider: route.provider }));
    }
    let said: string | undefined;
    // ponytail: a remake that fails once retries from Gmail's newest history id; keep the read id apart from the hook if that ever loses mail.
    const previous = route.setupHook;
    if (route.setupHook !== undefined) {
      // The old hook sends to an address that is gone or lost; it is taken away before the new one is made.
      await drop(database, credentials, route, registrar, route.setupHook);
      if (!moveSetup(database, route, "lose", "retrying", { hook: null })) continue;
      route = routeOfSchedule(database, scheduleId)!;
    } else said = await sweep(database, credentials, route, registrar);
    said ??= await make(database, credentials, route, registrar, undefined, previous);
    if (said === undefined || said === CHANGED) continue;
    const tries = route.setupTries + 1;
    moveSetup(database, route, "retry", tries >= TRIES ? "failed" : "retrying", { said, tries, next: tries >= TRIES ? null : now + later(tries) });
  }
};
