import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialLocator, type CredentialStore } from "./os-credential-store.js";
import { KnownOAuthExchangeFailure } from "./oauth-http-exchange.js";
import { normalizeOAuthSubscriptionProfile } from "./oauth-profile.js";
import type { OAuthAuthorizationParametersV1, OAuthSubscriptionProfile } from "../../contracts/types.js";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const authorizationLifetimeMs = 10 * 60 * 1000;
const maximumTextLength = 2048;
const refreshSkewMs = 60_000;

export interface OAuthBeginRequest {
  /** Undefined only while a new connection is waiting to become connected. */
  readonly connectionId?: string;
  readonly provider: string;
  readonly subscriptionProfile?: OAuthSubscriptionProfile;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly authorizationParameters?: OAuthAuthorizationParametersV1;
  /** Connect derives this from the staging connection before any token exists. */
  readonly grantLocator?: CredentialLocator;
}

export type OAuthExchangeRequest =
  | { readonly kind: "authorization_code"; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly tokenEndpoint: string; readonly clientId: string; readonly redirectUri: string; readonly code: string; readonly codeVerifier: string; readonly state?: string }
  | { readonly kind: "refresh_token"; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly tokenEndpoint: string; readonly clientId: string; readonly refreshToken: string };

export interface OAuthGrantMaterial {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: string;
  readonly accountId?: string;
}

export interface OAuthMaintenanceRequest {
  readonly connectionId: string;
  /** The connection-owned, opaque OS credential locator. */
  readonly grantLocator: CredentialLocator;
}

export type OAuthMaintenanceResult =
  | { readonly status: "current" | "refreshed" }
  | { readonly status: "unavailable"; readonly reason: "missing_grant" | "refresh_unavailable" | "refresh_failed" | "effect_unknown" | "refresh_in_progress" };

export type OAuthOperationStatus =
  | { readonly status: "authorization_pending"; readonly operationId: string; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly expiresAt: string }
  | { readonly status: "succeeded"; readonly operationId: string; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile }
  | { readonly status: "failed"; readonly operationId: string; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly reason: "provider_denied" | "exchange_failed" | "expired" }
  | { readonly status: "effect_unknown"; readonly operationId: string; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile }
  | { readonly status: "rejected"; readonly reason: "invalid_callback" | "unknown_operation" };

export interface OAuthChallenge extends Extract<OAuthOperationStatus, { readonly status: "authorization_pending" }> {
  readonly authorizationUrl: string;
}

export interface OAuthOperations {
  begin(request: OAuthBeginRequest): Promise<OAuthChallenge>;
  complete(callback: { readonly operationId: string; readonly state: string; readonly code?: string; readonly error?: string }): Promise<OAuthOperationStatus>;
  /** The loopback callback knows OAuth state, never a Connect operation ID. */
  completeByState(callback: { readonly state: string; readonly code?: string; readonly error?: string }): Promise<OAuthOperationStatus>;
  status(operationId: string): Promise<OAuthOperationStatus>;
  statusForConnection(connectionId: string): Promise<OAuthOperationStatus>;
  challengeForConnection(connectionId: string): Promise<OAuthChallenge | undefined>;
  /** Refreshes an expiring grant once through the durable operation fence. */
  maintain(request: OAuthMaintenanceRequest): Promise<OAuthMaintenanceResult>;
  /** Clears terminal OS-store material and fences an interrupted dispatch. */
  reconcile(): Promise<void>;
}

export interface OAuthOperationsOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  /** The only network seam. It is called without an SQLite transaction held. */
  readonly exchange: (request: OAuthExchangeRequest) => Promise<OAuthGrantMaterial>;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly random?: (size: number) => Buffer;
}

type Lifecycle = "staging" | "pending_callback" | "dispatching" | "succeeded" | "failed" | "effect_unknown" | "expired";
interface OperationRow {
  readonly operationId: string;
  readonly connectionId: string | undefined;
  readonly operationKind: "authorize" | "refresh" | "revoke";
  readonly provider: string;
  readonly subscriptionProfile: OAuthSubscriptionProfile;
  readonly lifecycleState: Lifecycle;
  readonly operationLocator: string | undefined;
  readonly grantLocator: string | undefined;
  readonly stateSha256: string | undefined;
  readonly requestDigest: string;
  readonly expiresAt: string;
  readonly failureCode: "provider_denied" | "exchange_failed" | "effect_unknown" | "expired" | undefined;
}

const rawToRow = (raw: Record<string, unknown>): OperationRow => ({
  operationId: String(raw.operation_id), connectionId: raw.connection_id == null ? undefined : String(raw.connection_id), operationKind: String(raw.operation_kind) as OperationRow["operationKind"], provider: String(raw.provider), subscriptionProfile: normalizeOAuthSubscriptionProfile(raw.subscription_profile == null ? undefined : String(raw.subscription_profile)) ?? "generic_oauth", lifecycleState: String(raw.lifecycle_state) as Lifecycle,
  operationLocator: raw.operation_locator == null ? undefined : String(raw.operation_locator), grantLocator: raw.grant_locator == null ? undefined : String(raw.grant_locator), stateSha256: raw.state_sha256 == null ? undefined : String(raw.state_sha256), requestDigest: String(raw.request_digest), expiresAt: String(raw.expires_at), failureCode: raw.failure_code == null ? undefined : String(raw.failure_code) as OperationRow["failureCode"],
});

const rowFor = (database: DatabaseSync, operationId: string): OperationRow | undefined => {
  const row = database.prepare("SELECT operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code FROM oauth_operations WHERE operation_id = ?").get(operationId) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : rawToRow(row);
};

const safeUrl = (value: string, allowLoopbackHttp = false): URL | undefined => {
  if (value.length === 0 || value.length > maximumTextLength) return undefined;
  try {
    const parsed = new URL(value);
    const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
    if (parsed.username || parsed.password || parsed.hash || (parsed.protocol !== "https:" && !(allowLoopbackHttp && loopback && parsed.protocol === "http:"))) return undefined;
    return parsed;
  } catch { return undefined; }
};

const bytes = (random: (size: number) => Buffer, size = 32): string => random(size).toString("base64url");
const same = (left: string, right: string): boolean => {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};
const reservedAuthorizationParameter = new Set(["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method"]);
const validAuthorizationParameters = (value: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> | undefined => {
  const entries = Object.entries(value ?? {});
  if (entries.length > 8 || entries.some(([name, parameter]) => !/^[a-z][a-z0-9_]{0,63}$/.test(name) || reservedAuthorizationParameter.has(name) || parameter.length === 0 || parameter.length > 128 || !/^[A-Za-z0-9._~:/ -]+$/.test(parameter))) return undefined;
  return Object.fromEntries(entries);
};
const publicStatus = (row: OperationRow): OAuthOperationStatus => {
  switch (row.lifecycleState) {
    case "staging":
    case "pending_callback":
    case "dispatching": return { status: "authorization_pending", operationId: row.operationId, provider: row.provider, subscriptionProfile: row.subscriptionProfile, expiresAt: row.expiresAt };
    case "succeeded": return { status: "succeeded", operationId: row.operationId, provider: row.provider, subscriptionProfile: row.subscriptionProfile };
    case "effect_unknown": return { status: "effect_unknown", operationId: row.operationId, provider: row.provider, subscriptionProfile: row.subscriptionProfile };
    case "expired": return { status: "failed", operationId: row.operationId, provider: row.provider, subscriptionProfile: row.subscriptionProfile, reason: "expired" };
    default: return { status: "failed", operationId: row.operationId, provider: row.provider, subscriptionProfile: row.subscriptionProfile, reason: row.failureCode === "provider_denied" ? "provider_denied" : "exchange_failed" };
  }
};

const valid = (request: OAuthBeginRequest): { readonly authorization: URL; readonly token: URL; readonly redirect: URL; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly clientId: string; readonly scopes: readonly string[]; readonly authorizationParameters: Readonly<Record<string, string>> } | undefined => {
  const authorization = safeUrl(request.authorizationEndpoint, true);
  const token = safeUrl(request.tokenEndpoint, true);
  const redirect = safeUrl(request.redirectUri, true);
  const provider = request.provider.trim();
  const subscriptionProfile = normalizeOAuthSubscriptionProfile(request.subscriptionProfile);
  const clientId = request.clientId.trim();
  const scopes = [...new Set(request.scopes.map((scope) => scope.trim()))];
  const authorizationParameters = validAuthorizationParameters(request.authorizationParameters);
  if (!authorization || !token || !redirect || authorizationParameters === undefined || subscriptionProfile === undefined || provider.length === 0 || provider.length > 128 || clientId.length === 0 || clientId.length > 512 || scopes.length === 0 || scopes.length > 32 || scopes.some((scope) => scope.length === 0 || scope.length > 256 || /[\r\n]/.test(scope))) return undefined;
  return { authorization, token, redirect, provider, subscriptionProfile, clientId, scopes, authorizationParameters };
};

/**
 * The long-lived grant remains entirely in the OS credential store. The token
 * endpoint and public client id belong here too: a later refresh must not
 * reconstruct request parameters from an old browser plan or SQLite state.
 */
interface StoredGrant extends OAuthGrantMaterial {
  readonly tokenEndpoint?: string;
  readonly clientId?: string;
}

const storedGrant = (value: string | undefined): StoredGrant | undefined => {
  try {
    const candidate = JSON.parse(value ?? "{}") as Record<string, unknown>;
    if (typeof candidate.accessToken !== "string" || candidate.accessToken.length === 0 || candidate.accessToken.length > 16_384) return undefined;
    if (candidate.refreshToken !== undefined && (typeof candidate.refreshToken !== "string" || candidate.refreshToken.length === 0 || candidate.refreshToken.length > 16_384)) return undefined;
    if (candidate.expiresAt !== undefined && (typeof candidate.expiresAt !== "string" || !Number.isFinite(Date.parse(candidate.expiresAt)))) return undefined;
    if (candidate.tokenEndpoint !== undefined && (typeof candidate.tokenEndpoint !== "string" || safeUrl(candidate.tokenEndpoint, true) === undefined)) return undefined;
    if (candidate.clientId !== undefined && (typeof candidate.clientId !== "string" || candidate.clientId.length === 0 || candidate.clientId.length > 512)) return undefined;
    return candidate as unknown as StoredGrant;
  } catch { return undefined; }
};

const needsRefresh = (grant: StoredGrant, now: Date): boolean =>
  grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= now.getTime() + refreshSkewMs;

/**
 * The private OAuth lifecycle beneath Connections.
 *
 * It deliberately has no browser-server, connection-row or provider-library
 * authority. A narrow callback endpoint supplies the authorization response;
 * Connections decides when a successful grant may settle a connection. This
 * owner supplies the one thing both flows need: restart-safe, no-retry custody
 * of the OAuth effect and its secret material.
 */
export const createOAuthOperations = ({ database, credentials, exchange, now = () => new Date(), newId = randomUUID, random = randomBytes }: OAuthOperationsOptions): OAuthOperations => {
  const status = async (operationId: string): Promise<OAuthOperationStatus> => {
    const row = rowFor(database, operationId);
    return row === undefined ? { status: "rejected", reason: "unknown_operation" } : publicStatus(row);
  };

  const mark = (operationId: string, state: Lifecycle, failure?: OperationRow["failureCode"]): void => {
    const changed = Number(database.prepare("UPDATE oauth_operations SET lifecycle_state = ?, failure_code = ?, updated_at = ? WHERE operation_id = ?").run(state, failure ?? null, now().toISOString(), operationId).changes);
    if (changed !== 1) throw new Error("Connect could not settle its OAuth operation");
  };

  let owner: OAuthOperations;
  owner = {
    begin: async (request) => {
      const prepared = valid(request);
      if (!prepared) throw new Error("Connect refused an invalid OAuth authorization request");
      const operationId = newId();
      const state = bytes(random);
      const codeVerifier = bytes(random);
      const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
      const operationLocator = credentialLocator(operationId, "oauth_operation", 1);
      const grantLocator = request.grantLocator ?? credentialLocator(operationId, "oauth_grant", 1);
      const expiresAt = new Date(now().getTime() + authorizationLifetimeMs).toISOString();
      const requestDigest = digest(JSON.stringify({ connectionId: request.connectionId ?? null, provider: prepared.provider, subscriptionProfile: prepared.subscriptionProfile, authorizationEndpoint: prepared.authorization.toString(), tokenEndpoint: prepared.token.toString(), clientId: prepared.clientId, redirectUri: prepared.redirect.toString(), scopes: prepared.scopes, authorizationParameters: prepared.authorizationParameters }));
      const stamp = now().toISOString();
      // Name the OS-store entry durably before writing it. If this process dies
      // mid-write, reconciliation knows the only material it is allowed to
      // remove; no browser/network call is held under a database transaction.
      database.prepare("INSERT INTO oauth_operations (operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code, created_at, updated_at) VALUES (?, ?, 'authorize', ?, ?, 'staging', ?, ?, ?, ?, ?, NULL, ?, ?)")
        .run(operationId, request.connectionId ?? null, prepared.provider, prepared.subscriptionProfile, operationLocator.account, grantLocator.account, digest(state), requestDigest, expiresAt, stamp, stamp);
      try {
        await credentials.put(operationLocator, JSON.stringify({ state, codeVerifier, authorizationEndpoint: prepared.authorization.toString(), tokenEndpoint: prepared.token.toString(), clientId: prepared.clientId, redirectUri: prepared.redirect.toString(), scopes: prepared.scopes, authorizationParameters: prepared.authorizationParameters }));
        mark(operationId, "pending_callback");
      } catch (error) {
        try { await credentials.remove(operationLocator); } catch { /* original durable failure is clearer */ }
        mark(operationId, "failed", "exchange_failed");
        throw error;
      }
      prepared.authorization.searchParams.set("response_type", "code");
      prepared.authorization.searchParams.set("client_id", prepared.clientId);
      prepared.authorization.searchParams.set("redirect_uri", prepared.redirect.toString());
      prepared.authorization.searchParams.set("scope", prepared.scopes.join(" "));
      prepared.authorization.searchParams.set("state", state);
      prepared.authorization.searchParams.set("code_challenge", challenge);
      prepared.authorization.searchParams.set("code_challenge_method", "S256");
      for (const [name, parameter] of Object.entries(prepared.authorizationParameters)) prepared.authorization.searchParams.set(name, parameter);
      return { status: "authorization_pending", operationId, provider: prepared.provider, subscriptionProfile: prepared.subscriptionProfile, expiresAt, authorizationUrl: prepared.authorization.toString() };
    },

    complete: async (callback) => {
      const row = rowFor(database, callback.operationId);
      if (!row) return { status: "rejected", reason: "unknown_operation" };
      if (row.lifecycleState !== "pending_callback") return publicStatus(row);
      if (Date.parse(row.expiresAt) <= now().getTime()) {
        if (row.operationLocator) await credentials.remove({ kind: "oauth_operation", account: row.operationLocator });
        mark(row.operationId, "expired", "expired");
        return await status(row.operationId);
      }
      if (!row.operationLocator || !row.stateSha256 || (!callback.code && !callback.error) || callback.state.length === 0 || callback.state.length > 512) return { status: "rejected", reason: "invalid_callback" };
      const transient = await credentials.read({ kind: "oauth_operation", account: row.operationLocator });
      let privateState: { state?: unknown; codeVerifier?: unknown; tokenEndpoint?: unknown; clientId?: unknown; redirectUri?: unknown };
      try { privateState = JSON.parse(transient ?? "{}") as typeof privateState; } catch { return { status: "rejected", reason: "invalid_callback" }; }
      if (typeof privateState.state !== "string" || digest(privateState.state) !== row.stateSha256 || !same(privateState.state, callback.state)) return { status: "rejected", reason: "invalid_callback" };
      if (callback.error) {
        await credentials.remove({ kind: "oauth_operation", account: row.operationLocator });
        mark(row.operationId, "failed", "provider_denied");
        return await status(row.operationId);
      }
      if (typeof privateState.codeVerifier !== "string" || typeof privateState.tokenEndpoint !== "string" || typeof privateState.clientId !== "string" || typeof privateState.redirectUri !== "string" || !row.grantLocator || !callback.code || callback.code.length > maximumTextLength) return { status: "rejected", reason: "invalid_callback" };
      // The durable dispatch fence lands before the external call. A crash or
      // response loss after this point is never retried: reconcile reports it
      // as effect_unknown and removes any unusable local token material.
      const fenced = Number(database.prepare("UPDATE oauth_operations SET lifecycle_state = 'dispatching', updated_at = ? WHERE operation_id = ? AND lifecycle_state = 'pending_callback'").run(now().toISOString(), row.operationId).changes);
      if (fenced !== 1) return await status(row.operationId);
      try {
        const grant = await exchange({ kind: "authorization_code", subscriptionProfile: row.subscriptionProfile, tokenEndpoint: privateState.tokenEndpoint, clientId: privateState.clientId, redirectUri: privateState.redirectUri, code: callback.code, codeVerifier: privateState.codeVerifier, state: privateState.state });
        if (!grant.accessToken || grant.accessToken.length > 16_384 || (grant.refreshToken !== undefined && grant.refreshToken.length > 16_384)) throw new Error("OAuth exchange returned invalid grant material");
        await credentials.put({ kind: "oauth_grant", account: row.grantLocator }, JSON.stringify({ ...grant, tokenEndpoint: privateState.tokenEndpoint, clientId: privateState.clientId }));
        mark(row.operationId, "succeeded");
        // The grant and its terminal success marker are durable now. Failing to
        // erase the short-lived PKCE record must not turn that completed
        // exchange into an unknown external effect or delete its usable grant.
        // Reconciliation retries this idempotent local cleanup on the next
        // owner pass.
        try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { /* reconcile removes the transient record later */ }
        return await status(row.operationId);
      } catch (error) {
        try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { /* the durable fence remains */ }
        try { await credentials.remove({ kind: "oauth_grant", account: row.grantLocator }); } catch { /* reconciliation will try again */ }
        // A decoded HTTP rejection is a definite failure. A timeout, socket
        // loss or process interruption may have reached the provider, so it
        // remains fenced instead of receiving an unsafe automatic retry.
        if (error instanceof KnownOAuthExchangeFailure) mark(row.operationId, "failed", "exchange_failed");
        else mark(row.operationId, "effect_unknown", "effect_unknown");
        return await status(row.operationId);
      }
    },

    completeByState: async (callback) => {
      if (callback.state.length === 0 || callback.state.length > 512) return { status: "rejected", reason: "invalid_callback" };
      const raw = database.prepare("SELECT operation_id FROM oauth_operations WHERE state_sha256 = ? AND lifecycle_state = 'pending_callback'").get(digest(callback.state)) as { operation_id?: unknown } | undefined;
      if (typeof raw?.operation_id !== "string") return { status: "rejected", reason: "invalid_callback" };
      return await owner.complete({ operationId: raw.operation_id, ...callback });
    },

    statusForConnection: async (connectionId) => {
      const raw = database.prepare("SELECT operation_id FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' ORDER BY created_at DESC LIMIT 1").get(connectionId) as { operation_id?: unknown } | undefined;
      return typeof raw?.operation_id === "string" ? await status(raw.operation_id) : { status: "rejected", reason: "unknown_operation" };
    },

    challengeForConnection: async (connectionId) => {
      const raw = database.prepare("SELECT operation_id, provider, subscription_profile, expires_at, operation_locator FROM oauth_operations WHERE connection_id = ? AND lifecycle_state IN ('pending_callback', 'dispatching') ORDER BY created_at DESC LIMIT 1").get(connectionId) as { operation_id?: unknown; provider?: unknown; subscription_profile?: unknown; expires_at?: unknown; operation_locator?: unknown } | undefined;
      const subscriptionProfile = normalizeOAuthSubscriptionProfile(typeof raw?.subscription_profile === "string" ? raw.subscription_profile : undefined);
      if (typeof raw?.operation_id !== "string" || typeof raw.provider !== "string" || subscriptionProfile === undefined || typeof raw.expires_at !== "string" || typeof raw.operation_locator !== "string") return undefined;
      const privateValue = await credentials.read({ kind: "oauth_operation", account: raw.operation_locator });
      let privateState: { state?: unknown; codeVerifier?: unknown; authorizationEndpoint?: unknown; clientId?: unknown; redirectUri?: unknown; scopes?: unknown; authorizationParameters?: unknown };
      try { privateState = JSON.parse(privateValue ?? "{}") as typeof privateState; } catch { return undefined; }
      if (typeof privateState.state !== "string" || typeof privateState.codeVerifier !== "string" || typeof privateState.authorizationEndpoint !== "string" || typeof privateState.clientId !== "string" || typeof privateState.redirectUri !== "string" || !Array.isArray(privateState.scopes) || !privateState.scopes.every((scope) => typeof scope === "string")) return undefined;
      const parameterRecord = privateState.authorizationParameters !== undefined && typeof privateState.authorizationParameters === "object" && privateState.authorizationParameters !== null && !Array.isArray(privateState.authorizationParameters)
        ? Object.fromEntries(Object.entries(privateState.authorizationParameters).map(([name, value]) => [name, typeof value === "string" ? value : ""]))
        : {};
      const authorizationParameters = validAuthorizationParameters(parameterRecord);
      if (authorizationParameters === undefined) return undefined;
      const authorization = safeUrl(privateState.authorizationEndpoint);
      if (!authorization) return undefined;
      authorization.searchParams.set("response_type", "code"); authorization.searchParams.set("client_id", privateState.clientId); authorization.searchParams.set("redirect_uri", privateState.redirectUri); authorization.searchParams.set("scope", privateState.scopes.join(" ")); authorization.searchParams.set("state", privateState.state); authorization.searchParams.set("code_challenge", createHash("sha256").update(privateState.codeVerifier).digest("base64url")); authorization.searchParams.set("code_challenge_method", "S256");
      for (const [name, parameter] of Object.entries(authorizationParameters)) authorization.searchParams.set(name, parameter);
      return { status: "authorization_pending", operationId: raw.operation_id, provider: raw.provider, subscriptionProfile, expiresAt: raw.expires_at, authorizationUrl: authorization.toString() };
    },

    maintain: async ({ connectionId, grantLocator }) => {
      const current = storedGrant(await credentials.read(grantLocator));
      if (current === undefined) return { status: "unavailable", reason: "missing_grant" };
      if (!needsRefresh(current, now())) return { status: "current" };
      if (current.refreshToken === undefined || current.tokenEndpoint === undefined || current.clientId === undefined) return { status: "unavailable", reason: "refresh_unavailable" };
      const authorization = database.prepare("SELECT provider, subscription_profile FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' AND lifecycle_state = 'succeeded' ORDER BY created_at DESC LIMIT 1").get(connectionId) as { provider?: unknown; subscription_profile?: unknown } | undefined;
      const subscriptionProfile = normalizeOAuthSubscriptionProfile(typeof authorization?.subscription_profile === "string" ? authorization.subscription_profile : undefined);
      if (typeof authorization?.provider !== "string" || subscriptionProfile === undefined) return { status: "unavailable", reason: "missing_grant" };
      const operationId = newId();
      const stamp = now().toISOString();
      try {
        database.prepare("INSERT INTO oauth_operations (operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code, created_at, updated_at) VALUES (?, ?, 'refresh', ?, ?, 'dispatching', NULL, ?, NULL, ?, ?, NULL, ?, ?)")
          .run(operationId, connectionId, authorization.provider, subscriptionProfile, grantLocator.account, digest(JSON.stringify({ connectionId, provider: authorization.provider, subscriptionProfile, tokenEndpoint: current.tokenEndpoint, clientId: current.clientId })), new Date(now().getTime() + authorizationLifetimeMs).toISOString(), stamp, stamp);
      } catch {
        // A concurrent maintainer has a durable dispatch fence. This caller
        // must neither issue another token request nor use an expiring token.
        return { status: "unavailable", reason: "refresh_in_progress" };
      }
      try {
        const refreshed = await exchange({ kind: "refresh_token", subscriptionProfile, tokenEndpoint: current.tokenEndpoint, clientId: current.clientId, refreshToken: current.refreshToken });
        if (!refreshed.accessToken || refreshed.accessToken.length > 16_384 || (refreshed.refreshToken !== undefined && refreshed.refreshToken.length > 16_384)) throw new Error("OAuth refresh returned invalid grant material");
        await credentials.put(grantLocator, JSON.stringify({ ...refreshed, refreshToken: refreshed.refreshToken ?? current.refreshToken, accountId: refreshed.accountId ?? current.accountId, tokenEndpoint: current.tokenEndpoint, clientId: current.clientId }));
        mark(operationId, "succeeded");
        return { status: "refreshed" };
      } catch (error) {
        // A provider rejection means the old expiring grant cannot be used. A
        // transport loss is intentionally indistinguishable from a provider
        // success, so the token is removed and the connection is fenced rather
        // than risking a hidden retry.
        try { await credentials.remove(grantLocator); } catch { /* reconciliation repeats removal */ }
        mark(operationId, error instanceof KnownOAuthExchangeFailure ? "failed" : "effect_unknown", error instanceof KnownOAuthExchangeFailure ? "exchange_failed" : "effect_unknown");
        return { status: "unavailable", reason: error instanceof KnownOAuthExchangeFailure ? "refresh_failed" : "effect_unknown" };
      }
    },

    status,

    reconcile: async () => {
      const rows = database.prepare("SELECT operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code FROM oauth_operations WHERE lifecycle_state IN ('staging', 'pending_callback', 'dispatching', 'succeeded')").all() as Record<string, unknown>[];
      for (const raw of rows) {
        const row = rawToRow(raw);
        if (row.lifecycleState === "succeeded") {
          // A prior success may have been unable to remove only its ephemeral
          // PKCE record. This is local, idempotent cleanup; never downgrade a
          // stored grant after the authorization exchange was acknowledged.
          if (row.operationLocator) try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { /* retry cleanup on a later owner pass */ }
        } else if (row.lifecycleState === "dispatching") {
          // No automatic retry after a possibly-dispatched token request.
          if (row.operationLocator) try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { /* retry cleanup later */ }
          if (row.grantLocator) try { await credentials.remove({ kind: "oauth_grant", account: row.grantLocator }); } catch { /* retry cleanup later */ }
          mark(row.operationId, "effect_unknown", "effect_unknown");
        } else if (Date.parse(row.expiresAt) <= now().getTime()) {
          if (row.operationLocator) try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { continue; }
          mark(row.operationId, "expired", "expired");
        }
      }
    },
  };
  return owner;
};
