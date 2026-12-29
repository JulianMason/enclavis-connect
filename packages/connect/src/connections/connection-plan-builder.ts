import type { DatabaseSync } from "node:sqlite";
import type { ConnectionCommandV1, ConnectionCredentialInputV1, ConnectionCredentialRefV1, EditedClientCredentialsV1, ModelConnectionRulesV1, ModelRoutePolicyV1, ModelRouteTargetV1, ModelWireProfile, OAuthSubscriptionProfile, RedactedConnectionCommandV1 } from "../contracts/types.js";
import { normalizeOAuthAudience, oauthAccountLabel, isClientCredentialsAccountLabel, isOAuthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { normalizeOAuthSubscriptionProfile, oauthSubscriptionDefinition, planOf } from "../internal/credentials/oauth-profile.js";
import { OAUTH_SUBSCRIPTIONS, planSigningIn, type OAuthSubscriptionDefinition } from "../contracts/oauth-subscriptions.js";
import { MODEL_PROVIDERS } from "../contracts/model-providers.js";
import { closedSignIn } from "../internal/trust/trust-settings.js";
import { isBuiltToolsConnection } from "../internal/persistence/built-tool-store.js";
import { listCatalogueModels, listStagedModelConnections } from "../internal/persistence/model-connection-store.js";
import { nextModelRouteGeneration, validateModelRouteDefinition } from "../internal/persistence/model-route-store.js";
import { type ProtocolRegistry } from "../internal/protocols/registry.js";
import { connectEnvironment } from "../internal/lifecycle/connect-environment.js";
import type { AuthorityState, ConnectionDraft, DisconnectDraft } from "./connection-writes.js";
import type { ExecutableIntegrationPackageBindingV1, ExecutableIntegrationRegistrationMap } from "../internal/executable-integrations/registration.js";
import { AGENTCARD_CONTRACT_DIGEST, AGENTCARD_MCP_ENDPOINT } from "../internal/protocols/agentcard.js";
import { fetchesUnpinned, isStdioEnvironment, parseStdioSource, pinStdio, stdioSource, UNPINNED_NOTE } from "../internal/upstream/stdio-source.js";
import { parseConnectionProxy } from "../internal/upstream/outbound-proxy.js";
import { checkedConnectionRules, connectionRulesView } from "../internal/upstream/model-connection-rules.js";
import type { FoundSignIn } from "../internal/credentials/oauth-discovery.js";
import { harnessReference, harnessSignIn, harnessSignInExpired, harnessSignInRefused } from "../internal/credentials/harness-sign-ins.js";
import { borrowedSentence } from "../contracts/harness-sign-in-policy.js";

/** Where a secret goes: the macOS keychain, or the sealed file Connect keeps when it has no Mac window. */
const secretStore = (): string => connectEnvironment.noMacDesktop() ? "the sealed credential file in Connect's data folder" : "the macOS credential store";
const maximumEndpointLength = 2048;
const maximumProviderLength = 64;
const maximumLabelLength = 128;
const immutableTargets = (targets: readonly ModelRouteTargetV1[]): readonly ModelRouteTargetV1[] => Object.freeze(targets.map((target) => Object.freeze({ ...target })));
const immutablePolicy = (policy: ModelRoutePolicyV1): ModelRoutePolicyV1 => Object.freeze({ ...policy, ...(policy.affinity === undefined ? {} : { affinity: Object.freeze({ ...policy.affinity }) }), ...(policy.failover === undefined ? {} : { failover: Object.freeze({ ...policy.failover, statuses: Object.freeze([...policy.failover.statuses]) }) }) });
const connectedTarget = (target: ModelRouteTargetV1, state: AuthorityState, database: DatabaseSync): boolean => {
  const connection = state.models.find((row) => row.connectionId === target.connectionId && row.generation === target.connectionGeneration);
  if (connection === undefined || !connection.enabled || connection.lifecycleState !== "connected") return false;
  return connection.modelKey === target.upstreamModelId || listCatalogueModels(database).some((row) => row.connectionId === target.connectionId && row.connectionGeneration === target.connectionGeneration && row.operationKey === target.upstreamModelId);
};

type ClientCredentialsInput = Extract<ConnectionCredentialInputV1, { readonly kind: "client_credentials" }>;
/** A plan sign in a harness on this Mac holds. The secret stored is only where to read it. */
type BorrowedSignIn = { readonly kind: "harness_sign_in"; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly deliveryAudience?: undefined };
export type PlannedChange =
  | { readonly kind: "add"; readonly draft: ConnectionDraft; readonly credentialKind: "api_key" | "none"; readonly secret: string | undefined; readonly oauth?: FoundSignIn | ClientCredentialsInput | BorrowedSignIn }
  | { readonly kind: "reauthorize"; readonly connectionId: string; readonly generation: number; readonly revision: number; readonly provider: string; readonly profile: OAuthSubscriptionProfile; readonly locator: string; readonly oauth?: FoundSignIn }
  | { readonly kind: "select_model"; readonly connectionId: string; readonly generation: number; readonly revision: number; readonly modelKey: string }
  | { readonly kind: "model_route"; readonly routeId: string; readonly generation: number; readonly label: string; readonly modelId: string; readonly targets: readonly ModelRouteTargetV1[]; readonly policy: ModelRoutePolicyV1 }
  | { readonly kind: "disconnect"; readonly draft: DisconnectDraft }
  /** The proxy one model connection uses: an address, "direct", or undefined to follow the owner's. */
  | { readonly kind: "proxy"; readonly connectionId: string; readonly generation: number; readonly revision: number; readonly proxy: string | undefined }
  /** The owner's rules for one model connection's calls, or undefined to clear them. */
  | { readonly kind: "rules"; readonly connectionId: string; readonly generation: number; readonly revision: number; readonly rules: ModelConnectionRulesV1 | undefined }
  /** The server one OpenAPI source calls: one its description names, or undefined for each operation's first. */
  | { readonly kind: "server"; readonly connectionId: string; readonly generation: number; readonly revision: number; readonly server: string | undefined }
  | { readonly kind: "edit"; readonly draft: ConnectionDraft; readonly connectionId: string; readonly generation: number; readonly revision: number; readonly secret: string | undefined; readonly clientCredentials?: EditedClientCredentialsV1 };

type PlannedCommand = Extract<ConnectionCommandV1, { readonly kind: "add_model" | "add_tool_source" | "add_agentcard" | "select_model" | "disconnect" | "reauthorize" | "configure_model_route" | "edit_connection" }>;
type PlannedOutcome = { readonly change: PlannedChange; readonly command: RedactedConnectionCommandV1; readonly changes: readonly string[] } | { readonly reason: "unsupported_in_c0" | "invalid_command" | "conflict" | "already_connected"; readonly cause?: string; readonly fix?: string } | ClosedPlan;
type ClosedPlan = { readonly reason: "sign_in_unavailable"; readonly cause: string; readonly fix: string };

/** Plans whose provider's terms do not cover a sign in through Connect wait until the owner turns them on. */
const closedPlan = (database: DatabaseSync, plan: OAuthSubscriptionDefinition | undefined): ClosedPlan | undefined => {
  const closed = closedSignIn(database, plan);
  return closed === undefined ? undefined : { reason: "sign_in_unavailable", ...closed };
};

/** Keeps key-shaped input out of configuration and canonicalizes local endpoints. */
const normalizedAddress = (endpoint: string): string | undefined => {
  if (endpoint.length === 0 || endpoint.length > maximumEndpointLength) return undefined;
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { return undefined; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
  if (parsed.protocol === "http:" && !loopback) return undefined;
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return undefined;
  const normalized = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  return normalized.length === 0 || normalized.length > maximumEndpointLength ? undefined : normalized;
};

/**
 * A plan sign in is one connection. A second one for the same plan serves the
 * same models again, so every model would show twice; signing in again on the
 * existing connection is how the owner changes its account.
 */
export const holdsSubscription = (database: DatabaseSync, state: AuthorityState, profile: OAuthSubscriptionProfile | undefined): boolean =>
  profile === "codex_subscription" && [...state.models, ...listStagedModelConnections(database)].some((row) => row.subscriptionProfile === profile);

const decoded = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } };
const carriesSecret = (secret: string | undefined, fields: readonly string[]): boolean =>
  secret !== undefined && secret.length > 0 && fields.some((field) => field.includes(secret) || decoded(field).includes(secret));
const hostOf = (address: string): string | undefined => { try { return new URL(address).host; } catch { return undefined; } };
/** Where the owner signs in and what the grant asks for, so a plan never hides either behind a provider name. */
const signInLines = ({ provider, authorizationEndpoint, scopes }: { readonly provider: string; readonly authorizationEndpoint: string; readonly scopes: readonly string[] }): readonly string[] => [`authorize ${provider} in your system browser, on ${hostOf(authorizationEndpoint) ?? "its sign in page"}`, scopes.length === 0 ? "ask for the access it gives by default" : `ask for ${scopes.join(", ")}`];
const originOf = (address: string): string | undefined => { try { return new URL(address).origin; } catch { return undefined; } };
const defaultModelLabel = (provider: string, endpoint: string): string => (hostOf(endpoint) === undefined ? provider : `${provider} at ${hostOf(endpoint)}`).slice(0, maximumLabelLength);
const defaultSourceLabel = (source: string): string => (hostOf(source) ?? "tool source").slice(0, maximumLabelLength);
const executableBinding = (source: string, registrations: ExecutableIntegrationRegistrationMap | undefined): ExecutableIntegrationPackageBindingV1 | undefined => {
  const registration = registrations?.get(source);
  if (registration?.packageId === undefined || registration.packageRevision === undefined || registration.trustGrantDigest === undefined) return undefined;
  return { packageId: registration.packageId, packageRevision: registration.packageRevision, trustGrantDigest: registration.trustGrantDigest };
};

/** Builds a redacted, authority-bound change; lifecycle ownership stays local-owner. */
export const buildConnectionPlan = async ({ database, protocolRegistry, state, command, secret, executableIntegrations, signIn }: {
  readonly database: DatabaseSync;
  readonly protocolRegistry: ProtocolRegistry;
  readonly state: AuthorityState;
  readonly command: PlannedCommand;
  readonly secret: string | undefined;
  readonly executableIntegrations?: ExecutableIntegrationRegistrationMap;
  /** How a tool source signs in today, read from its address as when it was added. */
  readonly signIn?: FoundSignIn;
}): Promise<PlannedOutcome> => {
  if (command.kind === "reauthorize") {
    // The plan keeps the command without the app details the owner typed.
    const { clientId: _clientId, clientSecret: _clientSecret, ...redacted } = command;
    const source = state.toolSources.find((candidate) => candidate.connectionId === command.connectionId);
    if (source !== undefined) {
      if (signIn === undefined || !isOAuthAccountLabel(source.accountLabel) || isClientCredentialsAccountLabel(source.accountLabel) || source.credentialLocator === undefined) return { reason: "conflict" };
      return { change: { kind: "reauthorize", connectionId: source.connectionId, generation: source.generation, revision: source.revision, provider: signIn.provider, profile: "generic_oauth", locator: source.credentialLocator, oauth: signIn }, command: redacted, changes: [`reauthorize ${source.label}`, "preserve its existing connection, tools and rules", ...signInLines(signIn), "replace its existing grant only after success"] };
    }
    const row = state.models.find((candidate) => candidate.connectionId === command.connectionId);
    if (row === undefined || !isOAuthAccountLabel(row.accountLabel) || row.credentialLocator === undefined) return { reason: "conflict" };
    // Only a retired Claude plan reads as needing a fresh sign in; see model-connection-store.
    if (row.lifecycleState === "verification_required") return { reason: "invalid_command", cause: "Connect no longer signs in to a Claude plan itself.", fix: "Use Sign in with Claude, which signs in through Claude Code." };
    const closed = closedPlan(database, planOf(row));
    if (closed !== undefined) return closed;
    return { change: { kind: "reauthorize", connectionId: row.connectionId, generation: row.generation, revision: row.revision, provider: row.provider, profile: row.subscriptionProfile, locator: row.credentialLocator }, command: redacted, changes: [`reauthorize ${row.label}`, `preserve its existing connection and model selection`, "authorize in your system browser", "replace its existing grant only after success"] };
  }
  if (command.kind === "select_model") {
    const row = state.models.find((candidate) => candidate.connectionId === command.connectionId);
    const modelKey = command.modelKey.trim();
    const advertised = row === undefined ? undefined : listCatalogueModels(database).find((candidate) => candidate.connectionId === row.connectionId && candidate.connectionGeneration === row.generation && candidate.operationKey === modelKey);
    if (row === undefined || row.lifecycleState !== "connected" || !row.enabled || modelKey.length === 0 || modelKey.length > 256 || advertised === undefined) return { reason: "conflict" };
    return {
      change: { kind: "select_model", connectionId: row.connectionId, generation: row.generation, revision: row.revision, modelKey },
      command: { kind: "select_model", connectionId: row.connectionId, modelKey },
      changes: [`use model ${advertised.label}`, `model ID ${modelKey}`, `harnesses will route through ${row.label}`],
    };
  }
  if (command.kind === "configure_model_route") {
    const routeId = command.routeId?.trim();
    const label = command.label.trim();
    const modelId = command.modelId.trim();
    if (routeId === undefined || routeId.length === 0 || routeId.length > 128 || label.length === 0 || label.length > maximumLabelLength || !validateModelRouteDefinition(modelId, command.targets, command.policy) || command.targets.some((target) => !connectedTarget(target, state, database))) return { reason: "invalid_command" };
    const generation = nextModelRouteGeneration(database, routeId, modelId);
    if (generation === undefined) return { reason: "conflict" };
    const targets = immutableTargets(command.targets);
    const policy = immutablePolicy(command.policy);
    return { change: { kind: "model_route", routeId, generation, label, modelId, targets, policy }, command: Object.freeze({ kind: "configure_model_route", routeId, label, modelId, targets, policy }), changes: [`configure model route ${label}`, `${command.policy.strategy} scheduling across ${command.targets.length} target${command.targets.length === 1 ? "" : "s"}`, ...(command.policy.failover === undefined ? [] : [`move to the next target when the upstream answers ${command.policy.failover.statuses.join(", ")}${command.policy.failover.cooldownSeconds === undefined ? "" : ` and rest that target ${command.policy.failover.cooldownSeconds} seconds`}`])] };
  }
  if (command.kind === "edit_connection" && command.server !== undefined) {
    const source = state.toolSources.find((row) => row.connectionId === command.connectionId);
    const server = command.server === null ? undefined : normalizedAddress(command.server.trim());
    if (source?.protocol !== "openapi" || command.server !== null && server === undefined || server === source.server) return { reason: "invalid_command" };
    return {
      change: { kind: "server", connectionId: source.connectionId, generation: source.generation, revision: source.revision, server },
      command: { kind: "edit_connection", connectionId: source.connectionId, server: server ?? null },
      changes: [`change ${source.label} in place`, server === undefined ? "call the first server each operation's description names again" : `call ${server} for each operation whose description names it`, "check its description names that server and your key may go there before saving anything"],
    };
  }
  if (command.kind === "edit_connection" && command.rules !== undefined) {
    const model = state.models.find((row) => row.connectionId === command.connectionId);
    const rules = command.rules === null ? undefined : checkedConnectionRules(command.rules, model?.rules);
    if (model === undefined || command.rules !== null && rules === undefined || command.rules === null && model.rules === undefined) return { reason: "invalid_command" };
    const view = rules === undefined ? undefined : connectionRulesView(rules);
    return {
      change: { kind: "rules", connectionId: model.connectionId, generation: model.generation, revision: model.revision, rules },
      command: { kind: "edit_connection", connectionId: model.connectionId, rules: view ?? null },
      changes: [
        `change ${model.label} in place`,
        view === undefined ? "send its calls with no extra headers or body rules" : `send its calls with ${view.headerNames === undefined ? "no extra headers" : `the headers ${view.headerNames.join(", ")}`} and ${view.payload === undefined ? "no body rules" : `${view.payload.length} body ${view.payload.length === 1 ? "rule" : "rules"}`}`,
        ...(view?.errors === undefined ? [] : [`read ${view.errors.length} kind${view.errors.length === 1 ? "" : "s"} of answer as a failure and try the next target`]),
        ...(view?.quotaFallbackModel === undefined ? [] : [`use ${view.quotaFallbackModel} while a model on it is held for its limits`]),
        ...(view?.concurrency === undefined ? [] : [`let ${view.concurrency.limit} call${view.concurrency.limit === 1 ? "" : "s"} out at once, and let the rest wait up to ${view.concurrency.waitSeconds} second${view.concurrency.waitSeconds === 1 ? "" : "s"} in turn`]),
        "your key, its address and the headers Connect sets stay as they are",
      ],
    };
  }
  if (command.kind === "edit_connection" && command.proxy !== undefined) {
    const model = state.models.find((row) => row.connectionId === command.connectionId);
    const proxy = command.proxy === null ? undefined : parseConnectionProxy(command.proxy.trim());
    if (model === undefined || command.proxy !== null && (proxy === undefined || proxy.length > maximumEndpointLength) || proxy === model.outboundProxy) return { reason: "invalid_command" };
    return {
      change: { kind: "proxy", connectionId: model.connectionId, generation: model.generation, revision: model.revision, proxy },
      command: { kind: "edit_connection", connectionId: model.connectionId, proxy: proxy ?? null },
      changes: [`change ${model.label} in place`, proxy === undefined ? "use the proxy set for all of Connect again" : proxy === "direct" ? "call its provider directly, never through a proxy" : `send its calls, model reads and sign in renewals through ${proxy}`, "check its provider answers that way before saving anything"],
    };
  }
  if (command.kind === "edit_connection") {
    const model = state.models.find((row) => row.connectionId === command.connectionId);
    const source = model === undefined ? state.toolSources.find((row) => row.connectionId === command.connectionId) : undefined;
    const row = model ?? source;
    // A sign in is bound to its address and changes through Sign in again; a program, a package or Built tools has no address to type.
    // A local program keeps its command and may only replace the environment it was imported with.
    const program = source !== undefined && parseStdioSource(source.source) !== undefined;
    // A machine to machine sign in has no browser step, so its client ID and secret change here like a key.
    const machine = source !== undefined && isClientCredentialsAccountLabel(source.accountLabel);
    const clientCredentials = command.credential?.kind === "client_credentials" ? command.credential : undefined;
    if (clientCredentials !== undefined && (!machine || clientCredentials.deliveryAudience !== undefined) || machine && secret !== undefined) return { reason: "invalid_command" };
    if (row === undefined || isOAuthAccountLabel(row.accountLabel) && !machine || source !== undefined && (source.protocol === "executable" || isBuiltToolsConnection(source) || source.source === AGENTCARD_MCP_ENDPOINT) || program && (command.address !== undefined || !isStdioEnvironment(secret))) return { reason: "invalid_command" };
    const before = model?.endpoint ?? source!.source;
    const address = command.address === undefined ? before : normalizedAddress(command.address.trim());
    if (address === undefined || secret !== undefined && row.credentialKind !== "api_key" || address === before && secret === undefined && clientCredentials === undefined || carriesSecret(secret ?? clientCredentials?.clientSecret, [address, command.address ?? "", clientCredentials?.tokenEndpoint ?? "", clientCredentials?.clientId ?? ""])) return { reason: "invalid_command" };
    // A saved key or sign in was given to one site. A new path on that site keeps it; a new site gets only a key typed for it.
    if (row.credentialKind === "api_key" && originOf(address) !== originOf(before) && secret === undefined && clientCredentials?.clientSecret === undefined) return { reason: "invalid_command", cause: `The saved ${machine ? "client secret" : "key"} was given to ${hostOf(before) ?? "the old address"}, not ${hostOf(address) ?? "the new address"}.`, fix: `Type the ${machine ? "client ID and secret" : "API key"} for the new address with it.` };
    const draft: ConnectionDraft | undefined = model !== undefined
      ? { kind: "add_model", provider: model.provider, endpoint: address, label: model.label, ...(model.modelKey === undefined ? {} : { modelKey: model.modelKey }), wireProfile: model.wireProfile }
      : source !== undefined && source.protocol !== "executable" ? { kind: "add_tool_source", protocol: source.protocol, source: address, label: source.label } : undefined;
    if (draft === undefined) return { reason: "invalid_command" };
    return {
      change: { kind: "edit", draft, connectionId: row.connectionId, generation: row.generation, revision: row.revision, secret, ...(clientCredentials === undefined ? {} : { clientCredentials }) },
      command: { kind: "edit_connection", connectionId: row.connectionId, ...(address === before ? {} : { address }), ...(secret === undefined ? {} : { credential: { kind: "api_key" as const } }), ...(clientCredentials === undefined ? {} : { credential: { kind: "client_credentials" as const } }) },
      changes: [`change ${row.label} in place`, ...(address === before ? [] : [`${model ? "endpoint" : "address"} ${address}`]), ...(secret === undefined ? [] : [`replace its ${program ? "environment" : "API key"} in ${secretStore()}`]), ...(clientCredentials === undefined ? [] : [`fetch a token from ${hostOf(clientCredentials.tokenEndpoint) ?? "the token address"} with the new client ID and ${clientCredentials.clientSecret === undefined ? "the saved secret" : "secret"}`, `replace them in ${secretStore()}`]), "keep its history, tools and rules", "check the new details answer before saving anything"],
    };
  }
  if (command.kind === "disconnect") {
    const model = state.models.find((row) => row.connectionId === command.connectionId);
    const source = state.toolSources.find((row) => row.connectionId === command.connectionId);
    const draft: DisconnectDraft | undefined = model !== undefined ? { kind: "model", row: model } : source !== undefined ? { kind: "tool_source", row: source } : undefined;
    /* Built tools is where Connect files the tools the owner made live. It goes when they retire the last one, never on its own. */
    if (draft === undefined || source !== undefined && isBuiltToolsConnection(source)) return { reason: "invalid_command" };
    const held = draft.row.credentialKind === "api_key" ? `remove its API key from ${secretStore()}` : "no credential was stored";
    return {
      change: { kind: "disconnect", draft }, command: { kind: "disconnect", connectionId: command.connectionId },
      changes: draft.kind === "model" ? [`disconnect ${draft.row.label}`, `endpoint ${draft.row.endpoint}`, held, "your harnesses stop seeing the models it serves"] : [`disconnect ${draft.row.label}`, `address ${draft.row.source}`, held, "your harnesses stop seeing the tools it offers"],
    };
  }
  // Owner preparation resolves a detected sign in first, so one reaching here was never resolved.
  if (command.credential.kind === "detect") return { reason: "invalid_command" };
  if (command.kind === "add_model" && command.credential.kind === "harness_sign_in") {
    const refused = harnessSignInRefused(command.credential.source);
    if (refused !== undefined) return { reason: "invalid_command", cause: refused };
    const found = harnessSignIn(command.credential.source);
    const plan = Object.values(OAUTH_SUBSCRIPTIONS).find((candidate) => candidate.modelEndpoint === found?.endpoint);
    if (found === undefined || plan === undefined) return { reason: "invalid_command", cause: "No harness on this Mac holds that sign in now.", fix: "Sign in properly instead." };
    if (harnessSignInExpired(found.source)) return { reason: "invalid_command", cause: borrowedSentence(found.harness, "expired") };
    const label = (command.label ?? found.plan).trim();
    if (command.provider.trim() !== found.provider || normalizedAddress(command.endpoint.trim()) !== found.endpoint || label.length === 0 || label.length > maximumLabelLength) return { reason: "invalid_command" };
    if (holdsSubscription(database, state, found.profile)) return { reason: "already_connected" };
    const closed = closedPlan(database, plan);
    if (closed !== undefined) return closed;
    const draft = { kind: "add_model" as const, provider: found.provider, endpoint: found.endpoint, label, ...(plan.wireProfile === undefined ? {} : { wireProfile: plan.wireProfile }) };
    return {
      change: { kind: "add", draft, credentialKind: "api_key", secret: harnessReference(found.source), oauth: { kind: "harness_sign_in", subscriptionProfile: found.profile } },
      command: { ...draft, credential: { kind: "oauth", provider: found.provider, subscriptionProfile: found.profile } },
      changes: [`add model connection ${label}`, `use the ${found.plan} sign in ${found.harness} holds on this Mac, read where ${found.harness} keeps it at each call`, `keep only where it is in ${secretStore()}, never a copy`, ...(found.keychain ? ["macOS may ask once to let Connect read it"] : []), "check the endpoint answers before saving anything"],
    };
  }
  if (command.kind === "add_model") {
    const provider = command.provider.trim();
    const endpoint = normalizedAddress(command.endpoint.trim());
    if (provider.length === 0 || provider.length > maximumProviderLength || endpoint === undefined) return { reason: "invalid_command" };
    const label = (command.label ?? defaultModelLabel(provider, endpoint)).trim();
    const modelKey = command.modelKey?.trim();
    const signInPlan = command.credential.kind === "oauth" ? planSigningIn(command.credential.tokenEndpoint, command.credential.clientId) : undefined;
    // A plan that speaks one dialect is added in it, whatever the caller named.
    const wireProfile: ModelWireProfile = signInPlan?.wireProfile ?? command.wireProfile ?? MODEL_PROVIDERS.find((entry) => entry.endpoint === endpoint)?.wireProfile ?? "openai_compatible";
    const profile: OAuthSubscriptionProfile | undefined = command.credential.kind === "oauth" ? normalizeOAuthSubscriptionProfile(command.credential.subscriptionProfile) : undefined;
    const subscription = profile === undefined ? undefined : oauthSubscriptionDefinition(profile);
    if (label.length === 0 || label.length > maximumLabelLength || modelKey !== undefined && (modelKey.length === 0 || modelKey.length > 256) || carriesSecret(secret, [provider, endpoint, label, modelKey ?? "", command.endpoint]) || command.credential.kind === "agentcard_user_token" || command.credential.kind === "harness_sign_in" || command.credential.kind === "client_credentials" && (command.credential.deliveryAudience !== undefined || carriesSecret(command.credential.clientSecret, [provider, endpoint, label, command.credential.tokenEndpoint, command.credential.clientId, ...command.credential.scopes])) || command.credential.kind === "oauth" && (command.credential.deliveryAudience !== undefined || profile === undefined || (subscription !== undefined && (provider !== subscription.provider || endpoint !== subscription.modelEndpoint || command.credential.authorizationEndpoint !== subscription.authorizationEndpoint || command.credential.tokenEndpoint !== subscription.tokenEndpoint || command.credential.clientId !== subscription.publicClientId)))) return { reason: "invalid_command" };
    if (holdsSubscription(database, state, profile)) return { reason: "already_connected" };
    const closed = closedPlan(database, signInPlan);
    if (closed !== undefined) return closed;
    return {
      change: { kind: "add", draft: { kind: "add_model", provider, endpoint, label, ...(modelKey === undefined ? {} : { modelKey }), ...(wireProfile === "openai_compatible" ? {} : { wireProfile }) }, credentialKind: command.credential.kind === "oauth" || command.credential.kind === "client_credentials" ? "api_key" : command.credential.kind, secret, ...(command.credential.kind === "oauth" ? { oauth: { ...command.credential, subscriptionProfile: profile! } } : command.credential.kind === "client_credentials" ? { oauth: command.credential } : {}) },
      command: { kind: "add_model", provider, endpoint, label, ...(modelKey === undefined ? {} : { modelKey }), ...(wireProfile === "openai_compatible" ? {} : { wireProfile }), credential: command.credential.kind === "oauth" ? { kind: "oauth", provider: command.credential.provider, subscriptionProfile: profile! } : command.credential.kind === "client_credentials" ? { kind: "oauth", provider: hostOf(command.credential.tokenEndpoint) ?? "token address", subscriptionProfile: "generic_oauth" } : { kind: command.credential.kind as "api_key" | "none" } },
      changes: [`add model connection ${label}`, `provider ${provider}`, `endpoint ${endpoint}`, ...(command.credential.kind === "oauth" ? signInLines(command.credential) : [command.credential.kind === "api_key" ? `store one API key in ${secretStore()}` : command.credential.kind === "client_credentials" ? `fetch a token from ${hostOf(command.credential.tokenEndpoint) ?? "the token address"} with your ${command.credential.clientAuthentication === "jwt_bearer" ? "service account key" : "client ID and secret"}, and keep it in ${secretStore()}` : "no credential is stored"]), "check the endpoint answers before saving anything"],
    };
  }
  if (command.kind === "add_agentcard") {
    const label = (command.label ?? "AgentCard Wallet").trim();
    if (label.length === 0 || label.length > maximumLabelLength || carriesSecret(command.credential.value, [label])) return { reason: "invalid_command" };
    if (!protocolRegistry.supports("mcp")) return { reason: "unsupported_in_c0" };
    return {
      change: {
        kind: "add",
        draft: { kind: "add_tool_source", protocol: "mcp", source: AGENTCARD_MCP_ENDPOINT, label },
        credentialKind: "api_key",
        secret: command.credential.value,
      },
      command: { kind: "add_agentcard", label, credential: { kind: "agentcard_user_token" }, providerContractDigest: AGENTCARD_CONTRACT_DIGEST, purchaseStatus: "setup_required" },
      changes: [
        `connect personal AgentCard wallet ${label}`,
        `endpoint ${AGENTCARD_MCP_ENDPOINT}`,
        `store one personal connection token in ${secretStore()}`,
        "verify the returned user toolset includes buy; organization credentials are refused",
        "make normalized AgentCard tools available only through a deliberately enabled Financial Toolkit",
        "live purchases require your own AgentCard user connection and sandbox or production account",
      ],
    };
  }
  if (!protocolRegistry.supports(command.protocol)) return { reason: "unsupported_in_c0" };
  const given = command.protocol === "mcp" ? parseStdioSource(command.source.trim()) : undefined;
  // A local program is pinned as it is on this Mac now, with the script it runs, as an import pins it. A digest that does not match is refused.
  const stdio = given === undefined ? undefined : await pinStdio(given.command, given.args);
  if (given !== undefined && stdio === undefined) return { reason: "invalid_command", cause: "Connect could not find its program on this Mac.", fix: "Install the program, then add it again." };
  if (given !== undefined && (stdio!.sha256 !== given.sha256 || given.script !== undefined && (stdio!.script?.arg !== given.script.arg || stdio!.script.sha256 !== given.script.sha256))) return { reason: "invalid_command", cause: "The program on this Mac is not the one you checked.", fix: "Check the program again, then add it again." };
  const source = command.protocol === "executable" ? command.source.trim() : stdio !== undefined ? stdioSource(stdio) : normalizedAddress(command.source.trim());
  if (source === undefined) return { reason: "invalid_command" };
  const label = (command.label ?? defaultSourceLabel(source)).trim();
  if (label.length === 0 || label.length > maximumLabelLength || carriesSecret(secret, [source, label, command.source])) return { reason: "invalid_command" };
  const deliveryAudience = command.credential.kind === "oauth" || command.credential.kind === "client_credentials" ? normalizeOAuthAudience(command.credential.deliveryAudience) : undefined;
  // A machine to machine sign in reaches a tool source over http: MCP by address, OpenAPI or GraphQL.
  const client = command.credential.kind === "client_credentials" ? command.credential : undefined;
  if (client !== undefined && (!["mcp", "openapi", "graphql"].includes(command.protocol) || stdio !== undefined || client.deliveryAudience !== undefined && deliveryAudience === undefined || carriesSecret(client.clientSecret, [source, label, command.source, client.tokenEndpoint, client.clientId, client.audience ?? "", ...client.scopes]))) return { reason: "invalid_command" };
  // AgentCard is a user-token surface. OAuth discovery and organization
  // credentials are not valid admission paths for this exact endpoint.
  if (source === AGENTCARD_MCP_ENDPOINT || command.credential.kind === "agentcard_user_token" || command.credential.kind === "harness_sign_in") return { reason: "invalid_command" };
  const profile: OAuthSubscriptionProfile | undefined = command.credential.kind === "oauth" ? normalizeOAuthSubscriptionProfile(command.credential.subscriptionProfile) : undefined;
  if (command.credential.kind === "oauth" && (command.credential.deliveryAudience !== undefined && deliveryAudience === undefined || oauthAccountLabel(deliveryAudience) === undefined || profile === undefined || profile !== "generic_oauth")) return { reason: "invalid_command" };
  const packageBinding = command.protocol === "executable" ? executableBinding(source, executableIntegrations) : undefined;
  if (command.protocol === "executable" && packageBinding === undefined) return { reason: "conflict" };
  const credential = command.credential.kind === "oauth" ? { ...command.credential, subscriptionProfile: profile! } : command.credential;
  const signedIn = credential.kind === "oauth" || credential.kind === "client_credentials";
  const ref: ConnectionCredentialRefV1 = credential.kind === "oauth" ? { kind: "oauth", provider: credential.provider, ...(deliveryAudience === undefined ? {} : { deliveryAudience }), subscriptionProfile: profile! }
    : credential.kind === "client_credentials" ? { kind: "oauth", provider: hostOf(credential.tokenEndpoint) ?? "token address", ...(deliveryAudience === undefined ? {} : { deliveryAudience }), subscriptionProfile: "generic_oauth" }
      : { kind: credential.kind as "api_key" | "none" };
  const draft: ConnectionDraft = command.protocol === "executable"
    ? { kind: "add_tool_source", protocol: "executable", source, label, packageBinding: packageBinding! }
    : { kind: "add_tool_source", protocol: command.protocol, source, label };
  return {
    change: { kind: "add", draft, credentialKind: signedIn ? "api_key" : credential.kind, secret, ...(signedIn ? { oauth: credential } : {}) },
    command: command.protocol === "executable"
      ? { kind: "add_tool_source", protocol: "executable", source, label, credential: ref, packageBinding: packageBinding! }
      : { kind: "add_tool_source", protocol: command.protocol, source, label, credential: ref },
    changes: [`add tool source ${label}`, `address ${source}`, ...(command.credential.kind === "oauth" ? signInLines(command.credential) : [command.credential.kind === "api_key" ? `store one API key in ${secretStore()}` : client !== undefined ? `fetch a token from ${hostOf(client.tokenEndpoint) ?? "the token address"} with your client ID and secret, and keep both in ${secretStore()}` : "no credential is stored"]), ...(deliveryAudience === undefined ? [] : [`send the OAuth grant only to ${deliveryAudience}`]), ...(stdio !== undefined && fetchesUnpinned(stdio.command, stdio.args) ? [UNPINNED_NOTE] : []), "read the list of tools the source offers before saving anything"],
  };
};
