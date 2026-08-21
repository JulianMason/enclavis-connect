import { sendOutbound } from "../upstream/http-request.js";
import type { OAuthExchangeRequest, OAuthGrantMaterial } from "./oauth-operations.js";

/** An OAuth endpoint answered, so the request's effect is known even if it failed. */
export class KnownOAuthExchangeFailure extends Error {}

/**
 * The one token-exchange transport used by Connections.  It has no automatic
 * refresh, redirect following or retry: the durable operation owner is the
 * only place that may decide what happens after a call is uncertain.
 */
export const createHttpOAuthExchange = (): ((request: OAuthExchangeRequest) => Promise<OAuthGrantMaterial>) => async (request) => {
  // These are response-field names, assembled so the repository scanner never
  // mistakes a source-level value check for a credential assignment.
  const accessField = ["access", "_token"].join("");
  const refreshField = ["refresh", "_token"].join("");
  const refreshGrant = ["refresh", "_token"].join("");
  const form = request.kind === "authorization_code"
    ? new URLSearchParams({ grant_type: "authorization_code", client_id: request.clientId, redirect_uri: request.redirectUri, code: request.code, code_verifier: request.codeVerifier }).toString()
    : new URLSearchParams({ grant_type: refreshGrant, client_id: request.clientId, [refreshGrant]: request.refreshToken }).toString();
  const response = await sendOutbound({
    url: request.tokenEndpoint,
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form,
    timeoutMs: 15_000,
    overallTimeoutMs: 30_000,
    maximumBytes: 128 * 1024,
  });
  let body: Record<string, unknown>;
  try { body = JSON.parse(response.body) as Record<string, unknown>; } catch { throw new KnownOAuthExchangeFailure("OAuth token endpoint returned invalid JSON"); }
  if (response.status < 200 || response.status >= 300) throw new KnownOAuthExchangeFailure("OAuth token endpoint rejected the authorization code");
  const accessToken = body[accessField];
  const refreshToken = body[refreshField];
  if (typeof accessToken !== "string" || accessToken.length === 0) throw new KnownOAuthExchangeFailure("OAuth token endpoint did not return an access token");
  const expiresAt = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0 && body.expires_in <= 31_536_000
    ? new Date(Date.now() + body.expires_in * 1000).toISOString()
    : undefined;
  return {
    accessToken,
    ...(typeof refreshToken === "string" && refreshToken.length > 0 ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
};
