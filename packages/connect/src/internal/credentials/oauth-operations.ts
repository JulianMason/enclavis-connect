import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialLocator, type CredentialStore } from "./os-credential-store.js";
import { KnownOAuthExchangeFailure, requestDeviceAuthorization, revokeOAuthToken } from "./oauth-http-exchange.js";
import { normalizeOAuthSubscriptionProfile } from "./oauth-profile.js";
import { createExpiringMap } from "../expiring-map.js";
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
  readonly clientSecret?: string;
  readonly revocationEndpoint?: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly authorizationParameters?: OAuthAuthorizationParametersV1;
  /** Connect derives this from the staging connection before any token exists. */
  readonly grantLocator?: CredentialLocator;
  /** RFC 8628: authorizationEndpoint is the device authorization address, and the person signs in on the page it names. Nothing listens on this Mac. */
  readonly grant?: "device_code";
  /** The client is an app the owner registered. It is kept with the grant once a sign in through it succeeds, and not before. */
  readonly ownClient?: true;
  /** RFC 9207: the issuer the server's metadata names. A callback that carries another iss is refused. */
  readonly issuer?: string;
  /** The metadata says the server always sends iss, so a callback without it is refused. */
  readonly issuerResponse?: true;
}

/** An app the owner registered, as kept with a grant it signed in. */
export interface OwnedOAuthClient { readonly tokenEndpoint: string; readonly redirectUri: string; readonly clientId: string; readonly clientSecret?: string; /** The address of the tool source it signed in. */ readonly source: string }

/** What a machine to machine sign in sends to its token address. It lives only in Keychain once saved. */
export interface OAuthClientCredentials {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scopes: readonly string[];
  readonly audience?: string;
  readonly clientAuthentication: "basic" | "body" | "jwt_bearer";
}

/** `proxy` is the connection's own proxy, or "direct"; unset follows the owner's. */
export type OAuthExchangeRequest = { readonly proxy?: string } & (
  | ({ readonly kind: "client_credentials"; readonly subscriptionProfile: OAuthSubscriptionProfile } & OAuthClientCredentials)
  | { readonly kind: "authorization_code"; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly tokenEndpoint: string; readonly clientId: string; readonly clientSecret?: string; readonly redirectUri: string; readonly code: string; readonly codeVerifier: string; readonly state?: string }
  | { readonly kind: "refresh_token"; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly tokenEndpoint: string; readonly clientId: string; readonly clientSecret?: string; readonly refreshToken: string }
  | { readonly kind: "device_code"; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly tokenEndpoint: string; readonly clientId: string; readonly deviceCode: string });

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
  /** A background pass renews this much sooner, so the sign in never runs out before the next pass. A renewal it starts and that fails is said, not hidden. */
  readonly earlyMs?: number;
  /** The source refused the current token, so a new one is fetched whatever its expiry says. */
  readonly force?: boolean;
  /** The connection's own proxy, or "direct", for the renewal call. */
  readonly proxy?: string;
}

export type OAuthMaintenanceResult =
  | { readonly status: "current" | "refreshed" }
  | { readonly status: "unavailable"; readonly reason: "missing_grant" | "refresh_unavailable" | "refresh_failed" | "grant_ended" | "effect_unknown" | "refresh_in_progress"; /** The token address's own words, when it refused. */ readonly detail?: string };

export type OAuthOperationStatus =
  | { readonly status: "authorization_pending"; readonly operationId: string; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly expiresAt: string }
  | { readonly status: "succeeded"; readonly operationId: string; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile }
  | { readonly status: "failed"; readonly operationId: string; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly reason: "provider_denied" | "exchange_failed" | "expired"; /** The provider's own words, while this run of Connect still has them. */ readonly detail?: string }
  | { readonly status: "effect_unknown"; readonly operationId: string; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile }
  | { readonly status: "rejected"; readonly reason: "invalid_callback" | "unknown_operation" | "issuer_mismatch" };

export interface OAuthChallenge extends Extract<OAuthOperationStatus, { readonly status: "authorization_pending" }> {
  readonly authorizationUrl: string;
  /** The short code a device sign in page asks the person to type, when the page does not already carry it. */
  readonly userCode?: string;
}

/** A durable expiry could not remove its short-lived OS-store state. */
export class OAuthCleanupPendingError extends Error {
  readonly operationIds: readonly string[];

  constructor(operationIds: readonly string[]) {
    super("Connect could not finish expired OAuth cleanup");
    this.name = "OAuthCleanupPendingError";
    this.operationIds = operationIds;
  }
}

export interface OAuthOperations {
  begin(request: OAuthBeginRequest): Promise<OAuthChallenge>;
  complete(callback: { readonly operationId: string; readonly state: string; readonly code?: string; readonly error?: string; readonly iss?: string }): Promise<OAuthOperationStatus>;
  /** The loopback callback knows OAuth state, never a Connect operation ID. */
  completeByState(callback: { readonly state: string; readonly code?: string; readonly error?: string; readonly iss?: string }): Promise<OAuthOperationStatus>;
  status(operationId: string): Promise<OAuthOperationStatus>;
  statusForConnection(connectionId: string): Promise<OAuthOperationStatus>;
  challengeForConnection(connectionId: string): Promise<OAuthChallenge | undefined>;
  /** Ends one sign in page before its time, never one whose callback already came. */
  retire(operationId: string): Promise<void>;
  /** Cancels a staged connection authorization after cleaning its durable OAuth material. */
  readonly cancelAuthorization?: (connectionId: string) => Promise<void>;
  /** Profiles whose browser callback must be restored before the UI resumes. */
  readonly pendingSubscriptionProfiles: () => readonly OAuthSubscriptionProfile[];
  /** Read before the grant goes: when the provider declared a revocation endpoint, a start that ends the grant there and records the outcome as a revoke operation. */
  readonly revocation?: (request: OAuthMaintenanceRequest) => Promise<(() => Promise<void>) | undefined>;
  /** Refreshes an expiring grant once through the durable operation fence. */
  maintain(request: OAuthMaintenanceRequest): Promise<OAuthMaintenanceResult>;
  /** Fetches a machine to machine token with a client ID and secret and keeps both in the grant, so later fetches need nothing else. */
  acquire(request: { readonly connectionId: string; readonly grantLocator: CredentialLocator } & Omit<OAuthClientCredentials, "clientSecret"> & { readonly clientSecret?: string }): Promise<OAuthMaintenanceResult>;
  /** A machine to machine sign in as saved, without its secret. */
  savedClient(grantLocator: CredentialLocator): Promise<Omit<OAuthClientCredentials, "clientSecret"> | undefined>;
  /** The client ID of the app the owner registered for this sign in, never its secret. */
  ownClientId(grantLocator: CredentialLocator): Promise<string | undefined>;
  /** Every app the owner registered that signed in a grant still kept, the latest sign in first. */
  ownedClients(): Promise<readonly OwnedOAuthClient[]>;
  /** Expires overdue authorization staging without touching active dispatches. */
  reconcileExpiredAuthorizations(): Promise<void>;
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
  readonly failureCode: "provider_denied" | "exchange_failed" | "effect_unknown" | undefined;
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

const valid = (request: OAuthBeginRequest): { readonly authorization: URL; readonly token: URL; readonly redirect: URL; readonly provider: string; readonly subscriptionProfile: OAuthSubscriptionProfile; readonly clientId: string; readonly clientSecret: string | undefined; readonly revocation: URL | undefined; readonly scopes: readonly string[]; readonly authorizationParameters: Readonly<Record<string, string>> } | undefined => {
  const authorization = safeUrl(request.authorizationEndpoint, true);
  const token = safeUrl(request.tokenEndpoint, true);
  const redirect = safeUrl(request.redirectUri, true);
  const revocation = request.revocationEndpoint === undefined ? undefined : safeUrl(request.revocationEndpoint, true);
  const provider = request.provider.trim();
  const subscriptionProfile = normalizeOAuthSubscriptionProfile(request.subscriptionProfile);
  const clientId = request.clientId.trim();
  const clientSecret = request.clientSecret;
  const scopes = [...new Set(request.scopes.map((scope) => scope.trim()))];
  const authorizationParameters = validAuthorizationParameters(request.authorizationParameters);
  if (!authorization || !token || !redirect || request.revocationEndpoint !== undefined && !revocation || authorizationParameters === undefined || subscriptionProfile === undefined || provider.length === 0 || provider.length > 128 || clientId.length === 0 || clientId.length > 512 || clientSecret !== undefined && (clientSecret.length === 0 || clientSecret.length > 512 || /[\r\n]/.test(clientSecret)) || scopes.length > 32 || scopes.some((scope) => scope.length === 0 || scope.length > 256 || /[\r\n]/.test(scope))) return undefined;
  return { authorization, token, redirect, provider, subscriptionProfile, clientId, clientSecret, revocation, scopes, authorizationParameters };
};

/**
 * The long-lived grant remains entirely in the OS credential store. The token
 * endpoint and public client id belong here too: a later refresh must not
 * reconstruct request parameters from an old browser plan or SQLite state.
 */
interface StoredGrant extends OAuthGrantMaterial {
  readonly grant?: "client_credentials";
  readonly scopes?: readonly string[];
  readonly audience?: string;
  readonly clientAuthentication?: "basic" | "body" | "jwt_bearer";
  readonly tokenEndpoint?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly revocationEndpoint?: string;
  readonly ownClient?: true;
  readonly redirectUri?: string;
}

const accessTokenExpiry = (accessToken: string): string | undefined => {
  const payload = accessToken.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" && Number.isSafeInteger(claims.exp) && claims.exp > 0
      ? new Date(claims.exp * 1000).toISOString()
      : undefined;
  } catch { return undefined; }
};

const storedGrant = (value: string | undefined): StoredGrant | undefined => {
  try {
    const candidate = JSON.parse(value ?? "{}") as Record<string, unknown>;
    if (typeof candidate.accessToken !== "string" || candidate.accessToken.length === 0 || candidate.accessToken.length > 16_384) return undefined;
    if (candidate.refreshToken !== undefined && (typeof candidate.refreshToken !== "string" || candidate.refreshToken.length === 0 || candidate.refreshToken.length > 16_384)) return undefined;
    if (candidate.expiresAt !== undefined && (typeof candidate.expiresAt !== "string" || !Number.isFinite(Date.parse(candidate.expiresAt)))) return undefined;
    if (candidate.tokenEndpoint !== undefined && (typeof candidate.tokenEndpoint !== "string" || safeUrl(candidate.tokenEndpoint, true) === undefined)) return undefined;
    if (candidate.revocationEndpoint !== undefined && (typeof candidate.revocationEndpoint !== "string" || safeUrl(candidate.revocationEndpoint, true) === undefined)) return undefined;
    if (candidate.clientId !== undefined && (typeof candidate.clientId !== "string" || candidate.clientId.length === 0 || candidate.clientId.length > 512)) return undefined;
    if (candidate.clientSecret !== undefined && (typeof candidate.clientSecret !== "string" || candidate.clientSecret.length === 0 || candidate.clientSecret.length > 8192 || /[\r\n]/.test(candidate.clientSecret))) return undefined;
    return { ...candidate, ...(candidate.expiresAt === undefined ? { expiresAt: accessTokenExpiry(candidate.accessToken) } : {}) } as unknown as StoredGrant;
  } catch { return undefined; }
};

const needsRefresh = (grant: StoredGrant, now: Date, earlyMs = 0): boolean =>
  grant.expiresAt === undefined ? grant.grant !== "client_credentials" : Date.parse(grant.expiresAt) <= now.getTime() + refreshSkewMs + earlyMs;

const plainText = (value: unknown, limit: number): value is string => typeof value === "string" && value.length > 0 && value.length <= limit && !/[\r\n]/.test(value);
/** The one check for client credentials, as typed and as stored. A token address may be https or this computer only. */
const validClientCredentials = (value: Partial<Record<keyof OAuthClientCredentials, unknown>>): OAuthClientCredentials | undefined => {
  const scopes = Array.isArray(value.scopes) ? [...new Set(value.scopes.map((scope) => typeof scope === "string" ? scope.trim() : ""))] : undefined;
  if (!plainText(value.tokenEndpoint, maximumTextLength) || safeUrl(value.tokenEndpoint, true) === undefined || !plainText(value.clientId, 512) || !plainText(value.clientSecret, value.clientAuthentication === "jwt_bearer" ? 8192 : 512) || value.audience !== undefined && !plainText(value.audience, maximumTextLength) || value.clientAuthentication !== "basic" && value.clientAuthentication !== "body" && value.clientAuthentication !== "jwt_bearer" || scopes === undefined || scopes.length > 32 || scopes.some((scope) => !plainText(scope, 256) || /\s/.test(scope))) return undefined;
  return { tokenEndpoint: value.tokenEndpoint, clientId: value.clientId.trim(), clientSecret: value.clientSecret, scopes, ...(value.audience === undefined ? {} : { audience: value.audience }), clientAuthentication: value.clientAuthentication };
};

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
  // The client ID of each grant an owner's own app signed in, so a snapshot asks the keychain once per grant. A new grant forgets its entry.
  const ownClientIds = new Map<string, { readonly clientId?: string }>();
  // ponytail: kept in memory for half an hour, so a restart forgets the words and the failure stays.
  const failureWords = createExpiringMap<string>(30 * 60_000, 512);
  const status = async (operationId: string): Promise<OAuthOperationStatus> => {
    const row = rowFor(database, operationId);
    const found: OAuthOperationStatus = row === undefined ? { status: "rejected", reason: "unknown_operation" } : publicStatus(row);
    const words = failureWords.get(operationId);
    return found.status === "failed" && words !== undefined ? { ...found, detail: words } : found;
  };

  const pendingSubscriptionProfiles = (): readonly OAuthSubscriptionProfile[] => {
    const rows = database.prepare("SELECT subscription_profile FROM oauth_operations WHERE operation_kind = 'authorize' AND lifecycle_state = 'pending_callback'").all() as readonly { readonly subscription_profile?: unknown }[];
    return [...new Set(rows.flatMap((row) => normalizeOAuthSubscriptionProfile(typeof row.subscription_profile === "string" ? row.subscription_profile : undefined) ?? []))];
  };

  const mark = (operationId: string, state: Lifecycle, failure: OperationRow["failureCode"], expected: readonly Lifecycle[]): boolean => {
    const placeholders = expected.map(() => "?").join(", ");
    return Number(database.prepare(`UPDATE oauth_operations SET lifecycle_state = ?, failure_code = ?, updated_at = ? WHERE operation_id = ? AND lifecycle_state IN (${placeholders})`).run(state, failure ?? null, now().toISOString(), operationId, ...expected).changes) === 1;
  };

  const mutations = new Map<string, Promise<void>>();
  const withOperationLease = <T>(operationId: string, work: () => Promise<T>): Promise<T> => {
    const previous = mutations.get(operationId) ?? Promise.resolve();
    const current = previous.then(work, work);
    const settled = current.then(() => undefined, () => undefined);
    mutations.set(operationId, settled);
    void settled.then(() => { if (mutations.get(operationId) === settled) mutations.delete(operationId); });
    return current;
  };

  /**
   * The durable dispatch fence for one token request on a connection. A
   * concurrent maintainer holds it, so this caller sends nothing. A fence no
   * call in this process holds was left by a crash (one connectd owns the
   * database), so it closes as effect unknown, the grant stays, and this call
   * takes the fence and tries once.
   */
  const takeFence = (operationId: string, connectionId: string, provider: string, subscriptionProfile: OAuthSubscriptionProfile, grantLocator: CredentialLocator, requestDigest: string): boolean => {
    const fence = (): boolean => {
      const stamp = now().toISOString();
      try {
        database.prepare("INSERT INTO oauth_operations (operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code, created_at, updated_at) VALUES (?, ?, 'refresh', ?, ?, 'dispatching', NULL, ?, NULL, ?, ?, NULL, ?, ?)")
          .run(operationId, connectionId, provider, subscriptionProfile, grantLocator.account, requestDigest, new Date(now().getTime() + authorizationLifetimeMs).toISOString(), stamp, stamp);
        return true;
      } catch { return false; }
    };
    if (fence()) return true;
    const left = database.prepare("SELECT operation_id FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'refresh' AND lifecycle_state = 'dispatching'").get(connectionId) as { operation_id?: string } | undefined;
    return left?.operation_id !== undefined && !mutations.has(left.operation_id) && mark(left.operation_id, "effect_unknown", "effect_unknown", ["dispatching"]) && fence();
  };

  // One renewal per grant at a time. A caller that finds one running shares its answer, rather than meeting the fence and being refused.
  const renewals = new Map<string, Promise<OAuthMaintenanceResult>>();
  const renewOnce = (grantLocator: CredentialLocator, work: () => Promise<OAuthMaintenanceResult>): Promise<OAuthMaintenanceResult> => {
    const running = renewals.get(grantLocator.account);
    if (running !== undefined) return running;
    const started = work().finally(() => { if (renewals.get(grantLocator.account) === started) renewals.delete(grantLocator.account); });
    renewals.set(grantLocator.account, started);
    return started;
  };

  /** A machine to machine token: the client ID and secret fetch it, and are kept with it, so the next one needs nothing else. */
  const fetchClientToken = async (connectionId: string, grantLocator: CredentialLocator, client: OAuthClientCredentials, current: StoredGrant | undefined, force: boolean, proxy?: string): Promise<OAuthMaintenanceResult> => {
    const operationId = newId();
    return await withOperationLease(operationId, async () => {
      if (!takeFence(operationId, connectionId, new URL(client.tokenEndpoint).host.slice(0, 128), "generic_oauth", grantLocator, digest(JSON.stringify({ connectionId, tokenEndpoint: client.tokenEndpoint, clientId: client.clientId })))) return { status: "unavailable", reason: "refresh_in_progress" };
      try {
        const fetched = await exchange({ kind: "client_credentials", subscriptionProfile: "generic_oauth", ...client, ...(proxy === undefined ? {} : { proxy }) });
        if (!fetched.accessToken || fetched.accessToken.length > 16_384) throw new KnownOAuthExchangeFailure("The token address sent a token Connect cannot use.");
        ownClientIds.delete(grantLocator.account);
        await credentials.put(grantLocator, JSON.stringify({ accessToken: fetched.accessToken, ...(fetched.expiresAt === undefined ? {} : { expiresAt: fetched.expiresAt }), grant: "client_credentials", ...client }));
        return mark(operationId, "succeeded", undefined, ["dispatching"]) ? { status: "refreshed" } : { status: "unavailable", reason: "effect_unknown" };
      } catch (error) {
        const known = error instanceof KnownOAuthExchangeFailure;
        mark(operationId, known ? "failed" : "effect_unknown", known ? "exchange_failed" : "effect_unknown", ["dispatching"]);
        // A token that still works keeps working, unless the source just refused it; the next call or pass fetches again.
        if (!force && current?.expiresAt !== undefined && Date.parse(current.expiresAt) > now().getTime()) return { status: "current" };
        return { status: "unavailable", reason: "refresh_failed", detail: known ? error.message : "Connect could not get a token from the token address." };
      }
    });
  };

  // A sign in again writes over the grant a live connection uses, and the store swaps it whole. Left alone after
  // a failure or crash it is the old grant or the complete new one, so only a new connection's grant is removed.
  const servesConnection = (grantLocator: string): boolean => database.prepare("SELECT 1 FROM model_connections WHERE credential_locator = ? AND lifecycle_state <> 'staging' UNION ALL SELECT 1 FROM tool_connections WHERE credential_locator = ? AND lifecycle_state <> 'staging'").get(grantLocator, grantLocator) !== undefined;
  let owner: OAuthOperations;
  const expireAuthorization = async (operationId: string, early = false): Promise<void> => {
    const row = rowFor(database, operationId);
    if (row?.operationKind !== "authorize" || (row.lifecycleState !== "staging" && row.lifecycleState !== "pending_callback") || !early && Date.parse(row.expiresAt) > now().getTime()) return;
    if (row.operationLocator) {
      try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); }
      catch { throw new OAuthCleanupPendingError([row.operationId]); }
    }
    // Credential cleanup is outside SQLite and may yield to the callback. The
    // conditional write is the expiry fence: a callback that reached
    // dispatching or succeeded while cleanup was in flight owns the row and
    // must never be overwritten by this late expiry.
    mark(row.operationId, "expired", undefined, ["staging", "pending_callback"]);
  };
  const reconcileExpiredAuthorizations = async (): Promise<void> => {
    const rows = database.prepare("SELECT operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code FROM oauth_operations WHERE operation_kind = 'authorize' AND lifecycle_state IN ('staging', 'pending_callback')").all() as Record<string, unknown>[];
    const cleanupPending: string[] = [];
    for (const raw of rows) {
      const row = rawToRow(raw);
      if (Date.parse(row.expiresAt) > now().getTime()) continue;
      try { await withOperationLease(row.operationId, () => expireAuthorization(row.operationId)); }
      catch (error) {
        if (error instanceof OAuthCleanupPendingError) cleanupPending.push(...error.operationIds);
        else throw error;
      }
    }
    if (cleanupPending.length > 0) throw new OAuthCleanupPendingError(cleanupPending);
  };
  const cancelAuthorization = async (connectionId: string): Promise<void> => {
    const raw = database.prepare("SELECT operation_id FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' ORDER BY created_at DESC LIMIT 1").get(connectionId) as { operation_id?: unknown } | undefined;
    if (typeof raw?.operation_id !== "string") return;
    await withOperationLease(raw.operation_id, async () => {
      const row = rowFor(database, raw.operation_id as string);
      if (row === undefined) return;
      // A callback may win the lease while cancellation is waiting. Succeeded
      // and provider-denied are still safe to cancel: the staged connection has
      // no serving authority, and both operation and grant material belong to
      // this connection's durable OAuth identity.
      if (row.lifecycleState === "dispatching" || row.lifecycleState === "effect_unknown") throw new Error("OAuth authorization effect is still settling");
      // Terminalize the durable operation before removing its staged material.
      // This closes the callback's state lookup while cleanup is in flight and
      // lets the Connections owner safely delete the staged row only after the
      // operation no longer reports pending_callback.
      if (row.lifecycleState === "staging" || row.lifecycleState === "pending_callback") {
        mark(row.operationId, "failed", "provider_denied", [row.lifecycleState]);
      }
      if (row.operationLocator) {
        try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); }
        catch { throw new OAuthCleanupPendingError([row.operationId]); }
      }
      if (row.lifecycleState === "succeeded" && row.grantLocator) {
        try { await credentials.remove({ kind: "oauth_grant", account: row.grantLocator }); }
        catch { throw new OAuthCleanupPendingError([row.operationId]); }
      }
    });
  };
  const completeOperation = async (callback: { readonly operationId: string; readonly state: string; readonly code?: string; readonly error?: string; readonly iss?: string }): Promise<OAuthOperationStatus> => {
    const row = rowFor(database, callback.operationId);
    if (!row) return { status: "rejected", reason: "unknown_operation" };
    if (row.lifecycleState !== "pending_callback") return publicStatus(row);
    if (Date.parse(row.expiresAt) <= now().getTime()) {
      await expireAuthorization(row.operationId);
      return await status(row.operationId);
    }
    if (!row.operationLocator || !row.stateSha256 || (!callback.code && !callback.error) || callback.state.length === 0 || callback.state.length > 512) return { status: "rejected", reason: "invalid_callback" };
    const transient = await credentials.read({ kind: "oauth_operation", account: row.operationLocator });
    let privateState: { state?: unknown; codeVerifier?: unknown; tokenEndpoint?: unknown; clientId?: unknown; clientSecret?: unknown; revocationEndpoint?: unknown; redirectUri?: unknown; ownClient?: unknown; issuer?: unknown; issuerResponse?: unknown };
    try { privateState = JSON.parse(transient ?? "{}") as typeof privateState; } catch { return { status: "rejected", reason: "invalid_callback" }; }
    if (typeof privateState.state !== "string" || digest(privateState.state) !== row.stateSha256 || !same(privateState.state, callback.state)) return { status: "rejected", reason: "invalid_callback" };
    // RFC 9207: an answer from another sign in server is never taken, so a code it mixed in is not sent to this one's token address.
    if (typeof privateState.issuer === "string" && (callback.iss === undefined ? privateState.issuerResponse === true : callback.iss !== privateState.issuer)) return { status: "rejected", reason: "issuer_mismatch" };
    if (callback.error) {
      await credentials.remove({ kind: "oauth_operation", account: row.operationLocator });
      if (!mark(row.operationId, "failed", "provider_denied", ["pending_callback"])) return await status(row.operationId);
      return await status(row.operationId);
    }
    if (typeof privateState.codeVerifier !== "string" || typeof privateState.tokenEndpoint !== "string" || typeof privateState.clientId !== "string" || privateState.clientSecret !== undefined && typeof privateState.clientSecret !== "string" || typeof privateState.redirectUri !== "string" || !row.grantLocator || !callback.code || callback.code.length > maximumTextLength) return { status: "rejected", reason: "invalid_callback" };
    // The durable dispatch fence lands before the external call. A crash or
    // response loss after this point is never retried: reconcile reports it
    // as effect_unknown and removes any unusable local token material.
    const fenced = Number(database.prepare("UPDATE oauth_operations SET lifecycle_state = 'dispatching', updated_at = ? WHERE operation_id = ? AND lifecycle_state = 'pending_callback'").run(now().toISOString(), row.operationId).changes);
    if (fenced !== 1) return await status(row.operationId);
    let writing = false;
    try {
      const grant = await exchange({ kind: "authorization_code", subscriptionProfile: row.subscriptionProfile, tokenEndpoint: privateState.tokenEndpoint, clientId: privateState.clientId, ...(privateState.clientSecret === undefined ? {} : { clientSecret: privateState.clientSecret }), redirectUri: privateState.redirectUri, code: callback.code, codeVerifier: privateState.codeVerifier, state: privateState.state });
      if (!grant.accessToken || grant.accessToken.length > 16_384 || (grant.refreshToken !== undefined && grant.refreshToken.length > 16_384)) throw new Error("OAuth exchange returned invalid grant material");
      ownClientIds.delete(row.grantLocator);
      writing = true;
      await credentials.put({ kind: "oauth_grant", account: row.grantLocator }, JSON.stringify({ ...grant, tokenEndpoint: privateState.tokenEndpoint, clientId: privateState.clientId, ...(privateState.clientSecret === undefined ? {} : { clientSecret: privateState.clientSecret }), ...(typeof privateState.revocationEndpoint === "string" ? { revocationEndpoint: privateState.revocationEndpoint } : {}), ...(privateState.ownClient === true ? { ownClient: true, redirectUri: privateState.redirectUri } : {}) }));
      if (!mark(row.operationId, "succeeded", undefined, ["dispatching"])) return await status(row.operationId);
      // The grant and its terminal success marker are durable now. Failing to
      // erase the short-lived PKCE record must not turn that completed
      // exchange into an unknown external effect or delete its usable grant.
      // Reconciliation retries this idempotent local cleanup on the next
      // owner pass.
      try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { /* reconcile removes the transient record later */ }
      return await status(row.operationId);
    } catch (error) {
      try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { /* the durable fence remains */ }
      if (writing && !servesConnection(row.grantLocator)) try { await credentials.remove({ kind: "oauth_grant", account: row.grantLocator }); } catch { /* reconciliation will try again */ }
      // A decoded HTTP rejection is a definite failure. A timeout, socket
      // loss or process interruption may have reached the provider, so it
      // remains fenced instead of receiving an unsafe automatic retry.
      const state = error instanceof KnownOAuthExchangeFailure ? "failed" : "effect_unknown";
      const failure = error instanceof KnownOAuthExchangeFailure ? "exchange_failed" : "effect_unknown";
      if (!mark(row.operationId, state, failure, ["dispatching"])) return await status(row.operationId);
      return await status(row.operationId);
    }
  };

  /**
   * A device sign in has no callback, so each status read asks the token address once, no sooner than the provider's interval.
   * The ask goes out under the dispatch fence; a pending or slow down answer puts the operation back to waiting.
   */
  const nextDevicePoll = new Map<string, number>();
  const pollDevice = async (operationId: string): Promise<void> => {
    const row = rowFor(database, operationId);
    if (row?.lifecycleState !== "pending_callback" || !row.operationLocator || !row.grantLocator || Date.parse(row.expiresAt) <= now().getTime() || (nextDevicePoll.get(operationId) ?? 0) > now().getTime()) return;
    let privateState: { grant?: unknown; deviceCode?: unknown; tokenEndpoint?: unknown; clientId?: unknown; intervalSeconds?: unknown; revocationEndpoint?: unknown };
    try { privateState = JSON.parse(await credentials.read({ kind: "oauth_operation", account: row.operationLocator }) ?? "{}") as typeof privateState; } catch { return; }
    if (privateState.grant !== "device_code" || typeof privateState.deviceCode !== "string" || typeof privateState.tokenEndpoint !== "string" || typeof privateState.clientId !== "string") return;
    const interval = (typeof privateState.intervalSeconds === "number" ? privateState.intervalSeconds : 5) * 1000;
    if (Number(database.prepare("UPDATE oauth_operations SET lifecycle_state = 'dispatching', updated_at = ? WHERE operation_id = ? AND lifecycle_state = 'pending_callback'").run(now().toISOString(), operationId).changes) !== 1) return;
    let writing = false;
    try {
      const grant = await exchange({ kind: "device_code", subscriptionProfile: row.subscriptionProfile, tokenEndpoint: privateState.tokenEndpoint, clientId: privateState.clientId, deviceCode: privateState.deviceCode });
      if (!grant.accessToken || grant.accessToken.length > 16_384 || (grant.refreshToken !== undefined && grant.refreshToken.length > 16_384)) throw new Error("OAuth exchange returned invalid grant material");
      ownClientIds.delete(row.grantLocator);
      writing = true;
      await credentials.put({ kind: "oauth_grant", account: row.grantLocator }, JSON.stringify({ ...grant, tokenEndpoint: privateState.tokenEndpoint, clientId: privateState.clientId, ...(typeof privateState.revocationEndpoint === "string" ? { revocationEndpoint: privateState.revocationEndpoint } : {}) }));
      nextDevicePoll.delete(operationId);
      if (!mark(operationId, "succeeded", undefined, ["dispatching"])) return;
      try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { /* reconcile removes the transient record later */ }
    } catch (error) {
      const code = error instanceof KnownOAuthExchangeFailure ? error.code : undefined;
      if (code === "authorization_pending" || code === "slow_down") {
        nextDevicePoll.set(operationId, now().getTime() + interval + (code === "slow_down" ? 5000 : 0));
        mark(operationId, "pending_callback", undefined, ["dispatching"]);
        return;
      }
      nextDevicePoll.delete(operationId);
      try { await credentials.remove({ kind: "oauth_operation", account: row.operationLocator }); } catch { /* the durable fence remains */ }
      if (writing && !servesConnection(row.grantLocator)) try { await credentials.remove({ kind: "oauth_grant", account: row.grantLocator }); } catch { /* reconciliation will try again */ }
      const known = error instanceof KnownOAuthExchangeFailure;
      if (known) failureWords.set(operationId, error.message);
      if (code === "expired_token") mark(operationId, "expired", undefined, ["dispatching"]);
      else mark(operationId, known ? "failed" : "effect_unknown", !known ? "effect_unknown" : code === "access_denied" ? "provider_denied" : "exchange_failed", ["dispatching"]);
    }
  };
  /** Only a sign in still waiting is polled, so a callback mid exchange never holds a reader behind its lease. */
  const pollIfWaiting = async (operationId: string): Promise<void> => {
    if (rowFor(database, operationId)?.lifecycleState === "pending_callback") await withOperationLease(operationId, () => pollDevice(operationId)).catch(() => undefined);
  };
  const latestAuthorization = (connectionId: string): string | undefined => {
    const raw = database.prepare("SELECT operation_id FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' ORDER BY created_at DESC LIMIT 1").get(connectionId) as { operation_id?: unknown } | undefined;
    return typeof raw?.operation_id === "string" ? raw.operation_id : undefined;
  };

  owner = {
    pendingSubscriptionProfiles,
    begin: async (request) => {
      const prepared = valid(request);
      if (!prepared) throw new Error("Connect refused an invalid OAuth authorization request");
      const operationId = newId();
      // The device code is asked for first: until a page exists there is nothing to record or clean up.
      const device = request.grant === "device_code" ? await requestDeviceAuthorization({ endpoint: prepared.authorization.toString(), clientId: prepared.clientId, scopes: prepared.scopes }) : undefined;
      return await withOperationLease(operationId, async () => {
        const state = bytes(random);
        const codeVerifier = bytes(random);
        const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
        const operationLocator = credentialLocator(operationId, "oauth_operation", 1);
        const grantLocator = request.grantLocator ?? credentialLocator(operationId, "oauth_grant", 1);
        const expiresAt = new Date(now().getTime() + (device === undefined ? authorizationLifetimeMs : device.expiresInSeconds * 1000)).toISOString();
        const requestDigest = digest(JSON.stringify({ connectionId: request.connectionId ?? null, provider: prepared.provider, subscriptionProfile: prepared.subscriptionProfile, authorizationEndpoint: prepared.authorization.toString(), tokenEndpoint: prepared.token.toString(), clientId: prepared.clientId, redirectUri: prepared.redirect.toString(), scopes: prepared.scopes, authorizationParameters: prepared.authorizationParameters }));
        const stamp = now().toISOString();
        // Name the OS-store entry durably before writing it. If this process dies
        // mid-write, reconciliation knows the only material it is allowed to
        // remove; no browser/network call is held under a database transaction.
        database.prepare("INSERT INTO oauth_operations (operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code, created_at, updated_at) VALUES (?, ?, 'authorize', ?, ?, 'staging', ?, ?, ?, ?, ?, NULL, ?, ?)")
          .run(operationId, request.connectionId ?? null, prepared.provider, prepared.subscriptionProfile, operationLocator.account, grantLocator.account, digest(state), requestDigest, expiresAt, stamp, stamp);
        try {
          await credentials.put(operationLocator, JSON.stringify({ state, codeVerifier, ...(device === undefined ? {} : { grant: "device_code", deviceCode: device.deviceCode, verificationUrl: device.verificationUrl, ...(device.userCode === undefined ? {} : { userCode: device.userCode }), intervalSeconds: device.intervalSeconds }), authorizationEndpoint: prepared.authorization.toString(), tokenEndpoint: prepared.token.toString(), clientId: prepared.clientId, ...(prepared.clientSecret === undefined ? {} : { clientSecret: prepared.clientSecret }), ...(prepared.revocation === undefined ? {} : { revocationEndpoint: prepared.revocation.toString() }), redirectUri: prepared.redirect.toString(), scopes: prepared.scopes, authorizationParameters: prepared.authorizationParameters, ...(request.ownClient === true ? { ownClient: true } : {}), ...(request.issuer === undefined ? {} : { issuer: request.issuer, ...(request.issuerResponse === true ? { issuerResponse: true } : {}) }) }));
          if (!mark(operationId, "pending_callback", undefined, ["staging"])) throw new Error("Connect could not start its OAuth operation");
        } catch (error) {
          try { await credentials.remove(operationLocator); } catch { /* original durable failure is clearer */ }
          mark(operationId, "failed", "exchange_failed", ["staging"]);
          throw error;
        }
        if (device !== undefined) return { status: "authorization_pending", operationId, provider: prepared.provider, subscriptionProfile: prepared.subscriptionProfile, expiresAt, authorizationUrl: device.verificationUrl, ...(device.userCode === undefined ? {} : { userCode: device.userCode }) };
        prepared.authorization.searchParams.set("response_type", "code");
        prepared.authorization.searchParams.set("client_id", prepared.clientId);
        prepared.authorization.searchParams.set("redirect_uri", prepared.redirect.toString());
        // A provider that names no scopes is asked for none.
        if (prepared.scopes.length > 0) prepared.authorization.searchParams.set("scope", prepared.scopes.join(" "));
        prepared.authorization.searchParams.set("state", state);
        prepared.authorization.searchParams.set("code_challenge", challenge);
        prepared.authorization.searchParams.set("code_challenge_method", "S256");
        for (const [name, parameter] of Object.entries(prepared.authorizationParameters)) prepared.authorization.searchParams.set(name, parameter);
        return { status: "authorization_pending", operationId, provider: prepared.provider, subscriptionProfile: prepared.subscriptionProfile, expiresAt, authorizationUrl: prepared.authorization.toString() };
      });
    },

    complete: async (callback) => withOperationLease(callback.operationId, () => completeOperation(callback)),

    completeByState: async (callback) => {
      if (callback.state.length === 0 || callback.state.length > 512) return { status: "rejected", reason: "invalid_callback" };
      const raw = database.prepare("SELECT operation_id FROM oauth_operations WHERE state_sha256 = ? AND lifecycle_state = 'pending_callback'").get(digest(callback.state)) as { operation_id?: unknown } | undefined;
      if (typeof raw?.operation_id !== "string") return { status: "rejected", reason: "invalid_callback" };
      return await owner.complete({ operationId: raw.operation_id, ...callback });
    },

    statusForConnection: async (connectionId) => {
      const operationId = latestAuthorization(connectionId);
      if (operationId === undefined) return { status: "rejected", reason: "unknown_operation" };
      // A sign in page past its time ends here, so Sign in again starts a fresh one rather than handing back the stale address.
      await withOperationLease(operationId, () => expireAuthorization(operationId)).catch(() => undefined);
      await pollIfWaiting(operationId);
      return await status(operationId);
    },

    cancelAuthorization,
    retire: (operationId) => withOperationLease(operationId, () => expireAuthorization(operationId, true)),

    challengeForConnection: async (connectionId) => {
      const latest = latestAuthorization(connectionId);
      if (latest !== undefined) await pollIfWaiting(latest);
      const raw = database.prepare("SELECT operation_id, provider, subscription_profile, expires_at, operation_locator FROM oauth_operations WHERE connection_id = ? AND lifecycle_state IN ('pending_callback', 'dispatching') ORDER BY created_at DESC LIMIT 1").get(connectionId) as { operation_id?: unknown; provider?: unknown; subscription_profile?: unknown; expires_at?: unknown; operation_locator?: unknown } | undefined;
      const subscriptionProfile = normalizeOAuthSubscriptionProfile(typeof raw?.subscription_profile === "string" ? raw.subscription_profile : undefined);
      if (typeof raw?.operation_id !== "string" || typeof raw.provider !== "string" || subscriptionProfile === undefined || typeof raw.expires_at !== "string" || typeof raw.operation_locator !== "string") return undefined;
      const privateValue = await credentials.read({ kind: "oauth_operation", account: raw.operation_locator });
      let privateState: { state?: unknown; codeVerifier?: unknown; authorizationEndpoint?: unknown; clientId?: unknown; redirectUri?: unknown; scopes?: unknown; authorizationParameters?: unknown; grant?: unknown; verificationUrl?: unknown; userCode?: unknown };
      try { privateState = JSON.parse(privateValue ?? "{}") as typeof privateState; } catch { return undefined; }
      if (privateState.grant === "device_code") return typeof privateState.verificationUrl === "string" ? { status: "authorization_pending", operationId: raw.operation_id, provider: raw.provider, subscriptionProfile, expiresAt: raw.expires_at, authorizationUrl: privateState.verificationUrl, ...(typeof privateState.userCode === "string" ? { userCode: privateState.userCode } : {}) } : undefined;
      if (typeof privateState.state !== "string" || typeof privateState.codeVerifier !== "string" || typeof privateState.authorizationEndpoint !== "string" || typeof privateState.clientId !== "string" || typeof privateState.redirectUri !== "string" || !Array.isArray(privateState.scopes) || !privateState.scopes.every((scope) => typeof scope === "string")) return undefined;
      const parameterRecord = privateState.authorizationParameters !== undefined && typeof privateState.authorizationParameters === "object" && privateState.authorizationParameters !== null && !Array.isArray(privateState.authorizationParameters)
        ? Object.fromEntries(Object.entries(privateState.authorizationParameters).map(([name, value]) => [name, typeof value === "string" ? value : ""]))
        : {};
      const authorizationParameters = validAuthorizationParameters(parameterRecord);
      if (authorizationParameters === undefined) return undefined;
      const authorization = safeUrl(privateState.authorizationEndpoint, true);
      if (!authorization) return undefined;
      authorization.searchParams.set("response_type", "code"); authorization.searchParams.set("client_id", privateState.clientId); authorization.searchParams.set("redirect_uri", privateState.redirectUri); if (privateState.scopes.length > 0) authorization.searchParams.set("scope", privateState.scopes.join(" ")); authorization.searchParams.set("state", privateState.state); authorization.searchParams.set("code_challenge", createHash("sha256").update(privateState.codeVerifier).digest("base64url")); authorization.searchParams.set("code_challenge_method", "S256");
      for (const [name, parameter] of Object.entries(authorizationParameters)) authorization.searchParams.set(name, parameter);
      return { status: "authorization_pending", operationId: raw.operation_id, provider: raw.provider, subscriptionProfile, expiresAt: raw.expires_at, authorizationUrl: authorization.toString() };
    },

    acquire: async ({ connectionId, grantLocator, ...typed }) => {
      // A change that leaves the secret out keeps the one saved with the grant.
      const saved = typed.clientSecret === undefined ? storedGrant(await credentials.read(grantLocator).catch(() => undefined)) : undefined;
      // The saved secret goes only to the token site it was first given to.
      const client = validClientCredentials({ ...typed, clientSecret: typed.clientSecret ?? (saved?.grant === "client_credentials" && saved.tokenEndpoint !== undefined && safeUrl(saved.tokenEndpoint, true)?.origin === safeUrl(typed.tokenEndpoint, true)?.origin ? saved.clientSecret : undefined) });
      return client === undefined ? { status: "unavailable", reason: "missing_grant", detail: typeof typed.tokenEndpoint === "string" && safeUrl(typed.tokenEndpoint, true) === undefined ? "The token address must start with https, or be on this computer." : "Check the token address, client ID and secret." } : await fetchClientToken(connectionId, grantLocator, client, undefined, true);
    },

    savedClient: async (grantLocator) => {
      const current = storedGrant(await credentials.read(grantLocator).catch(() => undefined));
      const client = current?.grant === "client_credentials" ? validClientCredentials(current) : undefined;
      if (client === undefined) return undefined;
      const { clientSecret: _secret, ...saved } = client;
      return saved;
    },

    ownClientId: async (grantLocator) => {
      const known = ownClientIds.get(grantLocator.account);
      if (known !== undefined) return known.clientId;
      const current = storedGrant(await credentials.read(grantLocator).catch(() => undefined));
      if (current === undefined) return undefined;
      const clientId = current.ownClient === true ? current.clientId : undefined;
      ownClientIds.set(grantLocator.account, { clientId });
      return clientId;
    },

    ownedClients: async () => {
      // Each app comes with the source it signed in, so a reuse can stay with that source.
      const rows = database.prepare("SELECT o.grant_locator, t.source FROM oauth_operations o JOIN tool_connections t ON t.connection_id = o.connection_id WHERE o.operation_kind = 'authorize' AND o.lifecycle_state = 'succeeded' AND o.grant_locator IS NOT NULL GROUP BY o.grant_locator ORDER BY MAX(o.updated_at) DESC").all() as { grant_locator?: unknown; source?: unknown }[];
      const grants = await Promise.all(rows.map(async (row) => typeof row.grant_locator === "string" && typeof row.source === "string" ? { source: row.source, grant: storedGrant(await credentials.read({ kind: "oauth_grant", account: row.grant_locator }).catch(() => undefined)) } : undefined));
      return grants.flatMap((item) => item?.grant?.ownClient === true && item.grant.tokenEndpoint !== undefined && item.grant.clientId !== undefined && typeof item.grant.redirectUri === "string" ? [{ tokenEndpoint: item.grant.tokenEndpoint, redirectUri: item.grant.redirectUri, clientId: item.grant.clientId, ...(item.grant.clientSecret === undefined ? {} : { clientSecret: item.grant.clientSecret }), source: item.source }] : []);
    },

    maintain: async ({ connectionId, grantLocator, earlyMs, force = false, proxy }) => {
      const current = storedGrant(await credentials.read(grantLocator));
      if (current === undefined) return { status: "unavailable", reason: "missing_grant" };
      const client = current.grant === "client_credentials" ? validClientCredentials(current) : undefined;
      if (client !== undefined) return force || needsRefresh(current, now(), earlyMs) ? await renewOnce(grantLocator, () => fetchClientToken(connectionId, grantLocator, client, current, force, proxy)) : { status: "current" };
      if (!force && !needsRefresh(current, now(), earlyMs)) return { status: "current" };
      // A sign in that cannot renew still works until it runs out, however early a background pass asks. One that never runs out works until the provider refuses it.
      if (current.refreshToken === undefined || current.tokenEndpoint === undefined || current.clientId === undefined) return !force && current.expiresAt === undefined || earlyMs !== undefined && !needsRefresh(current, now()) ? { status: "current" } : { status: "unavailable", reason: "refresh_unavailable" };
      const authorization = database.prepare("SELECT provider, subscription_profile FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' AND lifecycle_state = 'succeeded' ORDER BY created_at DESC LIMIT 1").get(connectionId) as { provider?: unknown; subscription_profile?: unknown } | undefined;
      const subscriptionProfile = normalizeOAuthSubscriptionProfile(typeof authorization?.subscription_profile === "string" ? authorization.subscription_profile : undefined);
      if (typeof authorization?.provider !== "string" || subscriptionProfile === undefined) return { status: "unavailable", reason: "missing_grant" };
      const provider = authorization.provider;
      const tokenEndpoint = current.tokenEndpoint;
      const clientId = current.clientId;
      const clientSecret = current.clientSecret;
      const refreshToken = current.refreshToken;
      const operationId = newId();
      return await renewOnce(grantLocator, () => withOperationLease(operationId, async () => {
        // A caller that cannot take the fence must neither issue another token request nor use an expiring token.
        if (!takeFence(operationId, connectionId, provider, subscriptionProfile, grantLocator, digest(JSON.stringify({ connectionId, provider, subscriptionProfile, tokenEndpoint, clientId })))) return { status: "unavailable", reason: "refresh_in_progress" };
        try {
          const refreshed = await exchange({ kind: "refresh_token", subscriptionProfile, tokenEndpoint, clientId, ...(clientSecret === undefined ? {} : { clientSecret }), refreshToken, ...(proxy === undefined ? {} : { proxy }) });
          if (!refreshed.accessToken || refreshed.accessToken.length > 16_384 || (refreshed.refreshToken !== undefined && refreshed.refreshToken.length > 16_384)) throw new Error("OAuth refresh returned invalid grant material");
          await credentials.put(grantLocator, JSON.stringify({ ...refreshed, refreshToken: refreshed.refreshToken ?? refreshToken, accountId: refreshed.accountId ?? current.accountId, tokenEndpoint, clientId, ...(clientSecret === undefined ? {} : { clientSecret }), ...(current.revocationEndpoint === undefined ? {} : { revocationEndpoint: current.revocationEndpoint }), ...(current.ownClient === true ? { ownClient: true, redirectUri: current.redirectUri } : {}) }));
          if (!mark(operationId, "succeeded", undefined, ["dispatching"])) return { status: "unavailable", reason: "effect_unknown" };
          return { status: "refreshed" };
        } catch (error) {
          // Only the provider saying the grant is invalid ends it. A transport
          // loss, a timeout, a 5xx or any other refusal keeps the grant, and the
          // next call tries once more. The live connection index above keeps that
          // to one token request at a time, so a refresh token is never sent
          // twice at once. If a lost answer had rotated it, the provider refuses
          // the old one as invalid_grant and the grant ends then.
          const ended = error instanceof KnownOAuthExchangeFailure && error.grantEnded;
          // An ended sign in keeps its material without the refresh token, so the connection stays, asks to sign in again and sends nothing more.
          if (ended) try { const { refreshToken: _ended, ...kept } = current; await credentials.put(grantLocator, JSON.stringify(kept)); } catch { /* the next refusal says the same */ }
          if (!mark(operationId, error instanceof KnownOAuthExchangeFailure ? "failed" : "effect_unknown", error instanceof KnownOAuthExchangeFailure ? "exchange_failed" : "effect_unknown", ["dispatching"])) return { status: "unavailable", reason: "effect_unknown" };
          // A renewal that failed while the token still works leaves the sign in usable until it really runs out; the next pass tries again.
          if (!ended && current.expiresAt !== undefined && Date.parse(current.expiresAt) > now().getTime()) return { status: "current" };
          return { status: "unavailable", reason: ended ? "grant_ended" : "refresh_failed" };
        }
      }));
    },

    revocation: async ({ connectionId, grantLocator }) => {
      const current = storedGrant(await credentials.read(grantLocator));
      if (current?.revocationEndpoint === undefined || current.clientId === undefined) return undefined;
      const { revocationEndpoint, clientId, clientSecret } = current;
      const token = current.refreshToken ?? current.accessToken;
      const hint = `${current.refreshToken === undefined ? "access" : "refresh"}_token` as const;
      const authorization = database.prepare("SELECT provider, subscription_profile FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' ORDER BY created_at DESC LIMIT 1").get(connectionId) as { provider?: string; subscription_profile?: string } | undefined;
      // Best effort, after the local removal: the row is the Activity trace, and a failed or lost answer reads there as "the provider may still hold the grant".
      return async () => {
        const operationId = newId();
        const stamp = now().toISOString();
        try {
          database.prepare("INSERT INTO oauth_operations (operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code, created_at, updated_at) VALUES (?, ?, 'revoke', ?, ?, 'dispatching', NULL, ?, NULL, ?, ?, NULL, ?, ?)")
            .run(operationId, connectionId, authorization?.provider ?? "oauth", authorization?.subscription_profile ?? "generic_oauth", grantLocator.account, digest(JSON.stringify({ connectionId, revocationEndpoint, clientId })), stamp, stamp, stamp);
        } catch { return; }
        try {
          await revokeOAuthToken({ revocationEndpoint, token, hint, clientId, ...(clientSecret === undefined ? {} : { clientSecret }) });
          mark(operationId, "succeeded", undefined, ["dispatching"]);
        } catch (error) {
          mark(operationId, error instanceof KnownOAuthExchangeFailure ? "failed" : "effect_unknown", error instanceof KnownOAuthExchangeFailure ? "exchange_failed" : "effect_unknown", ["dispatching"]);
        }
      };
    },

    status,
    reconcileExpiredAuthorizations,

    reconcile: async () => {
      await reconcileExpiredAuthorizations();
      const rows = database.prepare("SELECT operation_id, connection_id, operation_kind, provider, subscription_profile, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code FROM oauth_operations WHERE lifecycle_state IN ('staging', 'dispatching', 'succeeded')").all() as Record<string, unknown>[];
      for (const raw of rows) {
        const row = rawToRow(raw);
        await withOperationLease(row.operationId, async () => {
          const current = rowFor(database, row.operationId);
          if (current?.lifecycleState === "staging") {
            // A staging row without a live begin lease is an interrupted
            // credential write. Remove its short-lived material before the
            // terminal CAS; a current begin has already moved to
            // pending_callback while holding the same lease and is preserved.
            if (current.operationLocator) {
              try { await credentials.remove({ kind: "oauth_operation", account: current.operationLocator }); }
              catch { throw new OAuthCleanupPendingError([current.operationId]); }
            }
            mark(current.operationId, "failed", "exchange_failed", ["staging"]);
          } else if (current?.lifecycleState === "succeeded") {
            // A prior success may have been unable to remove only its ephemeral
            // PKCE record. This is local, idempotent cleanup; never downgrade a
            // stored grant after the authorization exchange was acknowledged.
            if (current.operationLocator) try { await credentials.remove({ kind: "oauth_operation", account: current.operationLocator }); } catch { /* retry cleanup on a later owner pass */ }
          } else if (current?.lifecycleState === "dispatching") {
            // No automatic retry after a possibly-dispatched token request. An
            // interrupted refresh keeps its grant: the next call tries once with
            // the saved refresh token, and the provider ends the grant if a lost
            // answer had rotated it. An interrupted first sign in never settled, so
            // its new grant goes; a sign in again keeps the grant its connection uses.
            if (current.operationLocator) try { await credentials.remove({ kind: "oauth_operation", account: current.operationLocator }); } catch { /* retry cleanup later */ }
            if (current.grantLocator && current.operationKind !== "refresh" && !servesConnection(current.grantLocator)) try { await credentials.remove({ kind: "oauth_grant", account: current.grantLocator }); } catch { /* retry cleanup later */ }
            mark(current.operationId, "effect_unknown", "effect_unknown", ["dispatching"]);
          }
        });
      }
    },
  };
  return owner;
};
