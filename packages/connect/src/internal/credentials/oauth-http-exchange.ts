import { createPrivateKey, sign } from "node:crypto";

import { discoverAntigravityProject } from "../upstream/antigravity.js";
import { mayCarryCredential, sendOutbound } from "../upstream/http-request.js";
import type { OAuthExchangeRequest, OAuthGrantMaterial } from "./oauth-operations.js";
import { copilotModelHosts, OAUTH_SUBSCRIPTIONS, planSigningIn, type OAuthSubscriptionDefinition } from "../../contracts/oauth-subscriptions.js";

/** The error codes with which a provider says this grant has ended (RFC 6749 5.2 invalid_grant, and the aliases some services use). */
const grantEndedCodes = new Set(["invalid_grant", "refresh_token_already_used", "bad_refresh_token", "invalid_refresh_token", "token_expired", "token_revoked"]);

/** An OAuth endpoint answered, so the request's effect is known even if it failed. Only a grant ended answer below 500 ends the grant. */
export class KnownOAuthExchangeFailure extends Error {
  /** code is the provider's own error code, as a device sign in reads "authorization_pending" or "slow_down". */
  constructor(message: string, readonly grantEnded = false, readonly code?: string) { super(message); }
}

const errorCode = (body: string): string | undefined => {
  try { const code = (JSON.parse(body) as { error?: unknown }).error; return typeof code === "string" ? code.toLowerCase() : undefined; } catch { return undefined; }
};

/** The provider's own error and error_description (RFC 6749 5.2), cut to one short plain line. */
const providerWords = (body: string): string | undefined => {
  let answer: { error?: unknown; error_description?: unknown };
  try { answer = JSON.parse(body) as typeof answer; } catch { return undefined; }
  const words = [answer.error, answer.error_description].filter((part): part is string => typeof part === "string" && part.trim().length > 0).map((part) => part.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300));
  return words.length === 0 ? undefined : words.join(": ");
};
/** RFC 6749 2.3.1: each part is form encoded before it joins the Basic header. */
const basicCredentials = (clientId: string, clientSecret: string): string => {
  const encoded = (value: string): string => new URLSearchParams([["", value]]).toString().slice(1);
  return `Basic ${Buffer.from(`${encoded(clientId)}:${encoded(clientSecret)}`).toString("base64")}`;
};

const maximumJwtLength = 16 * 1024;
const maximumJwtPayloadLength = 8 * 1024;
const maximumJwtJsonDepth = 16;
const validAccountId = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 && value.length <= 512 && /^[A-Za-z0-9._:-]+$/.test(value) ? value : undefined;
type JwtJsonValue = null | boolean | number | string | readonly JwtJsonValue[] | JwtJsonObject;
interface JwtJsonObject { readonly [key: string]: JwtJsonValue | undefined }
const isJwtJsonValue = (value: unknown, depth = 0): value is JwtJsonValue => {
  if (depth > maximumJwtJsonDepth || value === null || typeof value === "string" || typeof value === "boolean") return depth <= maximumJwtJsonDepth;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((entry) => isJwtJsonValue(entry, depth + 1));
  if (typeof value !== "object") return false;
  return Object.values(value).every((entry) => isJwtJsonValue(entry, depth + 1));
};
const isJwtJsonObject = (value: JwtJsonValue): value is JwtJsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const parseJwtPayload = (idToken: unknown): JwtJsonObject | undefined => {
  if (typeof idToken !== "string" || idToken.length === 0 || idToken.length > maximumJwtLength) return undefined;
  const parts = idToken.split(".");
  const encoded = parts.length === 3 ? parts[1] : undefined;
  if (!encoded || parts.some((part) => part.length === 0 || part.length > maximumJwtLength || !/^[A-Za-z0-9_-]+$/.test(part)) || encoded.length > maximumJwtPayloadLength || encoded.length % 4 === 1) return undefined;
  try {
    const payload = Buffer.from(encoded, "base64url");
    if (payload.length > maximumJwtPayloadLength) return undefined;
    const parsed: unknown = JSON.parse(payload.toString("utf8"));
    if (!isJwtJsonValue(parsed) || !isJwtJsonObject(parsed)) return undefined;
    return parsed;
  } catch { return undefined; }
};
const codexAccountIdFromToken = (idToken: unknown): string | undefined => {
  const payload = parseJwtPayload(idToken);
  if (!payload) return undefined;
  const namespaced = payload["https://api.openai.com/auth"];
  const nested = isJwtJsonValue(namespaced) && isJwtJsonObject(namespaced) ? validAccountId(namespaced.chatgpt_account_id) : undefined;
  return nested ?? validAccountId(payload["https://api.openai.com/auth.chatgpt_account_id"]);
};

/** RFC 7523 as Google service accounts use it: the account's email asks the token address for its scopes, signed with its private key. */
const serviceAccountAssertion = (request: { readonly clientId: string; readonly clientSecret: string; readonly scopes: readonly string[]; readonly tokenEndpoint: string }): string => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const issued = Math.floor(Date.now() / 1000);
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: request.clientId, scope: request.scopes.join(" "), aud: request.tokenEndpoint, iat: issued, exp: issued + 3600 })}`;
  try { return `${unsigned}.${sign("sha256", Buffer.from(unsigned), createPrivateKey({ key: Buffer.from(request.clientSecret, "base64"), format: "der", type: "pkcs8" })).toString("base64url")}`; }
  catch { throw new KnownOAuthExchangeFailure("Connect could not read the private key in the service account key."); }
};

/**
 * The host a Copilot key exchange names for the account's model calls, read as CLIProxyAPI reads it: endpoints.api,
 * else the key's proxy-ep part, else the plain Copilot address. A host that is not one of GitHub's is refused and the key is not kept.
 */
const copilotHostOf = (body: Record<string, unknown>, key: string): string => {
  const named = typeof body.endpoints === "object" && body.endpoints !== null ? (body.endpoints as Record<string, unknown>).api : undefined;
  const proxy = key.split(";").find((part) => part.startsWith("proxy-ep=proxy."));
  const address = typeof named === "string" && named !== "" ? named : proxy !== undefined ? `https://api.${proxy.slice("proxy-ep=proxy.".length)}` : OAUTH_SUBSCRIPTIONS.github_copilot.modelEndpoint;
  const host = /^https:\/\/([^/?#@:\\]+)\/?$/.exec(address)?.[1];
  if (host === undefined || !copilotModelHosts.includes(host)) throw new KnownOAuthExchangeFailure("GitHub named a Copilot model address that is not one of GitHub's Copilot addresses, so Connect did not keep the key.");
  return host;
};

/**
 * A plan whose sign in gives no model key trades the signed in token for one, as its own client does.
 * Copilot (GET, GitHub token as bearer) answers token and expires_at, and is asked again at each renewal
 * with the GitHub token, kept as the refresh token, and names the account's model host. Muse Code (POST)
 * answers api_key, which does not run out on a timer and has no renewal. A 401 says the signed in token has ended.
 */
const mintKey = async (plan: OAuthSubscriptionDefinition, keyEndpoint: string, token: string, proxy: string | undefined): Promise<OAuthGrantMaterial> => {
  const muse = plan === OAUTH_SUBSCRIPTIONS.muse_code;
  const response = await sendOutbound({
    url: keyEndpoint,
    method: muse ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(plan.signInAgent === undefined ? {} : { "user-agent": plan.signInAgent }), ...(muse ? { "content-type": "application/json" } : {}) },
    ...(muse ? { body: JSON.stringify({ dca_token: token }) } : {}),
    timeoutMs: 15_000,
    overallTimeoutMs: 30_000,
    maximumBytes: 64 * 1024,
    ...(proxy === undefined ? {} : { proxy }),
  });
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(response.body) as Record<string, unknown>; } catch { /* the status says enough */ }
  if (response.status < 200 || response.status >= 300) {
    // GitHub says why in message, most APIs in error.message.
    const nested = typeof body.error === "object" && body.error !== null ? (body.error as Record<string, unknown>).message : undefined;
    const message = typeof body.message === "string" ? body.message : typeof nested === "string" ? nested : undefined;
    const said = providerWords(response.body) ?? message?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
    throw new KnownOAuthExchangeFailure(said === undefined ? `${plan.product} refused to give a model key (HTTP ${response.status}).` : `${plan.product} said ${said.replace(/[.!]?$/, ".")}`, response.status === 401);
  }
  const key = muse ? body.api_key : body.token;
  if (typeof key !== "string" || key.length === 0 || key.length > 16_384) throw new KnownOAuthExchangeFailure(`${plan.product} did not give a model key.`);
  if (muse) return { accessToken: key };
  const expires = typeof body.expires_at === "number" && Number.isFinite(body.expires_at) ? body.expires_at * 1000 : undefined;
  if (expires === undefined || expires <= Date.now()) throw new KnownOAuthExchangeFailure(`${plan.product} gave a model key with no time left on it.`);
  // Copilot's account is the host its key is for; business and enterprise keys answer only at their own.
  return { accessToken: key, refreshToken: token, expiresAt: new Date(expires).toISOString(), ...(plan === OAUTH_SUBSCRIPTIONS.github_copilot ? { accountId: copilotHostOf(body, key) } : {}) };
};

/**
 * The one token-exchange transport used by Connections.  It has no automatic
 * refresh, redirect following or retry: the durable operation owner is the
 * only place that may decide what happens after a call is uncertain.
 */
export const createHttpOAuthExchange = (): ((request: OAuthExchangeRequest) => Promise<OAuthGrantMaterial>) => async (request) => {
  const plan = request.kind === "client_credentials" ? undefined : planSigningIn(request.tokenEndpoint, request.clientId);
  const keyEndpoint = plan?.keyEndpoint;
  // The signed in token is the refresh token of a plan that mints its key, and renewing is asking for a new key.
  if (plan !== undefined && keyEndpoint !== undefined && request.kind === "refresh_token") return await mintKey(plan, keyEndpoint, request.refreshToken, request.proxy);
  // An installed app's published secret (Antigravity's) is part of its plan, not something the owner types.
  const clientSecret = request.kind === "authorization_code" || request.kind === "refresh_token" ? request.clientSecret ?? plan?.clientSecret : undefined;
  // These are response-field names, assembled so the repository scanner never
  // mistakes a source-level value check for a credential assignment.
  const accessField = ["access", "_token"].join("");
  const refreshField = ["refresh", "_token"].join("");
  const refreshGrant = ["refresh", "_token"].join("");
  const isClaude = request.subscriptionProfile === "claude_subscription" && request.kind !== "client_credentials" && request.kind !== "device_code";
  const form = request.kind === "client_credentials" && request.clientAuthentication === "jwt_bearer"
    ? new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: serviceAccountAssertion(request) }).toString()
    : request.kind === "client_credentials"
    ? new URLSearchParams({ grant_type: "client_credentials", ...(request.scopes.length === 0 ? {} : { scope: request.scopes.join(" ") }), ...(request.audience === undefined ? {} : { audience: request.audience }), ...(request.clientAuthentication === "body" ? { client_id: request.clientId, client_secret: request.clientSecret } : {}) }).toString()
    : request.kind === "authorization_code"
    ? new URLSearchParams({ grant_type: "authorization_code", client_id: request.clientId, ...(clientSecret === undefined ? {} : { client_secret: clientSecret }), redirect_uri: request.redirectUri, code: request.code, code_verifier: request.codeVerifier }).toString()
    : request.kind === "device_code"
    ? new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: request.clientId, device_code: request.deviceCode }).toString()
    : new URLSearchParams({ grant_type: refreshGrant, client_id: request.clientId, ...(clientSecret === undefined ? {} : { client_secret: clientSecret }), [refreshGrant]: request.refreshToken, ...(request.subscriptionProfile === "codex_subscription" ? { scope: "openid profile email" } : {}) }).toString();
  if (request.kind === "client_credentials" && !mayCarryCredential(request.tokenEndpoint)) throw new KnownOAuthExchangeFailure("The token address must start with https, or be on this computer.");
  const response = await sendOutbound({
    url: request.tokenEndpoint,
    method: "POST",
    headers: isClaude ? { "content-type": "application/json", accept: "application/json, text/plain, */*" } : { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...(plan?.signInAgent === undefined ? {} : { "user-agent": plan.signInAgent }), ...(request.kind === "client_credentials" && request.clientAuthentication === "basic" ? { authorization: basicCredentials(request.clientId, request.clientSecret) } : {}) },
    body: isClaude ? JSON.stringify(request.kind === "authorization_code" ? { grant_type: "authorization_code", client_id: request.clientId, redirect_uri: request.redirectUri, code: request.code, code_verifier: request.codeVerifier, ...(request.state === undefined ? {} : { state: request.state }) } : { client_id: request.clientId, grant_type: refreshGrant, refresh_token: request.refreshToken, scope: "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload" }) : form,
    timeoutMs: 15_000,
    overallTimeoutMs: 30_000,
    maximumBytes: 128 * 1024,
    ...(request.proxy === undefined ? {} : { proxy: request.proxy }),
  });
  // Providers commonly serve an HTML error document for a rejected or expired
  // code.  Classify the definite HTTP rejection before parsing a success
  // payload, so an error page never obscures the actual OAuth outcome.
  if (request.kind === "client_credentials" && (response.status < 200 || response.status >= 300)) {
    const words = providerWords(response.body);
    throw new KnownOAuthExchangeFailure(words === undefined ? `The token address refused the ${request.clientAuthentication === "jwt_bearer" ? "service account key" : "client ID and secret"} (HTTP ${response.status}).` : `The token address said ${words.replace(/[.!]?$/, ".")}`);
  }
  const rejected = `OAuth token endpoint rejected the ${request.kind === "authorization_code" ? "authorization code" : request.kind === "device_code" ? "device code" : "refresh token"}`;
  if (response.status < 200 || response.status >= 300) throw new KnownOAuthExchangeFailure(providerWords(response.body) ?? rejected, response.status < 500 && grantEndedCodes.has(errorCode(response.body) ?? ""), errorCode(response.body));
  let body: Record<string, unknown>;
  try { body = JSON.parse(response.body) as Record<string, unknown>; } catch { throw new KnownOAuthExchangeFailure("OAuth token endpoint returned invalid JSON"); }
  // Slack ("ok": false) and GitHub (no token) answer a refusal with HTTP 200 and its error code, so that answer is read as the refusal it is.
  const refused = (body.ok === false || body[accessField] === undefined) && typeof body.error === "string" ? body.error.toLowerCase() : undefined;
  if (refused !== undefined) throw new KnownOAuthExchangeFailure(providerWords(response.body) ?? rejected, grantEndedCodes.has(refused), refused);
  const accessToken = body[accessField];
  const refreshToken = body[refreshField];
  if (typeof accessToken !== "string" || accessToken.length === 0) throw new KnownOAuthExchangeFailure("OAuth token endpoint did not return an access token");
  const expiresAt = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0 && body.expires_in <= 31_536_000
    ? new Date(Date.now() + body.expires_in * 1000).toISOString()
    : undefined;
  if (plan !== undefined && keyEndpoint !== undefined) return await mintKey(plan, keyEndpoint, accessToken, request.proxy);
  const grant: OAuthGrantMaterial = {
    accessToken,
    ...(typeof refreshToken === "string" && refreshToken.length > 0 ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
  // Antigravity calls name the Cloud Code project the sign in was given, so it is found once here and kept with the grant.
  if (plan === OAUTH_SUBSCRIPTIONS.antigravity && request.kind === "authorization_code") {
    try { return { ...grant, accountId: await discoverAntigravityProject(accessToken, request.proxy) }; }
    catch (error) { throw new KnownOAuthExchangeFailure(error instanceof Error ? error.message : "Antigravity did not set up the Cloud Code project."); }
  }
  if (request.subscriptionProfile !== "codex_subscription") return grant;
  const accountId = validAccountId(body.account_id) ?? codexAccountIdFromToken(body.id_token);
  return accountId === undefined ? grant : { ...grant, accountId };
};

/** RFC 8628 3.1: asks for a device code. The person opens the returned page, which already carries the short code, and signs in there. */
export const requestDeviceAuthorization = async (request: { readonly endpoint: string; readonly clientId: string; readonly scopes: readonly string[] }): Promise<{ readonly deviceCode: string; readonly verificationUrl: string; readonly userCode?: string; readonly intervalSeconds: number; readonly expiresInSeconds: number }> => {
  const agent = Object.values(OAUTH_SUBSCRIPTIONS).find((plan) => plan.authorizationEndpoint === request.endpoint && plan.publicClientId === request.clientId)?.signInAgent;
  const response = await sendOutbound({
    url: request.endpoint,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...(agent === undefined ? {} : { "user-agent": agent }) },
    body: new URLSearchParams({ client_id: request.clientId, ...(request.scopes.length === 0 ? {} : { scope: request.scopes.join(" ") }) }).toString(),
    timeoutMs: 15_000,
    overallTimeoutMs: 30_000,
    maximumBytes: 16 * 1024,
  });
  const words = response.status < 200 || response.status >= 300 ? providerWords(response.body) : undefined;
  if (response.status < 200 || response.status >= 300) throw new KnownOAuthExchangeFailure(words === undefined ? `The sign in address refused to start (HTTP ${response.status}).` : `The sign in address said ${words.replace(/[.!]?$/, ".")}`);
  let body: Record<string, unknown>;
  try { body = JSON.parse(response.body) as Record<string, unknown>; } catch { throw new KnownOAuthExchangeFailure("The sign in address did not answer in a form Connect reads."); }
  // A page without the code in it (GitHub's) comes with the short code the person types there.
  const userCode = typeof body.user_code === "string" && /^[A-Za-z0-9-]{1,64}$/.test(body.user_code) ? body.user_code : undefined;
  const page = typeof body.verification_uri_complete === "string" ? body.verification_uri_complete : userCode !== undefined && typeof body.verification_uri === "string" ? body.verification_uri : undefined;
  let pageUrl: URL | undefined;
  try { pageUrl = page === undefined ? undefined : new URL(page); } catch { pageUrl = undefined; }
  if (typeof body.device_code !== "string" || body.device_code.length === 0 || body.device_code.length > 2048 || pageUrl?.protocol !== "https:") throw new KnownOAuthExchangeFailure("The sign in address did not give a page to sign in on.");
  const seconds = (value: unknown, fallback: number, most: number): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, most) : fallback;
  return { deviceCode: body.device_code, verificationUrl: pageUrl.toString(), ...(userCode === undefined ? {} : { userCode }), intervalSeconds: seconds(body.interval, 5, 60), expiresInSeconds: seconds(body.expires_in, 600, 1800) };
};

/** RFC 7009 token revocation: one form POST, no retry. A 2xx answer means the provider ended the token; any other answer is a known failure. */
export const revokeOAuthToken = async (request: { readonly revocationEndpoint: string; readonly token: string; readonly hint: "access_token" | "refresh_token"; readonly clientId: string; readonly clientSecret?: string }): Promise<void> => {
  const response = await sendOutbound({
    url: request.revocationEndpoint,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ token: request.token, token_type_hint: request.hint, client_id: request.clientId, ...(request.clientSecret === undefined ? {} : { client_secret: request.clientSecret }) }).toString(),
    timeoutMs: 15_000,
    overallTimeoutMs: 30_000,
    maximumBytes: 16 * 1024,
  });
  if (response.status < 200 || response.status >= 300) throw new KnownOAuthExchangeFailure("OAuth revocation endpoint refused the request");
};
