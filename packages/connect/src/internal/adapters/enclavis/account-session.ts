import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { EnclavisAccountSnapshotV1, EnclavisAccountStateV1, EnclavisSignInChallengeV1 } from "../../../contracts/types.js";
import type { CredentialStore } from "../../credentials/os-credential-store.js";
import { credentialLocator } from "../../credentials/os-credential-store.js";
import { sendOutbound } from "../../upstream/http-request.js";
import { normalizeEnclavisDeployment } from "./deployment.js";

/** A rotation is recorded before each step so a restart replays the same request instead of forking the session family. */
interface RotationV1 { readonly rotationRequestId: string; readonly deliveryId?: string; readonly pendingValue?: string }
/** With `authorizationId` the grant is a sign-in delivery stored before its ack: no principal or refresh value yet, and the ack is replayed until it is promoted or refused. */
interface StoredGrantV2 { readonly schema: "EnclavisAccountGrantV2"; readonly deployment: string; readonly principal?: string; readonly sessionGeneration: number; readonly refreshToken?: string; readonly rotation?: RotationV1; readonly authorizationId?: string }
interface AccessGrantV1 { readonly accessToken: string; readonly expiresAtMs: number }
/** `epoch` is the authentication epoch the sign-in began in; `priorState` and `priorReason` are what a cancel restores. */
interface PendingSignIn { readonly authorizationId: string; readonly state: string; readonly verifier: string; readonly rotationRequestId: string; readonly expiresAtMs: number; readonly epoch: number; readonly priorState: EnclavisAccountStateV1; readonly priorReason: string | undefined }
export type EnclavisSignInOutcomeV1 = "completed" | "invalid" | "exchange_failed" | "store_failed";
interface PendingDeliveryV1 { readonly deliveryId: string; readonly pendingValue: string }

export interface EnclavisAccountSession {
  readonly callbackOrigin: string;
  snapshot(): EnclavisAccountSnapshotV1;
  beginSignIn(): Promise<EnclavisSignInChallengeV1>;
  accessToken(forceRefresh?: boolean): Promise<string | undefined>;
  signOut(): Promise<void>;
  /** Ends the sign in in progress and restores what it replaced; a browser finishing it later is refused and nothing is stored. */
  cancelSignIn(): void;
  /** Finishes the sign in in progress with the code its consent returned, as the loopback callback does; a state that is not the pending attempt's is refused. */
  finishSignIn(code: string, state: string): Promise<EnclavisSignInOutcomeV1>;
  /** Called each time a sign in completes. */
  onSignedIn(listener: () => void): void;
  close(): Promise<void>;
}

const nativeClientId = "enclavis_macos";
const callbackPath = "/enclavis/auth/callback";
const timeoutMs = 15_000;
const challengeLifetimeMs = 10 * 60_000;
const maximumResponseBytes = 128 * 1024;
const object = (value: unknown): value is Record<string, unknown> => value !== null && Object.prototype.toString.call(value) === "[object Object]";
const text = (value: unknown, maximum = 4096): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum;
const rotationRequestId = () => `rrq_v1.${randomBytes(32).toString("base64url")}`;
class EnclavisAccountEndpointError extends Error { constructor(readonly status: number) { super(`Enclavis account endpoint refused the request (${status})`); } }
class EnclavisAccountResponseError extends Error {}
/** A sign-in that a sign-out refused or overtook; the control surface answers it with its own code. */
export class EnclavisSigningOutError extends Error { constructor() { super("Enclavis sign out cancelled this sign in"); } }
const parseStored = (raw: string | undefined, deployment: string): StoredGrantV2 | undefined => {
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!object(value) || value.schema !== "EnclavisAccountGrantV2" || value.deployment !== deployment || !Number.isSafeInteger(value.sessionGeneration) || Number(value.sessionGeneration) < 0) return undefined;
    const rotation = value.rotation;
    if (value.authorizationId === undefined ? !text(value.principal, 512) || !text(value.refreshToken) : !text(value.authorizationId, 64) || value.principal !== undefined || value.refreshToken !== undefined || !object(rotation) || rotation.deliveryId === undefined) return undefined;
    if (rotation !== undefined && (!object(rotation) || !text(rotation.rotationRequestId, 64) || (rotation.deliveryId === undefined) !== (rotation.pendingValue === undefined) || rotation.deliveryId !== undefined && (!text(rotation.deliveryId, 64) || !text(rotation.pendingValue, 256)))) return undefined;
    return value as unknown as StoredGrantV2;
  } catch { return undefined; }
};
/** POSTs `body`, or GETs when there is none. */
const send = async (url: string, body: Record<string, unknown> | undefined, bearer?: string): Promise<Record<string, unknown>> => {
  const response = await sendOutbound({ url, method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", accept: "application/json", ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }) }, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs, overallTimeoutMs: timeoutMs, maximumBytes: maximumResponseBytes });
  if (response.status < 200 || response.status >= 300) throw new EnclavisAccountEndpointError(response.status);
  let value: unknown; try { value = JSON.parse(response.body); } catch { throw new EnclavisAccountResponseError("Enclavis account endpoint returned invalid JSON"); }
  if (!object(value)) throw new EnclavisAccountResponseError("Enclavis account endpoint returned an invalid object");
  return value;
};
const pendingDelivery = (value: Record<string, unknown>, nativeAuthorizationId: string | null): PendingDeliveryV1 => {
  if (value.schema_version !== "pending-session-delivery.v1" || value.status !== "pending_ack" || !text(value.delivery_id, 64) || !text(value.pending_value, 256) || value.credential_channel !== "macos_companion_refresh" || (value.native_authorization_id ?? null) !== nativeAuthorizationId) throw new EnclavisAccountResponseError("Enclavis returned an invalid session delivery");
  return { deliveryId: value.delivery_id, pendingValue: value.pending_value };
};
/** Activates a staged refresh value; a replay of an acknowledged delivery mints a fresh access token. */
const acknowledgeDelivery = async (deployment: string, delivery: PendingDeliveryV1, rotationRequestIdValue: string, nativeAuthorizationId: string | null): Promise<AccessGrantV1 & { readonly principal: string; readonly sessionGeneration: number }> => {
  const value = await send(`${deployment}/v1/auth/session-deliveries/${encodeURIComponent(delivery.deliveryId)}/ack`, { pending_value: delivery.pendingValue, rotation_request_id: rotationRequestIdValue, native_authorization_id: nativeAuthorizationId });
  const accessToken = value.access_token; const expiresIn = value.expires_in;
  if (value.schema_version !== "acknowledged-session-delivery.v1" || value.status !== "acknowledged" || value.delivery_id !== delivery.deliveryId || value.credential_channel !== "macos_companion_refresh" || !text(accessToken, 8192) || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 86400) throw new EnclavisAccountResponseError("Enclavis returned an invalid access grant");
  // The bearer is Enclavis's own signed claims; the account and its generation are what the remote channel handshake answers with.
  let claims: unknown; try { claims = JSON.parse(Buffer.from(accessToken.split(".")[0] ?? "", "base64url").toString("utf8")); } catch { claims = undefined; }
  if (!object(claims) || !text(claims.account_id, 512) || !Number.isSafeInteger(claims.security_generation) || Number(claims.security_generation) < 0) throw new EnclavisAccountResponseError("Enclavis returned an access grant without an account");
  return { accessToken, expiresAtMs: Date.now() + expiresIn * 1000, principal: claims.account_id, sessionGeneration: Number(claims.security_generation) };
};
/** Revokes the whole companion session family the bearer belongs to; an already revoked bearer is already signed out. */
const revokeRemoteSession = async (deployment: string, accessToken: string): Promise<void> => {
  try { await send(`${deployment}/v1/auth/logout`, {}, accessToken); }
  catch (error) { if (!(error instanceof EnclavisAccountEndpointError && error.status === 401)) throw error; }
};
const closeServer = (server: Server): Promise<void> => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

export const accountSessionLocator = (installationIdentity: string, deployment: string) =>
  credentialLocator(createHash("sha256").update(JSON.stringify([installationIdentity, deployment])).digest("hex"), "account_session", 1);

export const startEnclavisAccountSession = async (credentials: CredentialStore, installationIdentity: string, rawDeployment: string, signInOrigin: string): Promise<EnclavisAccountSession> => {
  const deployment = normalizeEnclavisDeployment(rawDeployment);
  // The Keychain is shared by every installation of this macOS user; scoping the grant to one installation, whose owner lock admits one daemon, keeps one writer per refresh family.
  const grantLocator = accountSessionLocator(installationIdentity, deployment);
  const authorizations = `${deployment}/v1/auth/native/authorizations`;
  let stored = parseStored(await credentials.read(grantLocator), deployment);
  let state: EnclavisAccountStateV1 = stored === undefined ? "signed_out" : stored.authorizationId === undefined ? "ready" : "authorizing";
  let reason: string | undefined;
  let access: AccessGrantV1 | undefined;
  let pending: PendingSignIn | undefined;
  // The sign-in whose code is being exchanged, so a cancel during the exchange still knows what to restore.
  let exchanging: PendingSignIn | undefined;
  let refreshFlight: Promise<string | undefined> | undefined;
  // Concurrent sign-outs share one flight, so sign-out stays in progress until every caller has settled.
  let signOutFlight: Promise<void> | undefined;
  // Sign-out advances the epoch before it awaits anything, so a sign-in begun or completed under an older epoch can never outlive it.
  let epoch = 0;
  let accessTokenRefreshes = 0;
  let origin = "";
  let displayName: string | undefined;
  let signedIn = (): void => undefined;
  // The account's own name or email from its profile; an internal id is never a label.
  const loadDisplayName = (token: string, principal: string): void => {
    void send(`${deployment}/v1/auth/me`, undefined, token).then((me) => {
      if (stored?.principal === principal) displayName = [me.display_name, me.email].find((value): value is string => text(value, 256) && value !== me.user_id && value !== me.account_id);
    }, () => {});
  };
  const store = async (grant: StoredGrantV2): Promise<void> => { await credentials.put(grantLocator, JSON.stringify(grant)); stored = grant; };
  // The attempt this state answers, while it is still the one in progress.
  const live = (returnedState: string | null): PendingSignIn | undefined => pending !== undefined && pending.expiresAtMs > Date.now() && returnedState === pending.state ? pending : undefined;
  // The loopback callback and the linked web finish the same way: code ack, exchange with this Connect's own verifier, store before the ack.
  const complete = async (code: string | null, returnedState: string | null): Promise<EnclavisSignInOutcomeV1> => {
    const current = live(returnedState);
    if (current === undefined || code === null || code.length === 0 || code.length > 128) return "invalid";
    pending = undefined; exchanging = current;
    const authorization = `${authorizations}/${encodeURIComponent(current.authorizationId)}`;
    let delivery: PendingDeliveryV1;
    let voided = false;
    try {
      await send(`${authorization}/code-ack`, { authorization_code: code });
      delivery = pendingDelivery(await send(`${authorization}/exchange`, { client_id: nativeClientId, authorization_code: code, redirect_uri: `${origin}${callbackPath}`, state: current.state, code_verifier: current.verifier, rotation_request_id: current.rotationRequestId }), current.authorizationId);
    } catch {
      exchanging = undefined;
      if (current.epoch === epoch) { state = "reauth_required"; reason = "token_exchange_failed"; }
      return "exchange_failed";
    }
    // The delivery is stored before the ack activates it, so a crash in between replays the ack instead of losing the refresh value.
    const token = await serialized(async () => {
      exchanging = undefined;
      if (current.epoch !== epoch) { voided = true; return undefined; }
      try { await store({ schema: "EnclavisAccountGrantV2", deployment, sessionGeneration: 0, authorizationId: current.authorizationId, rotation: { rotationRequestId: current.rotationRequestId, ...delivery } }); }
      catch { access = undefined; state = "reauth_required"; reason = "credential_store_failed"; return undefined; }
      displayName = undefined;
      return refresh();
    });
    if (voided) return "invalid";
    if (token === undefined) return reason === "credential_store_failed" ? "store_failed" : "exchange_failed";
    signedIn();
    return "completed";
  };
  const pages: Readonly<Record<EnclavisSignInOutcomeV1, readonly [number, string]>> = {
    completed: [200, "<p>Enclavis sign in completed. You can close this window.</p>"],
    invalid: [400, "<p>This Enclavis sign in is no longer valid. Return to Connect and start again.</p>"],
    exchange_failed: [502, "<p>Enclavis could not complete sign in. Return to Connect and try again.</p>"],
    store_failed: [502, "<p>Enclavis could not store sign in securely. Return to Connect and try again.</p>"],
  };
  const server = createServer({ maxHeaderSize: 8 * 1024, requireHostHeader: true }, (request, response) => {
    void (async () => {
      const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" || request.headers.host !== new URL(origin).host) { response.writeHead(400, headers); response.end("<p>Invalid Enclavis callback.</p>"); return; }
      const url = new URL(request.url ?? "/", origin);
      const returnedState = url.searchParams.get("state");
      const current = live(returnedState);
      if (url.pathname !== callbackPath || current === undefined) { response.writeHead(pages.invalid[0], headers); response.end(pages.invalid[1]); return; }
      // A cancel restores what the sign-in replaced, unless something newer has already replaced that.
      if (url.searchParams.get("error") === "access_denied") { pending = undefined; if (state === "authorizing") { state = current.priorState; reason = current.priorReason; } response.writeHead(200, headers); response.end("<p>Enclavis sign in was cancelled. You can close this window.</p>"); return; }
      const [status, page] = pages[await complete(url.searchParams.get("code"), returnedState)];
      response.writeHead(status, headers); response.end(page);
    })().catch(() => { response.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }); response.end("Enclavis callback failed."); });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port: 0 }, resolve); });
  const address = server.address();
  if (address === null || typeof address === "string") { await closeServer(server); throw new Error("Enclavis callback did not bind loopback"); }
  origin = `http://127.0.0.1:${address.port}`;
  const unstored = { status: "unavailable", reason: "not_stored", provenance: "canonical_account_grant" } as const;
  const snapshot = (): EnclavisAccountSnapshotV1 => ({
    schema: "EnclavisAccountSnapshotV1",
    state,
    deployment,
    signInOrigin,
    ...(stored?.principal === undefined ? {} : {
      principal: stored.principal,
      profile: {
        displayName: displayName === undefined ? unstored : { status: "available", value: displayName, provenance: "canonical_account_response" },
        email: unstored,
        avatarUrl: unstored,
        workspaceIds: unstored,
      },
    }),
    displayName,
    sessionGeneration: stored?.sessionGeneration ?? 0,
    accessTokenRefreshes,
    ...(reason === undefined ? {} : { reason }),
  });
  const refresh = async (): Promise<string | undefined> => {
    if (stored === undefined) return undefined;
    let current = stored;
    let granted: Awaited<ReturnType<typeof acknowledgeDelivery>> | undefined;
    let delivered = false;
    try {
      if (current.rotation === undefined) await store(current = { ...current, rotation: { rotationRequestId: rotationRequestId() } });
      let rotation = current.rotation as RotationV1;
      if (rotation.deliveryId === undefined) {
        const delivery = pendingDelivery(await send(`${deployment}/v1/auth/refresh`, { refresh_token: current.refreshToken, rotation_request_id: rotation.rotationRequestId }), null);
        await store(current = { ...current, rotation: rotation = { ...rotation, ...delivery } });
      }
      delivered = true;
      granted = await acknowledgeDelivery(deployment, { deliveryId: rotation.deliveryId as string, pendingValue: rotation.pendingValue as string }, rotation.rotationRequestId, current.authorizationId ?? null);
      if (current.principal !== undefined && (granted.principal !== current.principal || granted.sessionGeneration < current.sessionGeneration)) { access = undefined; state = "reauth_required"; reason = "refresh_failed"; return undefined; }
      await store({ schema: "EnclavisAccountGrantV2", deployment, principal: granted.principal, sessionGeneration: granted.sessionGeneration, refreshToken: rotation.pendingValue as string });
    } catch (error) {
      access = undefined;
      const signingIn = current.authorizationId !== undefined;
      const refused = error instanceof EnclavisAccountEndpointError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
      // A refused ack never succeeds on replay. Enclavis refuses an expired delivery and one it acknowledged before a crash alike, so the
      // predecessor may already be consumed and presenting it again would revoke the whole session family: drop the grant instead.
      if (delivered && granted === undefined && (refused || signingIn && error instanceof EnclavisAccountResponseError)) {
        try { await credentials.remove(grantLocator); } catch { state = "reauth_required"; reason = "credential_store_failed"; return undefined; }
        stored = undefined; displayName = undefined; state = signingIn ? "signed_out" : "reauth_required"; reason = signingIn ? "token_exchange_failed" : "refresh_failed"; return undefined;
      }
      // A sign-in is not usable until its grant is stored: keep the delivery for replay and offer sign-in again.
      if (signingIn) { state = "reauth_required"; reason = granted === undefined ? "token_exchange_failed" : "credential_store_failed"; return undefined; }
      if (error instanceof EnclavisAccountEndpointError && error.status !== 401) { state = "ready"; reason = "refresh_unavailable"; }
      else if (error instanceof EnclavisAccountResponseError || error instanceof EnclavisAccountEndpointError) { state = "reauth_required"; reason = "refresh_failed"; }
      else { state = "ready"; reason = "refresh_unavailable"; }
      return undefined;
    }
    if (displayName === undefined) loadDisplayName(granted.accessToken, granted.principal);
    access = { accessToken: granted.accessToken, expiresAtMs: granted.expiresAtMs };
    if (current.authorizationId === undefined) accessTokenRefreshes = Math.min(Number.MAX_SAFE_INTEGER, accessTokenRefreshes + 1);
    state = "ready"; reason = undefined; return granted.accessToken;
  };
  // Every grant write, sign-in promotion and sign-out runs in one queue, so none of them can overwrite or resurrect another's grant.
  const serialized = (work: () => Promise<string | undefined>): Promise<string | undefined> => {
    const flight: Promise<string | undefined> = (refreshFlight ?? Promise.resolve(undefined)).catch(() => undefined).then(work).finally(() => { if (refreshFlight === flight) refreshFlight = undefined; });
    return refreshFlight = flight;
  };
  const cachedToken = (): string | undefined => access !== undefined && access.expiresAtMs - Date.now() > 30_000 ? access.accessToken : undefined;
  const accessToken = async (forceRefresh = false): Promise<string | undefined> => {
    if (signOutFlight !== undefined) return undefined;
    const cached = forceRefresh ? undefined : cachedToken();
    if (cached !== undefined) return cached;
    // A refresh that settles after sign-out began must not hand its token to a caller.
    const token = await (refreshFlight ?? serialized(refresh));
    return signOutFlight === undefined ? token : undefined;
  };
  if (stored?.authorizationId !== undefined) void accessToken();
  return {
    callbackOrigin: origin,
    snapshot,
    beginSignIn: async () => {
      // Refused before preparation is sent: a sign-in started during sign-out must not outlive it.
      if (signOutFlight !== undefined) throw new EnclavisSigningOutError();
      const started = epoch;
      const verifier = randomBytes(32).toString("base64url"); const nextState = randomBytes(32).toString("base64url"); const nextRotation = rotationRequestId();
      const prepared = await send(authorizations, { client_id: nativeClientId, redirect_uri: `${origin}${callbackPath}`, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: nextState, rotation_request_id: nextRotation });
      const authorizationId = prepared.authorization_id; const expiresAtMs = Math.min(Date.now() + challengeLifetimeMs, Date.parse(String(prepared.expires_at)));
      let browser: URL; try { browser = new URL(String(prepared.browser_authorization_url)); } catch { throw new EnclavisAccountResponseError("Enclavis returned an invalid sign in page"); }
      // Only the deployment's own sign-in page is opened: exact origin, path and query keys.
      if (prepared.schema_version !== "native-authorization-preparation.v1" || !text(authorizationId, 64) || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now() || browser.origin !== signInOrigin || browser.username || browser.password || browser.hash || browser.pathname !== "/connect/authorize" || [...browser.searchParams.keys()].sort().join("&") !== "authorization_id&state" || browser.searchParams.get("authorization_id") !== authorizationId || browser.searchParams.get("state") !== nextState) throw new EnclavisAccountResponseError("Enclavis returned an invalid sign in page");
      if (signOutFlight !== undefined || started !== epoch) throw new EnclavisSigningOutError();
      const prior = pending ?? exchanging ?? { priorState: state, priorReason: reason };
      pending = { authorizationId, state: nextState, verifier, rotationRequestId: nextRotation, expiresAtMs, epoch: started, priorState: prior.priorState, priorReason: prior.priorReason }; state = "authorizing"; reason = undefined;
      return { schema: "EnclavisSignInChallengeV1", authorizationUrl: browser.toString(), expiresAt: new Date(expiresAtMs).toISOString() };
    },
    accessToken,
    // Sign-out waits for any refresh already running and no new one starts until it settles; a sign-out already running is joined, not repeated.
    signOut: () => {
      if (signOutFlight !== undefined) return signOutFlight;
      epoch += 1; pending = undefined;
      const flight: Promise<void> = serialized(async () => {
        if (stored === undefined) { access = undefined; state = "signed_out"; reason = undefined; return undefined; }
        const token = cachedToken() ?? await refresh();
        if (token === undefined && state !== "reauth_required") throw new Error("Enclavis could not be reached to sign out");
        if (token !== undefined) await revokeRemoteSession(deployment, token);
        access = undefined; state = "reauth_required"; reason = "sign_out_cleanup_failed";
        await credentials.remove(grantLocator);
        stored = undefined; displayName = undefined; state = "signed_out"; reason = undefined;
        return undefined;
      }).then(() => undefined).finally(() => { signOutFlight = undefined; });
      return signOutFlight = flight;
    },
    // The epoch advances like a sign-out's so an exchange already under way stores nothing, but the stored grant is kept.
    cancelSignIn: () => {
      const current = pending ?? exchanging;
      epoch += 1; pending = undefined; exchanging = undefined;
      if (current !== undefined && state === "authorizing") { state = current.priorState; reason = current.priorReason; }
    },
    finishSignIn: (code, returned) => complete(code, returned),
    onSignedIn: (listener) => { signedIn = listener; },
    close: () => closeServer(server),
  };
};
