import type { ControlStatusV1, EnclavisAccountSnapshotV1, ResourceSummaryV1 } from "../../../../packages/connect/src/contracts/types";

import { agentFace } from "../data/agents";
import { agentHurt, onThisMac } from "../data/agent-state";
import { keychainSaid } from "./keychain";
import { packageBusy, packageOn, packageTrouble } from "./package-truth";
import { hostedStopSays, plain, refusalSays } from "./plain";
import { operationName, plainToolNames, policyFor } from "./tool-words";
import { toolToUse, toolWords, type RunFixV1 } from "../../../../packages/connect/src/contracts/operation-label";
import { BROWSE_BINARY_SHA256S } from "../../../../packages/connect/src/contracts/browser-setup";
import { PLACES } from "../data/places";
import { clock, dayName } from "../data/say";
import { homeForm } from "../ui/FolderPath";
import { SECTIONS } from "../data/sections";
import type { AccountMood } from "../data/enclavis";
import type { Self } from "../data/connect";
import { copyLine, usingLine } from "../data/skill-state";
import type { Copy } from "../data/skill-state";
import type { AccessControl, AccessTarget, Attend, Field, Limit, PackageHarness, Stage, Thing, World } from "../data/types";
import { KEYCHAIN, MAC, THIS_MAC } from "../data/platform";

export interface ProductControlProjection {
  readonly stage: Stage;
  readonly world: World;
  readonly account: EnclavisAccountSnapshotV1;
  readonly self: Self;
  /** MCP apps that wait for the person to allow their sign in, with what a new harness can use. */
  readonly signIns: readonly { readonly requestId: string; readonly agentId: string; readonly name: string; readonly uses: readonly { readonly label: string; readonly access: string }[] }[];
}

const fields = (...items: Field[]): Field[] => items;

const UNKNOWN = "Not known yet";
/** Why a harness on other access rules than the first cannot be picked here. Its tool rows still show. */
export const OWN_RULES = "This harness has a separate access policy. Change it from the harness page.";
export const OWN_CHAT_RULES = "Enclavis chat has its own access rules. Set its tools in its row below.";
type Fact = { readonly status: "available"; readonly value: unknown } | { readonly status: "unavailable" } | undefined;
const factValue = (fact: { readonly status: string; readonly value?: string } | undefined): string | undefined => fact?.status === "available" ? fact.value : undefined;
const factField = (label: string, fact: Fact): Field[] =>
  fact?.status === "available" ? [[label, Array.isArray(fact.value) ? fact.value.join(", ") || "None" : String(fact.value)]] : [];
const credentialText = (method: string | undefined): string => method === undefined ? UNKNOWN : method === "api_key" ? "API key" : method === "agentcard_user_token" ? "AgentCard sign in" : method === "oauth" ? "Signed in with the service" : method === "client_credentials" ? "Client ID and secret" : "None needed";
/* Programs never hold a sealed sign in field: they get a stand in, and Connect puts the real value in only when it calls the service. */
const signInText = (method: string | undefined, fields: readonly { readonly name: string; readonly exposure: string }[] = []): string => {
  const plain = fields.filter((field) => field.exposure === "plain").map((field) => field.name.replaceAll("_", " "));
  const notes = [fields.some((field) => field.exposure === "sealed") ? "sealed" : "", plain.length > 0 ? `${plain.join(", ")} visible to programs` : ""].filter(Boolean);
  return [credentialText(method), ...notes].join(", ");
};
/* A paused schedule in one line; the page Fix opens says the rest. */
const PAUSED: Record<RunFixV1, string> = { scope: "Tool access does not cover it", access_ended: "Its access ended", edit: "Needs an edit", run: "Failed three times" };
const KINDS: Record<string, string> = { mcp: "MCP server", openapi: "OpenAPI", graphql: "GraphQL", discovery: "Found on this Mac", website: "Website", custom: "Custom", executable: `Program on ${THIS_MAC}` };
const kindText = (protocol: string): string => KINDS[protocol] ?? protocol;
const fileName = (path: string): string => path.split("/").filter(Boolean).at(-1) ?? path;
/* A program is stored as its launch line. People know it by the program's
   name, so that is what shows; the full line stays in the details. */
const addressText = (source: string): string => {
  try {
    const launch = JSON.parse(source) as { command?: unknown };
    if (typeof launch.command === "string") return fileName(launch.command);
  } catch { /* an address, not a launch line */ }
  return source.startsWith("/") ? fileName(source) : source;
};
/* Where a package came from, said the way a person would find it again. A
   folder on this Mac is its path with the home folder written as ~, and a
   remote source is its host and path. Neither keeps the address scheme. */
const sourceText = (locator: string): string => {
  let address: URL;
  try { address = new URL(locator); } catch { return addressText(locator); }
  if (address.protocol !== "file:") return `${address.host}${address.pathname === "/" ? "" : address.pathname.replace(/\/$/, "")}`;
  const path = decodeURIComponent(address.pathname).replace(/\/$/, "");
  return homeForm(path);
};
const PACKAGE_STATES: Record<string, string> = { enabled: "Ready", disabled: "Off", installing: "Installing", updating: "Updating", recovery_required: "Needs attention", failed: "Needs attention", uninstalled: "Removed" };
const packageState = (state: string): string => PACKAGE_STATES[state] ?? plain(state).replace(/\.$/, "");
/* "Catching up" is true for a short while only. After that the owner
   is told how long it has been and is offered the restart that checks every part again. */
const stuckAfterMs = 2 * 60_000;
type Product = ControlStatusV1["product"];
const stuck = (product: Product, staleForMs: number): boolean => product.daemon.status === "degraded" && product.daemon.reason === "stale_projection" && staleForMs >= stuckAfterMs;
const daemonSays = (product: Product, staleForMs: number): string | null => product.daemon.status !== "degraded" ? null
  : stuck(product, staleForMs) ? `Part of Connect has not been ready for ${Math.floor(staleForMs / 60_000)} minutes. Restart Connect to check everything again.` : plain(product.daemon.reason);
const selfFromStatus = (status: ControlStatusV1, staleForMs: number): Self => {
  const diagnostics = status.product.daemon.diagnostics;
  const healthy = status.product.daemon.status === "healthy";
  const identity = diagnostics.runtimeIdentity.status === "verified" ? diagnostics.runtimeIdentity.identity : undefined;
  const records = diagnostics.database.status === "ready" ? "Ready" : "Unavailable";
  const credentials = diagnostics.credentialStore.status === "ready" ? "Ready" : "Unavailable";
  const keychain = keychainSaid(diagnostics.credentialStore);
  const connectionNote = diagnostics.inventory.connections ? `${diagnostics.inventory.healthyConnections} of ${diagnostics.inventory.connections} working` : "None yet";
  return {
    health: healthy ? "Ready" : "Needs attention",
    because: daemonSays(status.product, staleForMs),
    version: diagnostics.version,
    ...(identity === undefined ? {} : { build: identity.commit.slice(0, 12) }),
    parts: [
      { name: "Local service", state: "Working", note: "Running" },
      { name: "Records", state: records === "Ready" ? "Working" : "Unavailable", note: records === "Ready" ? `Saved on ${THIS_MAC}` : "Cannot be read" },
      { name: "Credential store", state: credentials === "Ready" ? "Working" : "Unavailable", note: credentials === "Ready" ? `In ${KEYCHAIN}` : keychain?.what ?? "Cannot save to your keychain" },
      { name: "Models", state: status.product.connections.models.every((model) => ["Ready", "Disabled"].includes(modelState(model))) ? "Working" : "Degraded", note: `${diagnostics.inventory.models} ${diagnostics.inventory.models === 1 ? "provider" : "providers"}` },
      { name: "Connections", state: diagnostics.inventory.healthyConnections === diagnostics.inventory.connections ? "Working" : "Degraded", note: connectionNote },
      { name: "Harnesses", state: status.product.agentAccess.status === "degraded" ? "Degraded" : "Working", note: `${diagnostics.inventory.attachedAgents} attached` },
    ],
    rows: [
      ["Local service", `Process ${diagnostics.processId}`],
      ["Started", diagnostics.startedAt],
      ["Version", diagnostics.version],
      ["Records", diagnostics.database.path],
      ["Credential store", credentials === "Ready" ? MAC ? "Keychain found and unlocked" : "Sealed file ready" : keychain ? keychain.todo : "Not checked yet"],
      ["Build", identity === undefined ? "Not checked" : identity.commit],
      ["Harness Orchestration Pane", status.product.workbench.status === "ready" ? `Version ${status.product.workbench.observedVersion ?? "unknown"}` : plain(status.product.workbench.reason)],
    ],
    lastError: null,
    support: diagnostics.supportId,
  };
};
const modelState = (model: ControlStatusV1["product"]["connections"]["models"][number]): string => {
  const health = model.detail?.health;
  if (health === "verification_required" || model.detail?.lastCheckFailed || model.detail?.borrowedFrom?.problem !== undefined) return "Needs attention";
  if (model.detail?.eligibility.status !== undefined && model.detail.eligibility.status !== "eligible") return "Needs attention";
  if (health === "disabled" || !model.enabled) return "Disabled";
  if (health === "staging") return "Connecting";
  if (health === "disconnected") return "Disconnected";
  // Hosted catalogues may supply just an enabled summary. Local connections must confirm eligibility.
  if (!model.detail) return model.authorityId === "enclavis" ? "Ready" : "Needs attention";
  return health === "ready" && model.detail.eligibility.status === "eligible" ? "Ready" : "Needs attention";
};
type ModelConnection = ControlStatusV1["product"]["connections"]["models"][number];
/* A plan sign in is named after the plan, so it wears the plan's own mark. */
const PLANS: Record<string, { word: string; logo: string }> = {
  claude_subscription: { word: "Claude plan", logo: "claude.svg" },
  codex_subscription: { word: "ChatGPT plan", logo: "openai.svg" },
};
const signInWord = (model: ModelConnection): string => {
  const profile = model.detail?.subscriptionProfile;
  if (model.detail?.borrowedFrom !== undefined) return `From ${model.detail.borrowedFrom.harness}`;
  if (profile !== undefined) return PLANS[profile]?.word ?? "Plan";
  return model.detail?.credentialMethod === "none" ? "No sign in needed" : credentialText(model.detail?.credentialMethod);
};
/* The provider in the list of providers this sign in belongs to: the one of
   the same name, or for a plan sign in the provider whose plan it is, so a
   Claude plan is Anthropic and a ChatGPT plan is OpenAI, listed once. */
const placeOf = (model: ModelConnection) => PLACES.find((place) => place.name.toLowerCase() === model.provider.replaceAll("_", " ").toLowerCase())
  ?? (model.detail?.subscriptionProfile === undefined ? undefined : PLACES.find((place) => place.signIn === model.detail?.subscriptionProfile));
const providerFace = (model: ModelConnection): { logo: string } | { mark: string } | Record<string, never> => {
  const place = placeOf(model);
  const logo = place?.logo ?? (model.detail?.subscriptionProfile === undefined ? undefined : PLANS[model.detail.subscriptionProfile]?.logo);
  return logo ? { logo } : place?.mark ? { mark: place.mark } : {};
};
/* The provider's own name, as the list of providers spells it, so a sign in
   to "ollama" and the Ollama in that list are the same thing. A provider id
   that names no provider in that list, such as openai_compatible, is never
   shown: the sign in's own label stands in for it, and its kind goes under. */
const providerName = (model: ModelConnection): string => placeOf(model)?.name ?? (model.provider.includes("_") ? model.label : model.provider);
const PROVIDER_KINDS = new Map([["openai_compatible", "OpenAI compatible"]]);
const addedTime = (model: ModelConnection): number => Date.parse(model.detail?.addedAt ?? "");
const addedOn = (model: ModelConnection): string | undefined => {
  const at = addedTime(model);
  return Number.isNaN(at) ? undefined : dayName(at);
};
/* Two sign ins added the same day are told apart by the minute, and the one
   added last is marked. */
const newest = (list: readonly ModelConnection[]): ModelConnection | undefined =>
  list.filter((item) => !Number.isNaN(addedTime(item))).reduce<ModelConnection | undefined>((best, item) => (best === undefined || addedTime(item) > addedTime(best) ? item : best), undefined);
/** When an app that signs in by itself last did, or Not now while it holds no sign in. */
const signedInWhen = (iso: string | undefined): string => {
  const at = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isNaN(at) ? "Not now" : `${dayName(at)} at ${clock(at)}`;
};
const addedAtTime = (model: ModelConnection): string | undefined => {
  const at = addedTime(model);
  return Number.isNaN(at) ? undefined : `${dayName(at)} at ${new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
};
/* A sign in the provider ended reads as the one thing that mends it. The connection, its tools and its rules stay. */
const signedOut = (source: ControlStatusV1["product"]["connections"]["toolSources"][number]): boolean =>
  source.detail?.lastCheckFailed === "credential_rejected" && source.detail.credentialMethod === "oauth";
const toolState = (source: ControlStatusV1["product"]["connections"]["toolSources"][number]): string => {
  const health = source.detail?.health;
  if (health === "verification_required" && signedOut(source)) return "Sign in again";
  if (health === "verification_required") return "Needs attention";
  if (health === "disabled" || !source.enabled) return "Disabled";
  if (health === "staging") return "Connecting";
  if (health === "disconnected") return "Disconnected";
  return source.detail?.renewalFailed ? "Renewal failed, will retry" : "Ready";
};

const selectorMatches = (rule: AccessControl["toolkit"]["rules"][number], authorityId: "local" | "enclavis", connectionId: string, operationKey: string): boolean => {
  const selector = rule.selector;
  if (selector.authorityId !== undefined && selector.authorityId !== authorityId) return false;
  if (selector.connectionId !== undefined && selector.connectionId !== connectionId) return false;
  if (selector.resourceKind !== undefined && selector.resourceKind !== "tool") return false;
  if (selector.operationKey === undefined) return true;
  return selector.operationKey.kind === "exact" ? selector.operationKey.value === operationKey : operationKey.startsWith(selector.operationKey.value);
};
const actionFor = (toolkit: AccessControl["toolkit"], authorityId: "local" | "enclavis", connectionId: string, operationKey: string): "allow" | "require_approval" | "block" => {
  const rules = toolkit.rules.filter((rule) => selectorMatches(rule, authorityId, connectionId, operationKey));
  // The daemon resolves the most specific selector first, then position and rule id.
  const rank = ({ selector: s }: typeof rules[number]) => s.connectionId && s.operationKey ? s.operationKey.kind === "exact" ? 4 : 3
    : s.connectionId || s.operationKey || s.resourceKind ? 2 : s.authorityId ? 1 : 0;
  const selected = rules.sort((left, right) => rank(left) - rank(right) || left.position - right.position || left.ruleId.localeCompare(right.ruleId)).at(-1);
  return selected?.action ?? toolkit.defaultAction;
};
type Ruled = AccessTarget["actions"][number];
/* A level is read back by the same rule that wrote it, so a saved Read only reads as read only.
   Where more than one level gives the same rules, the narrowest says what the harness can do. */
const asLevel = (limit: Limit, action: Ruled): boolean => action.policy === policyFor(limit, action);
const levelOf = (actions: readonly Ruled[]): Limit | undefined => (["read", "ask", "write"] as const).find((limit) => actions.every((action) => asLevel(limit, action)));
const limitForActions = (actions: readonly Ruled[]): Limit => levelOf(actions)
  ?? (actions.some((action) => action.policy === "allow" && !asLevel("ask", action)) ? "write" : actions.some((action) => action.policy === "require_approval") ? "ask" : "read");
const toolkitFor = (toolkits: ControlStatusV1["product"]["toolkits"]["toolkits"], toolkitId: string | undefined) =>
  toolkits.find((toolkit) => toolkit.lifecycleState === "active" && toolkit.toolkitId === (toolkitId ?? "default"));
const accessToolkit = (toolkit: NonNullable<ReturnType<typeof toolkitFor>>): AccessControl["toolkit"] => ({
  toolkitId: toolkit.toolkitId,
  generation: toolkit.generation,
  slug: toolkit.slug,
  label: toolkit.label,
  defaultAction: toolkit.defaultAction,
  capabilities: toolkit.capabilities,
  rules: toolkit.rules,
});
const targetFor = (source: ControlStatusV1["product"]["connections"]["toolSources"][number], toolkit: AccessControl["toolkit"] | undefined, agentId?: string): AccessTarget => {
  const operations = source.detail?.operations.filter(operation => operation.sourceMinimum !== "block") ?? [];
  const actions = operations.map((operation) => ({
    operationKey: operation.operationKey,
    label: operationName(operation),
    description: operation.description,
    ...(operation.sourceMinimum === "allow" || operation.sourceMinimum === "require_approval" ? { sourceFloor: operation.sourceMinimum } : {}),
    policy: toolkit === undefined ? "block" as const : actionFor(toolkit, source.authorityId, source.connectionId, operation.operationKey),
  }));
  const disabledReason = !source.enabled ? "This connection is turned off. Turn it on in Connections to set its access." : source.detail === undefined ? "Connect is still reading this connection. Wait a moment, then open this again." : operations.length === 0 ? "This connection has no actions a harness can use, so there is nothing to set." : toolkit === undefined ? "This harness has no access rules yet, so they cannot change here. Open the harness page to set them up." : undefined;
  return {
    connectionId: source.connectionId,
    ...(agentId === undefined ? {} : { agentId }),
    authorityId: source.authorityId,
    label: source.label,
    selected: actions.some((action) => action.policy !== "block"),
    limit: limitForActions(actions),
    ...(actions.some((action) => action.policy !== "block") && levelOf(actions) === undefined ? { mixed: true } : {}),
    actions,
    ...(disabledReason === undefined ? {} : { disabledReason }),
    ...(toolkit === undefined ? {} : { toolkit }),
  };
};
const accessForAgent = (item: AgentItem, sources: readonly ToolSourceStatus[], toolkits: Product["toolkits"]["toolkits"], attached: readonly AgentItem[]): AccessControl | undefined => {
  const toolkit = toolkitFor(toolkits, item.toolkitId);
  if (toolkit === undefined) return undefined;
  const sharedWith = attached.filter(other => other.agentId !== item.agentId && (other.toolkitId ?? "default") === toolkit.toolkitId).map(other => other.displayName);
  return { kind: "agent", ownerId: item.agentId, ownerLabel: item.displayName, sharedWith, toolkit: accessToolkit(toolkit), targets: sources.map((source) => targetFor(source, accessToolkit(toolkit))) };
};

const accountMood = (state: ControlStatusV1["product"]["enclavisAccount"]["state"]): AccountMood => {
  switch (state) {
    case "authorizing": return "pending";
    case "ready": return "in";
    case "reauth_required": return "reauth";
    case "unavailable": return "hosted-down";
    default: return "out";
  }
};

/* A model only the catalogue knows about, such as one Enclavis hosts. */
const catalogueModel = (model: ResourceSummaryV1, connection: ModelConnection | undefined): Thing => ({
  id: `${model.address.authorityId}:${model.address.connectionId}:${model.address.connectionGeneration}:${model.address.operationKey}`,
  name: model.label,
  state: connection === undefined ? "Unavailable" : modelState(connection),
  warn: connection === undefined || modelState(connection) === "Needs attention",
  meta: connection === undefined ? model.sourceLabel ?? "Catalogue" : providerName(connection),
  from: connection === undefined ? model.sourceLabel : providerName(connection),
  authority: model.address.authorityId === "enclavis" ? "Enclavis" : undefined,
  offer: null,
  modelControl: { authorityId: model.address.authorityId, connectionId: model.address.connectionId, connectionGeneration: model.address.connectionGeneration, operationKey: model.address.operationKey, enabled: connection?.enabled === true, connectionIds: [] },
  usageControl: { kind: "model", connectionId: model.address.connectionId, operationKey: model.address.operationKey },
  fields: fields(
    ["Provider", connection === undefined ? model.sourceLabel ?? "Unavailable" : providerName(connection)],
    ["Status", connection === undefined ? "Connection unavailable" : modelState(connection)],
  ),
});

/* One row per model a provider lists, however many of its sign ins list it.
   The switch on the row turns the model on or off in each of them, and the
   row is on while any of them still offers it. */
const providerModels = (connections: readonly ModelConnection[]): Thing[] => {
  const byKey = new Map<string, { label: string; lists: { connection: ModelConnection; enabled: boolean }[] }>();
  for (const connection of connections) for (const model of connection.detail?.models ?? []) {
    const entry = byKey.get(model.operationKey) ?? { label: model.label, lists: [] };
    entry.lists.push({ connection, enabled: model.enabled === true });
    byKey.set(model.operationKey, entry);
  }
  return [...byKey].map(([operationKey, { label, lists }]) => {
    const enabled = lists.some((item) => item.enabled);
    const connection = (lists.find((item) => item.enabled && modelState(item.connection) === "Ready") ?? lists.find((item) => item.enabled) ?? lists[0]!).connection;
    const provider = providerName(connection);
    const state = modelState(connection);
    const authorityId = connection.authorityId === "enclavis" ? "enclavis" as const : "local" as const;
    return {
      id: `${authorityId}:${provider}:${operationKey}`,
      name: label,
      /* A model wears the mark of the provider it comes from. */
      icon: "models",
      ...providerFace(connection),
      state: enabled ? state : "Off",
      idle: !enabled,
      warn: enabled && state === "Needs attention",
      meta: provider,
      from: provider,
      authority: authorityId === "enclavis" ? "Enclavis" : undefined,
      offer: null,
      modelControl: { authorityId, connectionId: connection.connectionId, connectionGeneration: connection.generation, operationKey, enabled, connectionIds: lists.map((item) => item.connection.connectionId) },
      usageControl: { kind: "model" as const, connectionId: connection.connectionId, operationKey },
      fields: fields(["Provider", provider]),
    } satisfies Thing;
  });
};

/** The catalogue row a connection's address stands for, read from the
 *  catalogue once it has loaded (data/registry.ts rowAt). */
export type CatalogueRowAt = (address: string) => { name: string; address?: string | null | undefined; dom?: string | undefined; reaches?: string | undefined; mark?: string | undefined; logo?: string | undefined } | undefined;
const catalogueFace = (row: ReturnType<CatalogueRowAt>): Pick<Thing, "mark" | "logo"> =>
  row?.mark ? { mark: row.mark } : row?.logo ? { logo: row.logo } : {};

/* A connection added before its catalogue row was named for the product it
   reaches still carries the brand's name, or a name made from its domain. It
   reads as the catalogue names it now. A name somebody typed stays. */
const catalogueName = (label: string, row: ReturnType<CatalogueRowAt>): string =>
  row !== undefined && (label === row.name || label.toLowerCase() === row.dom?.split(".")[0]) ? row.reaches ?? row.name : label;

type ToolSourceStatus = ControlStatusV1["product"]["connections"]["toolSources"][number];
/* Connect files the tools the owner made live here. It is not something they added, so it cannot be removed, and with no live tool it is not shown. */
const builtTools = (source: ToolSourceStatus): boolean => source.authorityId === "local" && source.protocol === "custom" && source.detail?.source === "connect://built-tools";

/* A key, a client ID and secret, or an address can change in place; a browser sign in, a program or Built tools cannot. */
/* A local program keeps its command; one imported with an environment may replace it. */
const editsOf = (authorityId: string, address: string | undefined, method: string | undefined, other = false, client?: NonNullable<NonNullable<Thing["control"]>["edits"]>["client"]) => authorityId === "local" && address !== undefined && !other && client?.clientAuthentication !== "jwt_bearer" && (method === "api_key" || method === "none" || method === "client_credentials") ? { edits: { address, keyed: method === "api_key", ...(address.startsWith("stdio:") ? { environment: true as const } : {}), ...(method === "client_credentials" ? { clientCredentials: true as const, ...(client === undefined ? {} : { client }) } : {}) } } : {};

const toolSource = (source: ToolSourceStatus, access?: AccessControl, row?: ReturnType<CatalogueRowAt>): Thing => ({
  name: source.label,
  ...catalogueFace(row),
  state: toolState(source),
  warn: toolState(source) === "Needs attention" || toolState(source) === "Sign in again",
  meta: kindText(source.protocol),
  authority: source.authorityId === "enclavis" ? "Enclavis" : undefined,
  ...(source.authorityId === "local" && source.detail?.source.startsWith("stdio:") && Object.values(BROWSE_BINARY_SHA256S).some((sha) => source.detail?.source.includes(sha) === true) ? { browser: true as const } : {}),
  control: { authorityId: source.authorityId, connectionId: source.connectionId, ...(builtTools(source) ? { fixed: true } : {}), ...editsOf(source.authorityId, source.detail?.source, source.detail?.credentialMethod, builtTools(source) || source.protocol === "executable" || source.detail?.source.startsWith("stdio:") && (source.detail.credentialMethod !== "api_key" || Object.values(BROWSE_BINARY_SHA256S).some((sha) => source.detail?.source.includes(sha) === true)), source.detail?.clientCredentials), signsInAgain: source.authorityId === "enclavis" ? source.detail?.credentialMethod === "oauth" || source.detail?.credentialMethod === "agentcard_user_token" : toolState(source) === "Sign in again" || source.detail?.ownClient !== undefined, ...(factValue(source.detail?.identity.lastChecked) ? { lastChecked: factValue(source.detail?.identity.lastChecked) } : {}) },
  usageControl: { kind: "connection", connectionId: source.connectionId },
  what: row?.reaches ?? row?.name ?? source.label,
  ...(row?.address !== undefined && row.address === source.detail?.source ? { listed: row.name } : {}),
  accessControl: access && access.kind === "connection" ? access : undefined,
  ...(source.detail?.operations.every((operation) => operation.sourceMinimum === "allow" || operation.sourceMinimum === "require_approval") ? { acts: [{ name: source.label, acts: source.detail.operations.map((operation) => ({ name: operation.label, rule: operation.sourceMinimum === "allow" ? "Runs" as const : "Asks you first" as const })) }] } : {}),
  fields: fields(
    ["Kind", kindText(source.protocol)],
    ["Address", source.detail === undefined ? UNKNOWN : addressText(source.detail.source)],
    ["Sign in", signInText(source.detail?.credentialMethod, source.detail?.credentialFields)],
    ...factField("Account", source.detail?.identity.account),
    ...factField("Workspace", source.detail?.identity.workspace),
    ...factField("Profile", source.detail?.identity.profile),
    ...factField("Permissions granted", source.detail?.identity.scopes),
    ...(source.detail?.operations.length && source.detail.operations.every((operation) => operation.sourceMinimum === "allow" || operation.sourceMinimum === "require_approval")
      ? [["Actions", source.detail.operations.map(operationName).join(", "), "Manage"] as Field]
      : [["Actions", source.detail === undefined ? UNKNOWN : source.detail.operations.length === 0 ? "None found yet" : source.detail.operations.map(operationName).join(", ")] as Field]),
    ...(access ? [["Harness access", access.targets.length === 0 ? "No harness attached yet" : accessWords(access, "No harness"), "Change"] as Field] : []),
    ...(source.hostedProvider ? [["Provider", "AgentCard"] as Field, ["Setup", "Finish setup to use it"] as Field] : []),
  ),
});

/** Each chosen target by name with the level it was saved at, as the access sheet shows it. */
const accessWords = (access: AccessControl, none: string): string => {
  const chosen = access.targets.filter((target) => target.selected);
  return chosen.length === 0 ? none : chosen.map((target) => `${target.label}: ${target.mixed ? "mixed" : target.limit === "read" ? "read only" : target.limit === "ask" ? "ask first" : "can make changes"}`).join(", ");
};

const agent = (item: ControlStatusV1["product"]["agentAccess"]["agents"][number], workbenchEligible: boolean, access?: AccessControl, paneRefusal?: { cause: string; fix: string; startsInTerminal?: true }, alwaysAllowed: NonNullable<ControlStatusV1["approvalRules"]> = []): Thing => {
  const install = item.installed ? item.supported === false ? "Unsupported" : "Installed" : "Not installed";
  const attached = item.attached ? "Attached" : "Detached";
  const version = item.binaryVersion?.match(/\d+(\.\d+)+/)?.[0];
  const status = item.detecting ? "Checking" : !item.installed ? "Not installed" : item.needsRepair || item.needsDetach ? "Needs attention" : item.configurationPending ? "Setting up" : !item.attached ? "Not attached" : item.updateAvailable ? "Update available" : "Ready";
  return {
    name: item.displayName,
    icon: "agents",
    ...agentFace(item.displayName),
    state: status,
    meta: version ? `Version ${version}` : item.installed ? `On ${THIS_MAC}` : `Not on ${THIS_MAC}`,
    install,
    attach: attached,
    /* An outside MCP app talks to Connect over MCP and has no terminal to put in a pane. */
    pane: item.certified === true && item.supported === true && item.attachmentKind === "certified_agent" ? "certified" : "unavailable",
    fresh: item.updateAvailable,
    drift: item.needsRepair,
    idle: !item.attached,
    warn: agentHurt(status),
    agentControl: {
      agentId: item.agentId, generation: item.generation, ...(item.attachmentId === undefined ? {} : { attachmentId: item.attachmentId }), installed: item.installed, attached: item.attached,
      ...(item.modelAttached === undefined ? {} : { modelAttached: item.modelAttached }),
      ...(item.enclavisModels === undefined ? {} : { enclavisModels: item.enclavisModels }),
      modelCapable: item.modelCapable === true, toolsCapable: item.toolsCapable === true, toolsAttached: item.toolsAttached === true, updateAvailable: item.updateAvailable === true, needsRepair: item.needsRepair === true, ...(item.needsDetach === true ? { needsDetach: true as const } : {}), ...(item.signsIn ? { signsIn: true as const } : {}), supported: item.supported === true, workbenchEligible, ...(item.acquisition === undefined ? {} : { page: item.acquisition.journeyUrl ?? item.acquisition.officialUrl, ...(item.acquisitionAvailable ? { acquire: "connect" as const } : item.acquisition.kind === "vendor_managed_acquisition" ? { acquire: "vendor" as const } : {}) }), ...(paneRefusal === undefined ? {} : { paneRefusal: { cause: paneRefusal.cause, fix: paneRefusal.fix, ...(paneRefusal.startsInTerminal === true ? { startsInTerminal: true as const } : {}) } }), ...(item.repair === undefined ? {} : { repair: { cause: item.repair.cause, fix: item.repair.fix } }), ...(alwaysAllowed.length ? { alwaysAllowed } : {}),
    },
    usageControl: { kind: "agent" as const, agentId: item.agentId },
    accessControl: access && access.kind === "agent" ? access : undefined,
    fields: fields(
      ...(item.signsIn ? [["Signed in", signedInWhen(item.signsIn.at)] as Field] : []),
      ...(item.enclavisModels ? [["Enclavis models", item.enclavisModels === "waiting" ? "Waiting for model access. Check Account for the next step." : "The test after Allow failed, so it cannot run yet. Connect tests again when it next connects to Enclavis."] as Field] : []),
      ...(access ? [["Tool access", accessWords(access, "No connection yet"), "Change"] as Field] : []),
      ...(item.ownTools ? [["Own tools", item.ownTools === "watched" ? "Connect sees its shell, file and web tools." : item.ownTools === "needs_trust" ? "Trust Connect's hooks in Codex with /hooks, so Connect sees its own tools." : "The hook was taken out, so Connect does not see its own tools."] as Field] : []),
    ),
  };
};

type PackageItem = ControlStatusV1["product"]["packages"]["packages"][number];
type AgentItem = ControlStatusV1["product"]["agentAccess"]["agents"][number];
/** Every harness that holds a copy from this package, keeps an edited one a detach left, is attached or needs repair, with what its receipts say it holds.
 *  Whether a harness reads Skills is Connect's word for its installed version, absent while Connect does not know it. */
const harnessesOf = (item: PackageItem, agents: readonly AgentItem[]): PackageHarness[] => agents.flatMap((agent) => {
  const mine = (agent.skillProjections ?? []).filter((projection) => projection.packageId === item.packageId);
  const kept = [...new Set((agent.keptSkillCopies ?? []).filter((copy) => copy.packageId === item.packageId).map((copy) => copy.folder))];
  const copy = mine.some((projection) => projection.managedCopyState === "present" || projection.managedCopyState === "edited") ? "has" as const
    : mine.some((projection) => projection.managedCopyState === "pending" || projection.managedCopyState === "failed") ? "unsettled" as const : "none" as const;
  const also = [...new Set(mine.flatMap((projection) => (projection.alsoSeenBy ?? []).map((reader) => reader.displayName)))];
  /* A harness that reads Skills but needs repair stays on the row, so it can say why it gets none until it is repaired. */
  const mending = agent.needsRepair === true && agent.readsSkills === true;
  return copy !== "none" || agent.attached || mending || kept.length ? [{ agentId: agent.agentId, name: agent.displayName, generation: agent.generation, attached: agent.attached, ...(agent.needsRepair === true ? { needsRepair: true as const } : {}), copy, ...(mine.some((projection) => projection.managedCopyState === "edited") ? { edited: true as const } : {}), ...(agent.readsSkills === undefined ? {} : { readsSkills: agent.readsSkills }), ...(agent.skillRoot === undefined ? {} : { skillRoot: agent.skillRoot }), ...(also.length ? { alsoSeenBy: also } : {}), ...(kept.length ? { kept } : {}) }] : [];
});
/** The program an enabled package runs, or the connection it brings, that Connect can use as a tool when no tool source uses it yet. */
const toolSourceOf = (item: PackageItem, used: ReadonlySet<string>): NonNullable<Thing["packageControl"]>["toolSource"] => {
  if (item.lifecycleState !== "enabled") return undefined;
  for (const entry of item.contributions ?? []) {
    if (entry.kind === "executable_integration" && !used.has(entry.label)) return { protocol: "executable", source: entry.label };
    if (entry.kind === "connection_recipe" && entry.protocol !== undefined && entry.source !== undefined && !used.has(entry.source)) return { protocol: entry.protocol, source: entry.source };
  }
  return undefined;
};
const packageControlOf = (item: PackageItem, agents: readonly AgentItem[], trouble: string | undefined, used: ReadonlySet<string> = new Set()): NonNullable<Thing["packageControl"]> => ({ packageId: item.packageId, revision: item.revision, lifecycleState: item.lifecycleState, desiredState: item.desiredState, ...(item.source === undefined ? {} : { source: { kind: item.source.kind, locator: item.source.locator } }), ...(item.license === undefined ? {} : { license: item.license }), label: item.label, ...(trouble === undefined ? {} : { trouble }), harnesses: harnessesOf(item, agents), ...(toolSourceOf(item, used) === undefined ? {} : { toolSource: toolSourceOf(item, used) }) });
/** The harnesses whose folder holds a copy from this package now, by receipt. */
const copiesIn = (item: PackageItem, agents: readonly AgentItem[], states: readonly string[], contributionId?: string): string[] => agents.filter((agent) => (agent.skillProjections ?? []).some((projection) => projection.packageId === item.packageId && (contributionId === undefined || projection.contributionId === contributionId) && states.includes(projection.managedCopyState))).map((agent) => agent.displayName);
const holdersOf = (item: PackageItem, agents: readonly AgentItem[], contributionId?: string): string[] => copiesIn(item, agents, ["present", "edited"], contributionId);
/** The harnesses whose copy a stopped change left unsettled, so it may or may not be there. */
const unsettledOf = (item: PackageItem, agents: readonly AgentItem[], contributionId?: string): string[] => copiesIn(item, agents, ["pending", "failed"], contributionId);

/* The plain origin the available rows name, never the raw source address. */
const originOf = (item: PackageItem): string | undefined => {
  if (item.source?.kind === "integrations_surface") return "From Integrations.sh";
  const name = item.source?.kind === "generated_descriptor" ? item.publisher?.split("/").pop() : undefined;
  return name ? `From ${name.charAt(0).toUpperCase()}${name.slice(1)}` : item.publisher;
};
const packageRow = (item: PackageItem, agents: readonly AgentItem[], used: ReadonlySet<string>): Thing => {
  const holders = holdersOf(item, agents);
  const on = packageOn(item.lifecycleState, holders);
  const trouble = packageTrouble(item.lifecycleState, item.desiredState, holders, unsettledOf(item, agents));
  const state = trouble ? "Needs attention" : packageBusy(item.lifecycleState) ? packageState(item.lifecycleState) : on ? "Ready" : "Off";
  return {
  name: item.label,
  icon: "packages",
  state,
  meta: trouble ?? (item.withdrawn ? `Withdrawn: ${item.withdrawn.replaceAll("_", " ")}` : undefined) ?? originOf(item) ?? `Version ${item.revision}`,
  on,
  idle: state === "Off",
  warn: trouble !== undefined || item.withdrawn !== undefined || item.lifecycleState === "updating",
  packageControl: packageControlOf(item, agents, trouble, used),
  fields: fields(
    ["Version", String(item.revision)],
    ...(item.publisher ? [["Publisher", item.publisher] as Field] : []),
    ...(item.source && item.source.kind !== "generated_descriptor" ? [["From", sourceText(item.source.locator)] as Field] : []),
    ...(item.license ? [["Licence", item.license] as Field] : []),
    ...(item.contributions ? [["Brings", item.contributions.map((entry) => entry.label).join(", ")] as Field] : []),
    ...(item.requiredConnections ? [["Needs", item.requiredConnections.map((entry) => `${entry.label} (${entry.selectionState === "selected" ? "connected" : "waiting"})`).join(", ")] as Field] : []),
    ...(item.unsupported ? [["Not supported here", item.unsupported.map((entry) => entry.id).join(", ")] as Field] : []),
    ...(item.withdrawn ? [["Withdrawn", `Enclavis took this out of its catalogue. The reason it gave: ${item.withdrawn.replaceAll("_", " ")}. It stays installed until you remove it.`] as Field] : []),
    ["Status", state],
  ),
  };
};

const copyState = (state: NonNullable<ControlStatusV1["product"]["agentAccess"]["agents"][number]["skillProjections"]>[number]["managedCopyState"]): Copy["state"] =>
  state === "present" ? "written" : state === "withdrawn" ? "withdrawn" : state === "edited" ? "edited" : state === "pending" ? "pending" : "failed";

const packageSkillRows = (item: PackageItem, agents: readonly AgentItem[]): Thing[] => (item.contributions ?? []).filter((entry) => entry.kind === "skill").map((entry) => {
  const waiting = (item.requiredConnections ?? []).some((requirement) => requirement.selectionState === "waiting");
  const projections = agents.flatMap((agent) => (agent.skillProjections ?? [])
    .filter((projection) => projection.packageId === item.packageId && projection.packageRevision === item.revision && projection.contributionId === entry.contributionId)
    .map((projection) => ({ agent: agent.displayName, projection })));
  const copies = projections.map(({ agent, projection }): Copy => ({ agent, state: copyState(projection.managedCopyState) }));
  /* An edited copy a detach left on disk is not one of the harness's copies now, but Connect still manages it. */
  const kept = agents.flatMap((agent) => (agent.keptSkillCopies ?? []).filter((copy) => copy.packageId === item.packageId && copy.contributionId === entry.contributionId).map((copy) => [agent.displayName, `Kept on disk with your edit, in ${copy.folder}`] as Field));
  const copiesNeedAttention = copies.some((copy) => copy.state === "edited" || copy.state === "failed");
  const holders = holdersOf(item, agents, entry.contributionId);
  const on = packageOn(item.lifecycleState, holders);
  const trouble = packageTrouble(item.lifecycleState, item.desiredState, holders, unsettledOf(item, agents, entry.contributionId));
  const state = trouble || copiesNeedAttention ? "Needs attention" : packageBusy(item.lifecycleState) ? "Changing now" : !on ? "Off" : waiting ? "Waiting on a connection" : "Enabled";
  return {
    name: entry.label,
    icon: "skills",
    state,
    meta: originOf(item) ?? item.label,
    idle: state === "Off",
    warn: state === "Waiting on a connection" || state === "Needs attention",
    on,
    who: originOf(item) ?? "From package",
    needs: (item.requiredConnections ?? []).map((requirement) => requirement.label),
    copies,
    packageControl: packageControlOf(item, agents, trouble),
    fields: fields(
      ["What it does", entry.description ?? entry.label],
      ["Package", item.label],
      ["Version", String(item.revision)],
      ...(item.source ? [["From", sourceText(item.source.locator)] as Field] : []),
      ...(item.license ? [["Licence", item.license] as Field] : []),
      ["Needs", (item.requiredConnections ?? []).map((requirement) => requirement.label).join(", ") || "Nothing else"],
      ["Files", entry.files.length === 1 ? "1 file" : `${entry.files.length} files`],
      ["Harnesses using it", projections.length === 0 ? "No attached harness can use skills yet" : usingLine(copies)],
      ...copies.map((copy) => [copy.agent, copyLine(copy)] as Field),
      ...kept,
    ),
  };
});

/* Which case it is, read from the last check each connection stored: one by name, several by count. */
const TROUBLE = { ended: ["needs you to sign in again", "need you to sign in again"], key: ["did not accept its key", "did not accept their keys"], quiet: ["is not answering", "are not answering"] } as const;
const troubleSaid = (connections: ControlStatusV1["product"]["connections"]): string => {
  const hurt = [...connections.models, ...connections.toolSources].filter((item) => item.detail?.health === "verification_required" || item.detail?.lastCheckFailed !== undefined)
    .map((item) => ({ label: item.label, said: item.detail?.lastCheckFailed !== "credential_rejected" ? TROUBLE.quiet : item.detail.credentialMethod === "api_key" ? TROUBLE.key : item.detail.credentialMethod === "none" ? TROUBLE.quiet : TROUBLE.ended }));
  if (hurt.length === 0) return "One is not answering";
  if (hurt.length === 1) return `${hurt[0]!.label} ${hurt[0]!.said[0]}`;
  return hurt.every((item) => item.said === hurt[0]!.said) ? `${hurt.length} connections ${hurt[0]!.said[1]}` : `${hurt.length} connections need you`;
};
const attention = (status: ControlStatusV1, staleForMs: number): Attend[] => {
  const product = status.product;
  const items: Attend[] = [];
  const add = (id: string, title: string, body: string, level: Attend["level"], open: string, detail?: string): void => {
    items.push({ id, title, body, level, act: "Open", to: detail ? { open, detail } : { open }, icon: open === "diagnostics" ? "doctor" : open === "account" ? "who" : open });
  };
  for (const ask of status.signIns ?? []) items.push({ id: `sign-in:${ask.requestId}`, title: `${ask.name} asks to sign in`, body: "It waits until you allow or deny it.", level: "Waiting", act: "Open", signInRequestId: ask.requestId, icon: "agents" });
  if (stuck(product, staleForMs)) items.push({ id: "daemon", title: "Connect needs attention", body: daemonSays(product, staleForMs) ?? "", level: "Blocked", act: "Restart", controlAction: "restart_connect" });
  else if (product.daemon.status === "degraded") add("daemon", "Connect needs attention", plain(product.daemon.reason), "Blocked", "diagnostics");
  const keychain = keychainSaid(product.daemon.diagnostics.credentialStore);
  if (keychain) items.push({ id: "keychain", title: keychain.what, body: keychain.todo, level: keychain.blocks ? "Blocked" : "Degraded", self: true, ...(keychain.blocks ? { act: "Try again", controlAction: "check_keychain" as const } : { act: "Open", to: { open: "diagnostics" } }) });
  if (product.connections.status === "degraded") add("connections", "Some connections need attention", troubleSaid(product.connections), "Degraded", "connections");
  // A tool list held back by a connection is said by the connections card, and a stuck one by the restart card.
  const catalogueSaidElsewhere = product.catalogue.status === "degraded" && (product.catalogue.degradation === "source_unavailable" || product.catalogue.degradation === "stale_projection" && stuck(product, staleForMs));
  if (product.catalogue.status === "degraded" && !catalogueSaidElsewhere) add("catalogue", "The model list is out of date", plain(product.catalogue.degradation), "Degraded", "models");
  if (product.agentAccess.status === "degraded") add("agents", "Some harnesses need attention", plain(product.agentAccess.degradation), "Degraded", "agents");
  for (const item of product.agentAccess.agents) if (item.needsDetach === true) { items.push({ id: `agent-detach-${item.agentId}`, title: `A change to ${item.displayName} did not finish`, body: `Detach it, then attach again`, level: "Degraded", act: "Detach", controlAction: "agent_detach", controlAgentId: item.agentId, icon: "agents", ...agentFace(item.displayName) }); }
  // A harness whose own running copy turned Connect off is fixed from Home, with the same Repair its row has.
  for (const item of product.agentAccess.agents) if (item.repair?.reason === "harness_failing") { items.push({ id: `agent-fix-${item.agentId}`, title: `${item.displayName} stopped using Connect`, body: item.repair.cause, level: "Degraded", act: "Fix", controlAction: "agent_repair", controlAgentId: item.agentId, icon: "agents", ...agentFace(item.displayName) }); }
  // A signed out or unanswered account is said once, by accountWorry. One row per waiting change, so the count drops as each one is decided.
  for (const proposal of product.enclavisAccount.roomWake?.proposals ?? []) add(`room-wake-proposal-${proposal.proposalId}`, `${proposal.requestedBy || "A teammate"} proposed a change to ${proposal.projectName}`, proposal.request ? `They asked: ${proposal.request}` : "Waits for your decision", "Waiting", "account");
  // Changes Connect landed on its own are not waiting, except a merge that could only add a branch, until the owner has seen it.
  for (const landing of product.enclavisAccount.roomWake?.landings ?? []) if (landing.fellBack !== undefined && landing.seen !== true && landing.undone === undefined) add(`room-wake-landing-${landing.landingId}`, `A change to ${landing.projectName} was not merged`, "Added as a new branch", "Waiting", "account");
  const refusal = product.enclavisAccount.state === "ready" ? product.enclavisAccount.channel?.refusal : undefined;
  if (refusal) { const says = refusalSays(refusal.code, product.agentAccess.agents.filter((item) => refusal.attachmentIds.includes(item.attachmentId ?? "")).map((item) => item.displayName)); add("enclavis-refused", says.title, says.body, "Degraded", "account"); }
  const stop = product.enclavisAccount.state === "ready" ? product.enclavisAccount.hostedStop : undefined;
  if (stop) { const says = hostedStopSays(stop); add("enclavis-stop", says.title, says.body, "Degraded", "account"); }
  /* On a new install the first useful step comes before the pane: a model, then a harness already on this Mac. */
  const found = product.agentAccess.agents.filter((item) => item.installed && !item.attached);
  if (product.connections.models.length + product.enclavisConnections.models.length === 0) items.push({ id: "first-model", title: "Add a model", body: "Nothing can answer yet", level: "Waiting", act: "Add", to: { open: "models" }, icon: "models" });
  else if (found.length > 0 && !product.agentAccess.agents.some((item) => item.attached && item.attachmentKind !== "enclavis_chat")) items.push({ id: "first-harness", title: found.length === 1 ? `Attach ${found[0]!.displayName}` : "Attach a harness", body: found.length === 1 ? `On ${THIS_MAC}, not attached` : `${found.length} on ${THIS_MAC}, not attached`, level: "Waiting", act: "Attach", to: { open: "agents" }, ...(found.length === 1 ? { icon: "agents", ...agentFace(found[0]!.displayName) } : { icon: "agents" }) });
  if (product.workbench.status === "unavailable" && (product.workbench.reason === "herdr_not_installed" || product.workbench.reason === "herdr_update_available")) {
    const operation = product.workbench.reason === "herdr_not_installed" ? "install" as const : "update" as const;
    items.push({
      id: "workbench-update",
      title: operation === "install" ? "Install the Harness Orchestration Pane" : "A Harness Orchestration Pane update is ready",
      body: operation === "install" ? "Harnesses side by side" : product.workbench.targetVersion ? `Version ${product.workbench.targetVersion}` : "A new version",
      icon: "agents",
      level: "Waiting",
      act: operation === "install" ? "Install" : "Update",
      to: { open: "agents" },
      controlAction: "workbench_update",
      controlOperation: operation,
      ...(product.workbench.targetVersion ? { controlTargetVersion: product.workbench.targetVersion } : {}),
    });
  } else if (product.workbench.status === "unavailable") add("workbench", "The Harness Orchestration Pane cannot open", plain(product.workbench.reason), "Degraded", "diagnostics");
  /* Only the harness that needs Herdr's current setup waits on a repair; the others keep opening in the pane. */
  const repair = product.workbench.status === "ready" ? product.workbench.refusedAgents.find((refusal) => refusal.reason === "herdr_integration_unavailable") : undefined;
  if (repair) items.push({ id: "workbench-repair", title: "Repair the Harness Orchestration Pane", body: repair.cause, level: "Waiting", act: "Repair", to: { open: "agents" }, icon: "agents", controlAction: "workbench_update", controlOperation: "repair" });
  if (product.workbench.status === "ready" && product.workbench.updateAvailable) items.push({ id: "workbench-update", title: "A Harness Orchestration Pane update is ready", body: product.workbench.targetVersion ? `Version ${product.workbench.targetVersion}` : "A new version", level: "Waiting", act: "Update", to: { open: "agents" }, icon: "agents", controlAction: "workbench_update", controlOperation: "update", ...(product.workbench.targetVersion ? { controlTargetVersion: product.workbench.targetVersion } : {}) });
  for (const { planId, planDigest, connectionId, label, state } of product.connections.pendingAuthorizations ?? []) {
    const signedIn = state === "authorized";
    items.push({ id: `authorization-${connectionId}`, title: signedIn ? `${label} is ready to finish` : `${label} is waiting for you to sign in`, body: signedIn ? "Finish the setup" : "Sign in in your browser", level: "Waiting", icon: "models", act: signedIn ? "Finish" : "Open", controlSignIn: { planId, planDigest, connectionId, label } });
  }
  for (const authorization of product.enclavisConnections.pendingAuthorizations ?? []) {
    add(`authorization-${authorization.connectionId}`, `${authorization.label} is waiting for you to sign in`, authorization.state === "authorized" ? "Finishing the setup" : "Sign in in your browser", "Waiting", "connections", authorization.label);
  }
  const built = status.builtToolsWaiting ?? 0;
  if (built > 0) items.push({ id: "built-tools-waiting", title: built === 1 ? "A built tool waits for you" : `${built} built tools wait for you`, body: "Runs once you make it live", level: "Waiting", act: "Review", to: { open: "built" }, icon: "tools" });
  for (const approval of status.pendingApprovals) items.push({ id: `approval-${approval.invocationId}`, title: approval.card ? `${approval.card.harness} asks to use ${toolToUse(approval.card.tool)}` : "A harness is waiting for your approval", body: approval.card ? approval.card.reason ?? approval.card.connection ?? approval.card.sendsTo ?? "Waits for your answer" : plainToolNames(approval.prompt), level: "Waiting", icon: "agents", ...(approval.card ? agentFace(approval.card.harness) : {}), act: "Review", to: { open: "attention" }, controlApproval: { authorityId: approval.authorityId, invocationId: approval.invocationId, continuationId: approval.continuationId, prompt: plainToolNames(approval.prompt), ...(approval.card ? { card: approval.card } : {}) } });
  for (const question of status.questions ?? []) items.push({ id: `question-${question.id}`, title: `${question.harness} asks you a question`, body: question.questions[0]?.question ?? "Waits for your answer", level: "Waiting", icon: "agents", ...agentFace(question.harness), act: "Answer", to: { open: "attention" }, controlQuestion: question });
  for (const [at, schedule] of (status.schedulesNeedingYou ?? []).entries()) {
    const tool = toolWords(schedule.tool);
    // Fix opens where the person can mend it: the harness's Tool access, or the tool with its schedule.
    const harness = schedule.fix === "scope" || schedule.fix === "access_ended" ? product.agentAccess.agents.find((item) => item.agentId === schedule.agentId)?.displayName : undefined;
    items.push({ id: `schedule-${at}-${schedule.tool}`, title: schedule.reason ? `A schedule for ${tool} is paused` : `A schedule for ${tool} waits for you`, body: schedule.reason ? PAUSED[schedule.fix ?? "run"] : "Runs once you turn it on", level: "Waiting", icon: "clock", act: schedule.reason ? "Fix" : "Review", to: harness ? { open: "agents", detail: harness } : { open: "built", detail: schedule.tool } });
  }
  return items;
};

/**
 * Maps only facts carried by ControlStatusV1 into the old canvas shape. It
 * deliberately leaves prototype-only identity, access and history fields out.
 */
export const projectControlStatus = (status: ControlStatusV1, staleForMs = 0, rowAt?: CatalogueRowAt): ProductControlProjection => {
  const product = status.product;
  const world: World = {
    models: { ...SECTIONS.models, marks: [], rows: [] },
    connections: { ...SECTIONS.connections, marks: [] },
    agents: { ...SECTIONS.agents, marks: [] },
    skills: { ...SECTIONS.skills, marks: [] },
    packages: { ...SECTIONS.packages, marks: [] },
    asks: [],
  };
  const models = [...product.connections.models, ...product.enclavisConnections.models];
  const tools = [...product.connections.toolSources, ...product.enclavisConnections.toolSources].filter((source) => !builtTools(source) || (source.detail?.operations.length ?? 0) > 0).map((source) => ({ ...source, label: catalogueName(source.label, source.detail && rowAt?.(source.detail.source)) }));
  /* One provider per name, however many times it was signed in to. Its page
     lists each sign in when there is more than one. */
  const providers = new Map<string, ModelConnection[]>();
  for (const model of models) {
    const providerKey = `${model.authorityId}:${providerName(model)}`;
    providers.set(providerKey, [...providers.get(providerKey) ?? [], model]);
  }
  for (const connections of providers.values()) world.models.rows!.push(...providerModels(connections));
  for (const model of product.catalogue.models) {
    const connection = models.find((candidate) => candidate.authorityId === model.address.authorityId && candidate.connectionId === model.address.connectionId && candidate.generation === model.address.connectionGeneration);
    if (connection?.detail?.models.some((listed) => listed.operationKey === model.address.operationKey)) continue;
    // A catalogue-only operation cannot override an absent local switch or a newer provider list.
    world.models.rows!.push(catalogueModel(model, connection?.authorityId === "enclavis" && !connection.detail ? connection : undefined));
  }
  world.models.marks = [...providers.values()].map((connections) => {
    const first = connections[0]!;
    const states = connections.map(modelState);
    const state = states.find((item) => item !== "Ready") ?? "Ready";
    const ways = [...new Set(connections.map(signInWord))];
    const modelKeys = new Set(connections.flatMap((item) => item.detail?.models.map((model) => model.operationKey) ?? []));
    const modelCount = modelKeys.size || Math.max(0, ...connections.map((item) => item.detail?.modelCount ?? 0));
    const control = (item: ModelConnection) => ({ authorityId: item.authorityId === "enclavis" ? "enclavis" as const : "local" as const, connectionId: item.connectionId, ...editsOf(item.authorityId, item.detail?.endpoint, item.detail?.credentialMethod, item.detail?.subscriptionProfile !== undefined), ...(item.authorityId !== "enclavis" && (item.detail?.subscriptionProfile === "codex_subscription" || item.detail?.subscriptionProfile === "claude_subscription") || item.detail?.borrowedFrom !== undefined ? { signsInAgain: true } : {}), ...(item.detail?.borrowedFrom === undefined ? {} : { borrowed: item.detail.borrowedFrom }), ...(factValue(item.detail?.identity.lastChecked) ? { lastChecked: factValue(item.detail?.identity.lastChecked) } : {}), ...(item.detail?.lastCheckFailed ? { lastCheckFailed: item.detail.lastCheckFailed } : {}) });
    return {
      name: providerName(first),
      ...(connections.length === 1 && first.label !== providerName(first) ? { typed: first.label } : {}),
      ...(placeOf(first) === undefined && PROVIDER_KINDS.has(first.provider) ? { kind: PROVIDER_KINDS.get(first.provider)! } : {}),
      icon: "models",
      ...providerFace(first),
      state,
      ...(state === "Needs attention" ? { warn: true } : state === "Disabled" ? { idle: true } : {}),
      meta: first.authorityId === "enclavis" ? "Your Enclavis account" : `Connected from ${THIS_MAC}`,
      authority: first.authorityId === "enclavis" ? "Enclavis" : undefined,
      ...(connections.length === 1
        ? { control: control(first) }
        : { signIns: connections.map((item, index) => ({ label: item.label, way: signInWord(item), ...(addedAtTime(item) ? { added: addedAtTime(item) } : {}), ...(item === newest(connections) ? { newest: true } : {}), state: states[index]!, control: control(item) })) }),
      usageControl: { kind: "provider" as const, connectionIds: connections.map((item) => item.connectionId) },
      fields: fields(["Signs in with", ways.join(" and ")], ...(connections.length === 1 && addedOn(first) ? [["Added", addedOn(first)!] as Field] : []), ["Models", modelCount.toLocaleString("en-GB"), "Show"]),
    } satisfies Thing;
  });
  // A model-only attachment must add tools on its harness page before it can use a connection.
  const attachedAgents = product.agentAccess.agents.filter((item) => item.attached && item.toolsAttached === true);
  /* Enclavis chat is no harness on this Mac: it is only a row in each connection's Harness access. */
  const harnesses = product.agentAccess.agents.filter((item) => item.attachmentKind !== "enclavis_chat");
  const accessByAgent = new Map(attachedAgents.flatMap((item) => { const access = accessForAgent(item, tools, product.toolkits.toolkits, attachedAgents); return access === undefined ? [] : [[item.agentId, access] as const]; }));
  const accessByConnection = new Map(tools.map((source) => {
    const first = attachedAgents.map((item) => accessByAgent.get(item.agentId)).find((access) => access !== undefined);
    const targets: AccessTarget[] = [];
    for (const item of attachedAgents) {
      const access = accessByAgent.get(item.agentId);
      const target = access?.targets.find((candidate) => candidate.connectionId === source.connectionId && candidate.authorityId === source.authorityId);
      if (target !== undefined && access !== undefined) targets.push({
        ...target,
        agentId: item.agentId,
        label: item.displayName,
        toolkit: access.toolkit,
        ...(target.disabledReason === undefined && first !== undefined && (access.toolkit.toolkitId !== first.toolkit.toolkitId || access.toolkit.generation !== first.toolkit.generation)
          ? { disabledReason: item.attachmentKind === "enclavis_chat" ? OWN_CHAT_RULES : OWN_RULES }
          : {}),
      });
    }
    return [`${source.authorityId}:${source.connectionId}`, first === undefined ? undefined : { kind: "connection" as const, ownerId: source.connectionId, ownerLabel: source.label, toolkit: first.toolkit, targets } satisfies AccessControl] as const;
  }));
  world.connections.marks = tools.map((source) => toolSource(source, accessByConnection.get(`${source.authorityId}:${source.connectionId}`), source.detail && rowAt?.(source.detail.source)));
  const workbenchAgents = product.workbench.status === "ready" ? new Set(product.workbench.compatibleAgentIds) : new Set<string>();
  /* With no pane on this Mac, every harness is refused for the same reason. */
  const workbench = product.workbench;
  const paneRefusals = new Map<string, { readonly cause: string; readonly fix: string; readonly startsInTerminal?: true }>(workbench.status === "ready" ? workbench.refusedAgents.map((refusal) => [refusal.agentId, refusal] as const) : workbench.status === "unavailable" ? product.agentAccess.agents.map((item) => [item.agentId, { cause: plain(workbench.reason), fix: "" }] as const) : []);
  world.agents.rows = harnesses.map((item) => agent(item, workbenchAgents.has(item.agentId), accessByAgent.get(item.agentId), paneRefusals.get(item.agentId), status.approvalRules?.filter((rule) => rule.agentId === item.agentId)));
  world.agents.marks = world.agents.rows.filter(onThisMac);
  const usedSources = new Set(tools.flatMap((source) => source.detail?.source ?? []));
  world.packages.marks = product.packages.packages.filter((item) => item.lifecycleState !== "uninstalled").map((item) => packageRow(item, harnesses, usedSources));
  world.skills.marks = product.packages.packages.filter((item) => item.lifecycleState !== "uninstalled").flatMap((item) => packageSkillRows(item, harnesses));

  const attend = attention(status, staleForMs);
  const keychain = keychainSaid(product.daemon.diagnostics.credentialStore);
  const health = product.daemon.status === "healthy" && keychain === undefined ? "Ready" : "Needs attention";
  const stage: Stage = {
    key: "production",
    title: "Current Connect state",
    health,
    ...(product.daemon.status === "degraded" && product.daemon.reason === "stale_projection" ||
      [product.agentAccess, product.connections, product.enclavisConnections, product.catalogue].some(part => part.status === "degraded" && part.degradation === "stale_projection") ? { stale: true } : {}),
    ...(product.daemon.status === "degraded" ? { because: daemonSays(product, staleForMs) ?? "" } : keychain ? { because: keychain.what } : {}),
    wait: 0,
    attend,
    signed: product.enclavisAccount.state === "ready" || product.enclavisAccount.state === "reauth_required" || product.enclavisAccount.state === "unavailable" ? "in" : product.enclavisAccount.state === "authorizing" ? "pending" : "out",
    account: accountMood(product.enclavisAccount.state),
    ...(product.enclavisAccount.displayName ? { who: product.enclavisAccount.displayName } : {}),
    limited: true,
    still: true,
  };
  const fresh = toolkitFor(product.toolkits.toolkits, undefined);
  /* What a new harness gets, so a sign in request says what Allow gives. */
  const uses = fresh === undefined ? [] : tools.map((source) => targetFor(source, accessToolkit(fresh))).filter((target) => target.selected).map((target) => ({ label: target.label, access: target.mixed ? "Differs by tool" : target.limit === "read" ? "Reads only" : target.limit === "ask" ? "Asks first" : "Can make changes" }));
  return { stage, world, account: product.enclavisAccount, self: selfFromStatus(status, staleForMs), signIns: (status.signIns ?? []).map((ask) => ({ ...ask, uses })) };
};
