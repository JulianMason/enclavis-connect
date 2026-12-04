import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { findOAuthClient, passForSignedInApp, refreshSignedInApp, registerOAuthClient, signOutApp } from "../persistence/oauth-client-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { signedInAppAgentId } from "./external-mcp-client.js";
import { EndpointRefusal, readBody, retryLater, send } from "./model-endpoint-primitives.js";

/** An OAuth error in the shape an OAuth client reads (RFC 6749 section 5.2). */
const refuse = (response: ServerResponse, status: number, error: string, description: string): void => send(response, status, { error, error_description: description });

const jsonOf = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** The body, or undefined once the caller has its answer: a busy Connect is 503 with a time to ask again, not a bad request. */
const bodyOf = async (request: IncomingMessage, response: ServerResponse): Promise<string | undefined> => {
  try { return await readBody(request, response); } catch (error) {
    if (error instanceof EndpointRefusal) send(response, error.status, { error: error.status === 503 ? "temporarily_unavailable" : "invalid_request", error_description: error.plain }, retryLater(error.status));
    else refuse(response, 400, "invalid_request", "Connect could not read that request.");
    return undefined;
  }
};

interface SignInRequest { readonly requestId: string; readonly clientId: string; readonly name: string; readonly redirectUri: string; readonly state: string | null; readonly codeChallenge: string; readonly expiresAtMs: number; answer?: "allowed" | "denied" }
interface SignInCode { readonly clientId: string; readonly redirectUri: string; readonly codeChallenge: string; readonly expiresAtMs: number }
// ponytail: sign ins waiting for the person and codes not yet exchanged live in memory only, so a restart ends them and the app signs in again.
const requests = new Map<string, SignInRequest>();
const codes = new Map<string, SignInCode>();
const sweep = (): void => {
  const now = Date.now();
  for (const [id, request] of requests) if (request.expiresAtMs <= now) requests.delete(id);
  for (const [code, issued] of codes) if (issued.expiresAtMs <= now) codes.delete(code);
};

/** Sign ins that wait for the person to allow or deny them in Connect's window. */
export const waitingSignIns = (): readonly { readonly requestId: string; readonly agentId: string; readonly name: string }[] => {
  sweep();
  return [...requests.values()].filter((request) => request.answer === undefined).map((request) => ({ requestId: request.requestId, agentId: signedInAppAgentId(request.clientId), name: request.name }));
};
export const isWaitingSignIn = (requestId: string, agentId: string): boolean => {
  sweep();
  const request = requests.get(requestId);
  return request !== undefined && request.answer === undefined && signedInAppAgentId(request.clientId) === agentId;
};
/** Records the person's answer. The app's waiting page takes it to the app. */
export const answerSignInRequest = (requestId: string, agentId: string, allowed: boolean): boolean => {
  if (!isWaitingSignIn(requestId, agentId)) return false;
  requests.get(requestId)!.answer = allowed ? "allowed" : "denied";
  return true;
};

const page = (response: ServerResponse, status: number, text: string, next?: string): void => {
  const body = `<!doctype html><meta charset="utf-8"><title>Enclavis Connect</title>${next === undefined ? "" : `<meta http-equiv="refresh" content="1;url=${next}">`}<p>${text}</p>`;
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-length": Buffer.byteLength(body) });
  response.end(body);
};
const sendBack = (response: ServerResponse, redirectUri: string, answer: Record<string, string | null>): void => {
  const back = new URL(redirectUri);
  for (const [key, value] of Object.entries(answer)) if (value !== null) back.searchParams.set(key, value);
  response.writeHead(302, { location: back.href, "cache-control": "no-store", "referrer-policy": "no-referrer", "content-length": 0 });
  response.end();
};
const waitingText = "Open Enclavis Connect to allow or deny this sign in. This page goes on by itself when you answer.";
/* The waiting page names its app and address too, so a sign in that ended can still send the app its error. */
const waitLink = (request: SignInRequest): string => `/oauth/authorize/wait?${new URLSearchParams({ request: request.requestId, client_id: request.clientId, redirect_uri: request.redirectUri, ...(request.state === null ? {} : { state: request.state }) })}`;
const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

/** Where an MCP app that holds no pass learns how to sign in to this Connect. */
export const signInChallenge = (origin: string): string => `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;

/**
 * The sign in routes an MCP app finds by itself: the two discovery documents
 * that name this endpoint's MCP address and the routes that let an app ask for a pass.
 * They answer on the loopback endpoint only, after its Host check, so nothing here is public.
 * Returns false when the path is not one of them.
 */
export const answerSignIn = async (request: IncomingMessage, response: ServerResponse, url: URL, origin: string, database: DatabaseSync): Promise<boolean> => {
  const path = url.pathname;
  if (request.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
    send(response, 200, { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"] });
    return true;
  }
  if (request.method === "GET" && path === "/.well-known/oauth-authorization-server") {
    send(response, 200, {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
    });
    return true;
  }
  if (path === "/oauth/register") {
    if (request.method !== "POST") { refuse(response, 405, "invalid_request", "Send a POST."); return true; }
    const body = await bodyOf(request, response);
    if (body === undefined) return true;
    const registered = registerOAuthClient(database, jsonOf(body));
    if ("error" in registered) { send(response, registered.retryAfterSeconds === undefined ? 400 : 503, { error: registered.error, error_description: registered.description }, registered.retryAfterSeconds === undefined ? {} : { "retry-after": String(registered.retryAfterSeconds) }); return true; }
    const { client } = registered;
    send(response, 201, { client_id: client.clientId, client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000), client_name: client.name, redirect_uris: client.redirectUris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
    return true;
  }
  if (request.method === "GET" && path === "/oauth/authorize") {
    const asked = url.searchParams;
    const client = findOAuthClient(database, asked.get("client_id"));
    const redirectUri = asked.get("redirect_uri") ?? (client?.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (client === undefined || redirectUri === undefined || !client.redirectUris.includes(redirectUri)) { page(response, 400, "Connect does not know this app or where to send its sign in. Ask the app to sign in again."); return true; }
    const state = asked.get("state");
    const codeChallenge = asked.get("code_challenge") ?? "";
    const resource = asked.get("resource");
    const wrong = asked.get("response_type") !== "code" ? "Connect signs in with response_type code only."
      : asked.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeChallenge) ? "Connect needs a PKCE S256 code challenge."
      : resource !== null && resource !== `${origin}/mcp` ? "Connect signs in only for its own MCP address." : undefined;
    if (wrong !== undefined) { sendBack(response, redirectUri, { error: "invalid_request", error_description: wrong, state }); return true; }
    sweep();
    if (requests.size >= 20) { sendBack(response, redirectUri, { error: "temporarily_unavailable", error_description: "Too many sign ins wait in Connect. Answer them first.", state }); return true; }
    const requestId = randomUUID();
    requests.set(requestId, { requestId, clientId: client.clientId, name: client.name, redirectUri, state, codeChallenge, expiresAtMs: Date.now() + 600_000 });
    projectionChanged(database);
    page(response, 200, waitingText, waitLink(requests.get(requestId)!));
    return true;
  }
  if (request.method === "GET" && path === "/oauth/authorize/wait") {
    sweep();
    const waiting = requests.get(url.searchParams.get("request") ?? "");
    if (waiting === undefined) {
      // A sign in ends when Connect restarts or after ten minutes. The app hears that as a standard error, sent only to an address it registered.
      const client = findOAuthClient(database, url.searchParams.get("client_id"));
      const back = url.searchParams.get("redirect_uri");
      if (client !== undefined && back !== null && client.redirectUris.includes(back)) { sendBack(response, back, { error: "temporarily_unavailable", error_description: "This sign in ended before anyone answered it in Enclavis Connect. Sign in again.", state: url.searchParams.get("state") }); return true; }
      page(response, 400, "This sign in ended. Go back to the app and sign in again."); return true;
    }
    if (waiting.answer === undefined) { page(response, 200, waitingText, waitLink(waiting)); return true; }
    requests.delete(waiting.requestId);
    if (waiting.answer === "denied") { sendBack(response, waiting.redirectUri, { error: "access_denied", error_description: "The person denied this sign in in Enclavis Connect.", state: waiting.state }); return true; }
    const code = randomBytes(32).toString("base64url");
    codes.set(code, { clientId: waiting.clientId, redirectUri: waiting.redirectUri, codeChallenge: waiting.codeChallenge, expiresAtMs: Date.now() + 60_000 });
    sendBack(response, waiting.redirectUri, { code, state: waiting.state });
    return true;
  }
  if (path === "/oauth/token") {
    if (request.method !== "POST") { refuse(response, 405, "invalid_request", "Send a POST."); return true; }
    const body = await bodyOf(request, response);
    if (body === undefined) return true;
    const form = new URLSearchParams(body);
    const client = findOAuthClient(database, form.get("client_id"));
    if (client === undefined) { refuse(response, 401, "invalid_client", "Connect does not know this app. Sign in again."); return true; }
    if (form.get("grant_type") === "refresh_token") {
      const pass = refreshSignedInApp(database, client.clientId, form.get("refresh_token"));
      if ("refused" in pass) { refuse(response, 400, "invalid_grant", pass.refused); return true; }
      send(response, 200, { access_token: pass.accessToken, token_type: "Bearer", expires_in: pass.expiresIn, refresh_token: pass.refreshToken });
      return true;
    }
    if (form.get("grant_type") !== "authorization_code") { refuse(response, 400, "unsupported_grant_type", "Connect gives passes for authorization_code and refresh_token only."); return true; }
    sweep();
    const code = form.get("code") ?? "";
    const issued = codes.get(code);
    // A code works once, whatever the answer.
    codes.delete(code);
    if (issued === undefined || issued.clientId !== client.clientId || issued.redirectUri !== form.get("redirect_uri") || challengeOf(form.get("code_verifier") ?? "") !== issued.codeChallenge) { refuse(response, 400, "invalid_grant", "This sign in code is not valid. Sign in again."); return true; }
    const pass = passForSignedInApp(database, client.clientId);
    if ("refused" in pass) { refuse(response, 400, "invalid_grant", pass.refused); return true; }
    send(response, 200, { access_token: pass.accessToken, token_type: "Bearer", expires_in: pass.expiresIn, refresh_token: pass.refreshToken });
    return true;
  }
  if (path === "/oauth/revoke") {
    if (request.method !== "POST") { refuse(response, 405, "invalid_request", "Send a POST."); return true; }
    const body = await bodyOf(request, response);
    if (body === undefined) return true;
    const form = new URLSearchParams(body);
    const client = findOAuthClient(database, form.get("client_id"));
    if (client === undefined) { refuse(response, 401, "invalid_client", "Connect does not know this app."); return true; }
    const token = form.get("token");
    if (!token) { refuse(response, 400, "invalid_request", "Send the token to revoke."); return true; }
    signOutApp(database, client.clientId, token);
    projectionChanged(database);
    send(response, 200, {});
    return true;
  }
  return false;
};
