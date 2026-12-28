import type { Connections } from "../../connections/index.js";
import type { AuthorityIdV1, ConnectionCommandV1, ConnectionCredentialInputV1, EditedClientCredentialsV1, ModelConnectionRulesV1, ModelRoutePolicyV1, ModelRouteTargetV1, OAuthAuthorizationParametersV1, ToolProtocolV1 } from "../../contracts/types.js";
import { isOAuthSubscriptionProfile } from "../credentials/oauth-profile.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import { parseModelWireProfile } from "../agents/model-wire-profile.js";
import { AGENTCARD_MCP_ENDPOINT } from "../protocols/agentcard.js";
import { parseModelRouteFailover } from "../persistence/model-route-store.js";
import { OAUTH_SUBSCRIPTIONS } from "../../contracts/oauth-subscriptions.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

/**
 * The one request-to-command boundary.
 *
 * The unix control socket and the loopback browser server both call this, so the
 * two transports cannot drift into two different notions of what a command is.
 * Neither transport ever sees credential material after it is handed over: the
 * plan and the result the caller gets back are the redacted contract objects the
 * owner produced.
 */
export interface CommandResponse {
  readonly status: number;
  readonly body: string;
}

const json = (status: number, value: unknown): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const invalid = (error: string): CommandResponse => json(400, { error });

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const authorizationParameters = (value: unknown): OAuthAuthorizationParametersV1 | undefined => {
  if (value === undefined) return {};
  if (!record(value)) return undefined;
  const reserved = new Set(["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method"]);
  const entries = Object.entries(value);
  if (entries.length > 8 || entries.some(([name, parameter]) => !/^[a-z][a-z0-9_]{0,63}$/.test(name) || reserved.has(name) || !text(parameter) || parameter.length === 0 || parameter.length > 128 || !/^[A-Za-z0-9._~:/ -]+$/.test(parameter))) return undefined;
  return Object.fromEntries(entries) as OAuthAuthorizationParametersV1;
};

/** An app the owner registered: none, or a client ID with an optional secret. Undefined when what was sent is not one. */
const ownApp = (value: Record<string, unknown>): { readonly clientId?: string; readonly clientSecret?: string } | undefined =>
  value.clientId === undefined && value.clientSecret === undefined ? {} : text(value.clientId) && value.clientId.trim().length > 0 && value.clientId.length <= 512 && (value.clientSecret === undefined || text(value.clientSecret) && value.clientSecret.length > 0 && value.clientSecret.length <= 512) ? { clientId: value.clientId.trim(), ...(value.clientSecret === undefined ? {} : { clientSecret: value.clientSecret }) } : undefined;

/** The plan a {kind:"plan"} credential names. Connect starts no Claude plan sign in: Sign in with Claude runs Claude Code's own. */
const namedPlan = (value: Record<string, unknown>) =>
  value.kind === "plan" && text(value.profile) && Object.hasOwn(OAUTH_SUBSCRIPTIONS, value.profile) ? OAUTH_SUBSCRIPTIONS[value.profile as keyof typeof OAUTH_SUBSCRIPTIONS] : undefined;
const signInAt = (address: string): string => { const standIn = connectEnvironment.scratchPlanSignIn(); if (standIn === undefined) return address; const at = new URL(address); return `${standIn}${at.pathname}${at.search}`; };

export const parseConnectionCredential = (value: unknown): ConnectionCredentialInputV1 | undefined => {
  if (!record(value)) return undefined;
  if (value.kind === "none") return { kind: "none" };
  if (value.kind === "plan") {
    // A plan by name: Connect fills the rest from its own table, the same as the full sign in the window sends.
    const plan = namedPlan(value);
    return plan === undefined || Object.keys(value).length !== 2 ? undefined : parseConnectionCredential({ kind: "oauth", provider: plan.provider, subscriptionProfile: plan.profile, authorizationEndpoint: signInAt(plan.authorizationEndpoint), tokenEndpoint: signInAt(plan.tokenEndpoint), clientId: plan.publicClientId, scopes: plan.scopes, authorizationParameters: plan.authorizationParameters, ...(plan.clientSecret === undefined ? {} : { clientSecret: plan.clientSecret }), ...(plan.grant === undefined ? {} : { grant: plan.grant }) });
  }
  if (value.kind === "detect") { const app = ownApp(value); return app === undefined ? undefined : { kind: "detect", ...app }; }
  if (value.kind === "api_key" && text(value.value)) return { kind: "api_key", value: value.value };
  if (value.kind === "agentcard_user_token" && text(value.value)) return { kind: "agentcard_user_token", value: value.value };
  if (value.kind === "oauth" && text(value.provider) && text(value.authorizationEndpoint) && text(value.tokenEndpoint) && text(value.clientId) && (value.clientSecret === undefined || text(value.clientSecret)) && (value.revocationEndpoint === undefined || text(value.revocationEndpoint)) && Array.isArray(value.scopes) && value.scopes.every(text) && (value.deliveryAudience === undefined || text(value.deliveryAudience)) && (value.subscriptionProfile === undefined || isOAuthSubscriptionProfile(value.subscriptionProfile) && value.subscriptionProfile !== "claude_subscription") && (value.grant === undefined || value.grant === "device_code")) {
    const parameters = authorizationParameters(value.authorizationParameters);
    if (parameters === undefined) return undefined;
    const credential: ConnectionCredentialInputV1 = { kind: "oauth", provider: value.provider, authorizationEndpoint: value.authorizationEndpoint, tokenEndpoint: value.tokenEndpoint, clientId: value.clientId, scopes: value.scopes, subscriptionProfile: value.subscriptionProfile === undefined ? "generic_oauth" : value.subscriptionProfile };
    return { ...credential, ...(value.clientSecret === undefined ? {} : { clientSecret: value.clientSecret }), ...(value.revocationEndpoint === undefined ? {} : { revocationEndpoint: value.revocationEndpoint }), ...(value.deliveryAudience === undefined ? {} : { deliveryAudience: value.deliveryAudience }), ...(Object.keys(parameters).length === 0 ? {} : { authorizationParameters: parameters }), ...(value.grant === "device_code" ? { grant: "device_code" as const } : {}) };
  }
  if (value.kind === "harness_sign_in" && text(value.source) && value.source.length <= 64) return { kind: "harness_sign_in", source: value.source };
  if (value.kind === "client_credentials" && text(value.clientSecret)) {
    const client = clientCredentialsOf(value);
    return client === undefined ? undefined : { ...client, clientSecret: value.clientSecret };
  }
  return undefined;
};

/** A client credentials sign in without its secret, which an edit may leave out to keep the saved one. */
const clientCredentialsOf = (value: Record<string, unknown>): EditedClientCredentialsV1 | undefined => value.kind === "client_credentials" && text(value.tokenEndpoint) && text(value.clientId) && Array.isArray(value.scopes) && value.scopes.every(text) && (value.audience === undefined || text(value.audience)) && (value.clientAuthentication === undefined || value.clientAuthentication === "basic" || value.clientAuthentication === "body" || value.clientAuthentication === "jwt_bearer") && (value.deliveryAudience === undefined || text(value.deliveryAudience))
  ? { kind: "client_credentials", tokenEndpoint: value.tokenEndpoint, clientId: value.clientId, scopes: value.scopes, clientAuthentication: value.clientAuthentication ?? "basic", ...(value.audience === undefined ? {} : { audience: value.audience }), ...(value.deliveryAudience === undefined ? {} : { deliveryAudience: value.deliveryAudience }) }
  : undefined;

const toolProtocols: readonly ToolProtocolV1[] = ["mcp", "openapi", "graphql", "discovery", "website", "custom", "executable"];
const routeStrategies = ["direct", "round_robin", "weighted_round_robin", "fill_first"] as const;
const safeInteger = (value: unknown): value is number => Object.prototype.toString.call(value) === "[object Number]" && Number.isSafeInteger(value);
const routeStrategy = (value: unknown): ModelRoutePolicyV1["strategy"] | undefined => routeStrategies.includes(value as typeof routeStrategies[number]) ? value as ModelRoutePolicyV1["strategy"] : undefined;
const routeSubstitution = (value: unknown): ModelRoutePolicyV1["substitution"] | undefined => value === "exact_model" || value === "explicit" ? value : undefined;
const parseRouteTarget = (value: unknown): ModelRouteTargetV1 | undefined => {
  if (!record(value) || !text(value.connectionId) || !safeInteger(value.connectionGeneration) || !text(value.upstreamModelId) || !text(value.label) || value.weight !== undefined && !safeInteger(value.weight) || value.priority !== undefined && !safeInteger(value.priority)) return undefined;
  const target: ModelRouteTargetV1 = { schema: "ModelRouteTargetV1", connectionId: value.connectionId, connectionGeneration: value.connectionGeneration, upstreamModelId: value.upstreamModelId, label: value.label };
  if (value.weight !== undefined) return value.priority === undefined ? { ...target, weight: value.weight } : { ...target, weight: value.weight, priority: value.priority };
  return value.priority === undefined ? target : { ...target, priority: value.priority };
};
const parseRoutePolicy = (value: unknown): ModelRoutePolicyV1 | undefined => {
  if (!record(value) || !safeInteger(value.maxPhysicalAttempts)) return undefined;
  const strategy = routeStrategy(value.strategy);
  const selectedSubstitution = routeSubstitution(value.substitution);
  if (strategy === undefined || selectedSubstitution === undefined) return undefined;
  const policy: ModelRoutePolicyV1 = { schema: "ModelRoutePolicyV1", strategy, maxPhysicalAttempts: value.maxPhysicalAttempts, substitution: selectedSubstitution };
  const failover = value.failover === undefined ? undefined : parseModelRouteFailover(value.failover);
  if (value.failover !== undefined && failover === undefined) return undefined;
  const withFailover = failover === undefined ? policy : { ...policy, failover };
  if (value.affinity === undefined) return withFailover;
  if (!record(value.affinity) || (value.affinity.enabled !== true && value.affinity.enabled !== false) || !safeInteger(value.affinity.ttlSeconds)) return undefined;
  return { ...withFailover, affinity: { enabled: value.affinity.enabled, ttlSeconds: value.affinity.ttlSeconds } };
};

/**
 * Reads one closed-union command out of an untrusted body.
 *
 * A shape this does not recognise is refused here. A shape it recognises is
 * passed on unjudged, so the decision about what this milestone supports stays
 * with the owner rather than being duplicated at the transport.
 */
export const parseConnectionCommand = (value: unknown): ConnectionCommandV1 | undefined => {
  if (!record(value)) return undefined;
  const authorityId = value.authorityId === undefined ? undefined : value.authorityId === "local" || value.authorityId === "enclavis" ? value.authorityId : null;
  if (authorityId === null) return undefined;
  const authority: { readonly authorityId?: AuthorityIdV1 } = authorityId === undefined ? {} : { authorityId };
  switch (value.kind) {
    case "configure_model_route": {
      const targets = Array.isArray(value.targets) ? value.targets.flatMap((candidate) => { const target = parseRouteTarget(candidate); return target === undefined ? [] : [target]; }) : [];
      const policy = parseRoutePolicy(value.policy);
      if ((value.routeId !== undefined && !text(value.routeId)) || !text(value.label) || !text(value.modelId) || targets.length === 0 || policy === undefined) return undefined;
      return { kind: "configure_model_route", ...authority, ...(value.routeId === undefined ? {} : { routeId: value.routeId }), label: value.label, modelId: value.modelId, targets, policy };
    }
    case "add_model": {
      const credential = parseConnectionCredential(value.credential);
      const plan = record(value.credential) ? namedPlan(value.credential) : undefined;
      // A plan by name may leave out the provider, address and dialect: Connect knows them.
      const provider = value.provider ?? plan?.provider, endpoint = value.endpoint ?? plan?.modelEndpoint, asked = value.wireProfile ?? plan?.wireProfile;
      // A harness's sign in is on this Mac, so only this Mac's Connect can use it.
      if (!text(provider) || !text(endpoint) || credential === undefined || credential.kind === "harness_sign_in" && value.authorityId === "enclavis") return undefined;
      if (value.label !== undefined && !text(value.label)) return undefined;
      if (value.modelKey !== undefined && !text(value.modelKey)) return undefined;
      const wireProfile = asked === undefined ? undefined : text(asked) ? parseModelWireProfile(asked) : undefined;
      if (asked !== undefined && wireProfile === undefined) return undefined;
      const base = value.label === undefined
        ? { kind: "add_model" as const, provider, endpoint, credential }
        : { kind: "add_model" as const, provider, endpoint, label: value.label, credential };
      return { ...base, ...authority, ...(value.modelKey === undefined ? {} : { modelKey: value.modelKey }), ...(wireProfile === undefined ? {} : { wireProfile }) };
    }
    case "add_tool_source": {
      const credential = parseConnectionCredential(value.credential);
      if (!text(value.source) || credential === undefined || credential.kind === "harness_sign_in" || !toolProtocols.includes(value.protocol as ToolProtocolV1)) return undefined;
      // This endpoint has a dedicated, user-token-only admission path. Generic
      // MCP setup cannot accidentally store an organization credential there.
      if (value.source.trim().replace(/\/+$/, "") === AGENTCARD_MCP_ENDPOINT) return undefined;
      if (value.label !== undefined && !text(value.label)) return undefined;
      const protocol = value.protocol as ToolProtocolV1;
      return value.label === undefined
        ? { kind: "add_tool_source", ...authority, protocol, source: value.source, credential }
        : { kind: "add_tool_source", ...authority, protocol, source: value.source, label: value.label, credential };
    }
    case "add_agentcard": {
      const credential = parseConnectionCredential(value.credential);
      if (credential?.kind !== "agentcard_user_token") return undefined;
      if (value.label !== undefined && !text(value.label)) return undefined;
      return value.label === undefined ? { kind: "add_agentcard", ...authority, credential } : { kind: "add_agentcard", ...authority, label: value.label, credential };
    }
    case "select_model":
      return text(value.connectionId) && text(value.modelKey) ? { kind: "select_model", ...authority, connectionId: value.connectionId, modelKey: value.modelKey } : undefined;
    case "edit_connection": {
      if (value.rules !== undefined) return text(value.connectionId) && value.address === undefined && value.credential === undefined && value.proxy === undefined && value.server === undefined && (value.rules === null || record(value.rules)) ? { kind: "edit_connection", ...authority, connectionId: value.connectionId, rules: value.rules as ModelConnectionRulesV1 | null } : undefined;
      if (value.server !== undefined) return text(value.connectionId) && value.address === undefined && value.credential === undefined && value.proxy === undefined && (value.server === null || text(value.server)) ? { kind: "edit_connection", ...authority, connectionId: value.connectionId, server: value.server } : undefined;
      if (value.proxy !== undefined) return text(value.connectionId) && value.address === undefined && value.credential === undefined && (value.proxy === null || text(value.proxy)) ? { kind: "edit_connection", ...authority, connectionId: value.connectionId, proxy: value.proxy } : undefined;
      const credential = value.credential === undefined ? undefined : record(value.credential) && value.credential.kind === "client_credentials" && value.credential.clientSecret === undefined ? clientCredentialsOf(value.credential) : parseConnectionCredential(value.credential);
      if (!text(value.connectionId) || value.address !== undefined && !text(value.address) || value.credential !== undefined && credential?.kind !== "api_key" && credential?.kind !== "client_credentials" || value.address === undefined && value.credential === undefined) return undefined;
      return { kind: "edit_connection", ...authority, connectionId: value.connectionId, ...(value.address === undefined ? {} : { address: value.address }), ...(credential?.kind === "api_key" || credential?.kind === "client_credentials" ? { credential } : {}) };
    }
    case "reauthorize": {
      const app = ownApp(value);
      return text(value.connectionId) && app !== undefined ? { kind: "reauthorize", ...authority, connectionId: value.connectionId, ...app } : undefined;
    }
    case "enable":
    case "disable":
    case "disconnect":
      return text(value.connectionId) ? { kind: value.kind, ...authority, connectionId: value.connectionId } : undefined;
    default:
      return undefined;
  }
};

const parsed = (raw: string): unknown => {
  try { return JSON.parse(raw); } catch { return undefined; }
};

export const handleConnectionPrepare = async (connections: Connections, raw: string, session: string | undefined): Promise<CommandResponse> => {
  const command = parseConnectionCommand(parsed(raw));
  if (command === undefined) return invalid("invalid_connection_command");
  return json(200, await connections.prepare(command, session));
};

/**
 * Applies a plan the owner confirmed.
 *
 * The caller returns the digest it displayed, not one the daemon looks up. So an
 * approval names the exact change the owner was shown; if the plan behind that
 * identifier is not the plan on screen, the owner refuses it.
 */
export const handleConnectionApply = async (connections: Connections, raw: string, confirmationContext: string): Promise<CommandResponse> => {
  const value = parsed(raw);
  if (!record(value) || !text(value.planId) || !text(value.planDigest) || (value.decision !== "approve" && value.decision !== "deny")) return invalid("invalid_owner_confirmation");
  const confirmation = createOwnerConfirmation({
    planId: value.planId,
    planDigest: value.planDigest,
    decision: value.decision,
    confirmationContext,
    confirmedAt: new Date().toISOString(),
  });
  return json(200, await connections.apply(value.planId, confirmation));
};
