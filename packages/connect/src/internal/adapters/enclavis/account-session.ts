import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { EnclavisAccountSnapshotV1, EnclavisAccountStateV1, EnclavisSignInChallengeV1 } from "../../../contracts/types.js";
import type { CredentialStore } from "../../credentials/os-credential-store.js";
import { credentialLocator } from "../../credentials/os-credential-store.js";
import { sendOutbound } from "../../upstream/http-request.js";
import { normalizeEnclavisDeployment } from "./deployment.js";

interface StoredGrantV1 { readonly schema: "EnclavisAccountGrantV1"; readonly deployment: string; readonly principal: string; readonly sessionGeneration: number; readonly refreshToken: string }
interface AccessGrantV1 { readonly accessToken: string; readonly expiresAtMs: number }
interface PendingSignIn { readonly state: string; readonly verifier: string; readonly expiresAtMs: number }

export interface EnclavisAccountSession {
  readonly callbackOrigin: string;
  snapshot(): EnclavisAccountSnapshotV1;
  beginSignIn(): Promise<EnclavisSignInChallengeV1>;
  accessToken(forceRefresh?: boolean): Promise<string | undefined>;
  signOut(): Promise<void>;
  close(): Promise<void>;
}

const timeoutMs = 15_000;
const challengeLifetimeMs = 10 * 60_000;
const maximumResponseBytes = 128 * 1024;
const grantLocator = (deployment: string) => credentialLocator(createHash("sha256").update(deployment).digest("hex"), "account_session", 1);
const object = (value: unknown): value is Record<string, unknown> => value !== null && Object.prototype.toString.call(value) === "[object Object]";
class EnclavisAccountEndpointError extends Error { constructor(readonly status: number) { super(`Enclavis account endpoint refused the request (${status})`); } }
class EnclavisAccountResponseError extends Error {}
const parseStored = (raw: string | undefined, deployment: string): StoredGrantV1 | undefined => {
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!object(value) || value.schema !== "EnclavisAccountGrantV1" || value.deployment !== deployment || typeof value.principal !== "string" || value.principal.length === 0 || value.principal.length > 512 || !Number.isSafeInteger(value.sessionGeneration) || Number(value.sessionGeneration) < 1 || typeof value.refreshToken !== "string" || value.refreshToken.length === 0) return undefined;
    return value as unknown as StoredGrantV1;
  } catch { return undefined; }
};
const jsonRequest = async (url: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const response = await sendOutbound({ url, method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body), timeoutMs, overallTimeoutMs: timeoutMs, maximumBytes: maximumResponseBytes });
  if (response.status < 200 || response.status >= 300) throw new EnclavisAccountEndpointError(response.status);
  let value: unknown; try { value = JSON.parse(response.body); } catch { throw new EnclavisAccountResponseError("Enclavis account endpoint returned invalid JSON"); }
  if (!object(value)) throw new EnclavisAccountResponseError("Enclavis account endpoint returned an invalid object");
  return value;
};
const revokeRemoteSession = async (deployment: string, grant: StoredGrantV1): Promise<void> => {
  const response = await sendOutbound({ url: `${deployment}/v1/connect/native/logout`, method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ schema: "EnclavisNativeLogoutRequestV1", refreshToken: grant.refreshToken }), timeoutMs, overallTimeoutMs: timeoutMs, maximumBytes: maximumResponseBytes });
  if (response.status === 401) return;
  if (response.status < 200 || response.status >= 300) throw new Error(`Enclavis account endpoint refused sign-out (${response.status})`);
  let value: unknown; try { value = JSON.parse(response.body); } catch { throw new Error("Enclavis account endpoint returned invalid sign-out JSON"); }
  if (!object(value) || value.schema !== "EnclavisNativeLogoutResultV1" || value.status !== "logged_out" || !Number.isSafeInteger(value.accountSessionGeneration) || Number(value.accountSessionGeneration) <= grant.sessionGeneration) throw new Error("Enclavis account endpoint returned an invalid sign-out result");
};
const closeServer = (server: Server): Promise<void> => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

export const startEnclavisAccountSession = async (credentials: CredentialStore, rawDeployment: string): Promise<EnclavisAccountSession> => {
  const deployment = normalizeEnclavisDeployment(rawDeployment);
  let stored = parseStored(await credentials.read(grantLocator(deployment)), deployment);
  let state: EnclavisAccountStateV1 = stored === undefined ? "signed_out" : "ready";
  let reason: string | undefined;
  let access: AccessGrantV1 | undefined;
  let pending: PendingSignIn | undefined;
  let refreshFlight: Promise<string | undefined> | undefined;
  let accessTokenRefreshes = 0;
  let origin = "";
  const server = createServer({ maxHeaderSize: 8 * 1024, requireHostHeader: true }, (request, response) => {
    void (async () => {
      const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" || request.headers.host !== new URL(origin).host) { response.writeHead(400, headers); response.end("<p>Invalid Enclavis callback.</p>"); return; }
      const url = new URL(request.url ?? "/", origin);
      const code = url.searchParams.get("code"); const returnedState = url.searchParams.get("state");
      const current = pending;
      if (url.pathname !== "/enclavis/auth/callback" || current === undefined || current.expiresAtMs <= Date.now() || returnedState !== current.state || code === null || code.length > 4096) { response.writeHead(400, headers); response.end("<p>This Enclavis sign-in is no longer valid. Return to Connect and start again.</p>"); return; }
      pending = undefined;
      let replacement: StoredGrantV1;
      let replacementAccess: AccessGrantV1;
      try {
        const token = await jsonRequest(`${deployment}/v1/connect/native/token`, { schema: "EnclavisNativeTokenRequestV1", grantType: "authorization_code", code, codeVerifier: current.verifier, redirectUri: `${origin}/enclavis/auth/callback` });
        const refreshToken = token.refreshToken; const accessToken = token.accessToken; const principal = token.principal; const sessionGeneration = token.accountSessionGeneration; const expiresIn = token.expiresIn;
        if (typeof refreshToken !== "string" || refreshToken.length === 0 || typeof accessToken !== "string" || accessToken.length === 0 || typeof principal !== "string" || principal.length === 0 || principal.length > 512 || !Number.isSafeInteger(sessionGeneration) || Number(sessionGeneration) < 1 || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 86400) throw new Error("Enclavis returned an invalid native account grant");
        replacement = { schema: "EnclavisAccountGrantV1", deployment, principal, sessionGeneration: Number(sessionGeneration), refreshToken };
        replacementAccess = { accessToken, expiresAtMs: Date.now() + expiresIn * 1000 };
      } catch {
        state = "reauth_required"; reason = "token_exchange_failed";
        response.writeHead(502, headers); response.end("<p>Enclavis could not complete sign-in. Return to Connect and try again.</p>");
        return;
      }
      try {
        await credentials.put(grantLocator(deployment), JSON.stringify(replacement));
      } catch {
        try { await revokeRemoteSession(deployment, replacement); } catch {}
        access = undefined; state = "reauth_required"; reason = "credential_store_failed";
        response.writeHead(502, headers); response.end("<p>Enclavis could not store sign-in securely. Return to Connect and try again.</p>");
        return;
      }
      stored = replacement; access = replacementAccess; state = "ready"; reason = undefined;
      response.writeHead(200, headers); response.end("<p>Enclavis sign-in completed. You can close this window.</p>");
    })().catch(() => { response.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }); response.end("Enclavis callback failed."); });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port: 0 }, resolve); });
  const address = server.address();
  if (address === null || typeof address === "string") { await closeServer(server); throw new Error("Enclavis callback did not bind loopback"); }
  origin = `http://127.0.0.1:${address.port}`;
  const snapshot = (): EnclavisAccountSnapshotV1 => ({
    schema: "EnclavisAccountSnapshotV1",
    state,
    deployment,
    ...(stored === undefined ? {} : {
      principal: stored.principal,
      profile: {
        displayName: { status: "unavailable", reason: "not_stored", provenance: "canonical_account_grant" },
        email: { status: "unavailable", reason: "not_stored", provenance: "canonical_account_grant" },
        avatarUrl: { status: "unavailable", reason: "not_stored", provenance: "canonical_account_grant" },
        workspaceIds: { status: "unavailable", reason: "not_stored", provenance: "canonical_account_grant" },
      },
    }),
    sessionGeneration: stored?.sessionGeneration ?? 0,
    accessTokenRefreshes,
    ...(reason === undefined ? {} : { reason }),
  });
  const refresh = async (): Promise<string | undefined> => {
    if (stored === undefined) return undefined;
    const current = stored;
    let token: Record<string, unknown>;
    try {
      token = await jsonRequest(`${deployment}/v1/connect/native/token`, { schema: "EnclavisNativeTokenRequestV1", grantType: "refresh_token", refreshToken: current.refreshToken });
    } catch (error) {
      access = undefined;
      if (error instanceof EnclavisAccountEndpointError && error.status !== 401) { state = "ready"; reason = "refresh_unavailable"; }
      else if (error instanceof EnclavisAccountResponseError || error instanceof EnclavisAccountEndpointError) { state = "reauth_required"; reason = "refresh_failed"; }
      else { state = "ready"; reason = "refresh_unavailable"; }
      return undefined;
    }
    const accessToken = token.accessToken; const refreshToken = token.refreshToken; const principal = token.principal; const sessionGeneration = token.accountSessionGeneration; const expiresIn = token.expiresIn;
    if (typeof accessToken !== "string" || accessToken.length === 0 || typeof principal !== "string" || principal !== current.principal || !Number.isSafeInteger(sessionGeneration) || Number(sessionGeneration) < current.sessionGeneration || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 86400) {
      access = undefined; state = "reauth_required"; reason = "refresh_failed"; return undefined;
    }
    if (typeof refreshToken === "string" && refreshToken.length > 0 || Number(sessionGeneration) !== current.sessionGeneration) {
      const replacement = { ...current, refreshToken: typeof refreshToken === "string" && refreshToken.length > 0 ? refreshToken : current.refreshToken, sessionGeneration: Number(sessionGeneration) };
      try { await credentials.put(grantLocator(deployment), JSON.stringify(replacement)); }
      catch { access = undefined; state = "reauth_required"; reason = "credential_store_failed"; return undefined; }
      stored = replacement;
    }
    access = { accessToken, expiresAtMs: Date.now() + expiresIn * 1000 }; accessTokenRefreshes = Math.min(Number.MAX_SAFE_INTEGER, accessTokenRefreshes + 1); state = "ready"; reason = undefined; return accessToken;
  };
  return {
    callbackOrigin: origin,
    snapshot,
    beginSignIn: async () => {
      const verifier = randomBytes(32).toString("base64url"); const nextState = randomBytes(32).toString("base64url"); const expiresAtMs = Date.now() + challengeLifetimeMs;
      pending = { state: nextState, verifier, expiresAtMs }; state = "authorizing"; reason = undefined;
      const url = new URL(`${deployment}/v1/connect/native/authorize`);
      url.searchParams.set("client_id", "enclavis-connect"); url.searchParams.set("redirect_uri", `${origin}/enclavis/auth/callback`); url.searchParams.set("state", nextState); url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url")); url.searchParams.set("code_challenge_method", "S256");
      return { schema: "EnclavisSignInChallengeV1", authorizationUrl: url.toString(), expiresAt: new Date(expiresAtMs).toISOString() };
    },
    accessToken: async (forceRefresh = false) => {
      if (!forceRefresh && access !== undefined && access.expiresAtMs - Date.now() > 30_000) return access.accessToken;
      return refreshFlight ??= refresh().finally(() => { refreshFlight = undefined; });
    },
    signOut: async () => {
      const grant = stored;
      if (grant === undefined) { access = undefined; pending = undefined; state = "signed_out"; reason = undefined; return; }
      await revokeRemoteSession(deployment, grant);
      access = undefined; pending = undefined; state = "reauth_required"; reason = "sign_out_cleanup_failed";
      await credentials.remove(grantLocator(deployment));
      stored = undefined; state = "signed_out"; reason = undefined;
    },
    close: () => closeServer(server),
  };
};
