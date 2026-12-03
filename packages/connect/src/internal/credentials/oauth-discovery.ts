import { createHash } from "node:crypto";
import type { ConnectionCommandV1, ConnectionCredentialInputV1 } from "../../contracts/types.js";
import { parseStdioSource } from "../upstream/stdio-source.js";
import { mayCarryCredential, sendOutbound } from "../upstream/http-request.js";
import type { CredentialStore } from "./os-credential-store.js";

type OAuthInput = Extract<ConnectionCredentialInputV1, { readonly kind: "oauth" }>;
/** Why Connect cannot set up a sign in, in words the owner can act on. */
export interface SignInUnavailable { readonly cause: string; readonly fix: string }

/**
 * Clients registered with a provider ahead of time, matched on the endpoints its metadata names,
 * before any saved or newly registered client. A desktop app cannot keep a client secret, so each
 * entry is a public client. Empty until Enclavis registers one with a provider.
 */
export const knownOAuthClients: readonly { readonly authorizationEndpoint: string; readonly tokenEndpoint: string; readonly clientId: string }[] = [];

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): readonly string[] | undefined => Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
const endpoint = (value: unknown): string | undefined => typeof value === "string" && mayCarryCredential(value) ? value : undefined;
/** One parameter of a WWW-Authenticate challenge (RFC 9110 11.6.1). */
const parameter = (header: string | undefined, name: string): string | undefined => header === undefined ? undefined : new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`, "i").exec(header)?.[1];

const getJson = async (url: string): Promise<Record<string, unknown> | undefined> => {
  if (!mayCarryCredential(url)) return undefined;
  try {
    const response = await sendOutbound({ url, method: "GET", headers: { accept: "application/json" }, timeoutMs: 10_000, overallTimeoutMs: 15_000, maximumBytes: 64 * 1024 });
    const value: unknown = response.status === 200 ? JSON.parse(response.body) : undefined;
    return record(value) ? value : undefined;
  } catch { return undefined; }
};
const firstJson = async (urls: readonly string[], fits: (value: Record<string, unknown>) => boolean = () => true): Promise<Record<string, unknown> | undefined> => {
  for (const url of urls) { const value = await getJson(url); if (value !== undefined && fits(value)) return value; }
  return undefined;
};
const trimmed = (url: string): string => url.replace(/\/$/, "");

/** RFC 8414 3.1 and OpenID discovery: the path inserted after the well-known name, then OpenID's appended form. */
const serverMetadataLocations = (issuer: URL): readonly string[] => {
  const path = trimmed(issuer.pathname);
  const inserted = [`${issuer.origin}/.well-known/oauth-authorization-server${path}`, `${issuer.origin}/.well-known/openid-configuration${path}`];
  return path === "" ? inserted : [...inserted, `${issuer.origin}${path}/.well-known/openid-configuration`];
};

const probe = async (source: string): Promise<string | undefined | false> => {
  try {
    const response = await sendOutbound({ url: source, method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Enclavis Connect", version: "0.1.0" } } }), timeoutMs: 10_000, overallTimeoutMs: 15_000, maximumBytes: 64 * 1024 });
    return response.status === 401 ? response.headers["www-authenticate"] ?? "" : false;
  } catch { return false; }
};

/** RFC 7591 registration, once per provider: a saved client is used again while the callback address it names still holds. */
const clientFor = async (credentials: CredentialStore, issuer: string, server: Record<string, unknown>, redirectUri: string, host: string): Promise<{ readonly clientId: string; readonly clientSecret?: string } | SignInUnavailable> => {
  const locator = { kind: "oauth_client" as const, account: createHash("sha256").update(issuer).digest("hex").slice(0, 32) };
  try {
    const saved: unknown = JSON.parse(await credentials.read(locator) ?? "null");
    if (record(saved) && saved.redirectUri === redirectUri && typeof saved.clientId === "string") return { clientId: saved.clientId, ...(typeof saved.clientSecret === "string" ? { clientSecret: saved.clientSecret } : {}) };
  } catch { /* An unreadable saved client is replaced by a new registration. */ }
  const registration = endpoint(server.registration_endpoint);
  if (registration === undefined) return { cause: `${host} asks you to sign in, but only with an app registered there first, and it does not let Connect register one.`, fix: "Add it with a key instead, or ask its owner to allow new apps." };
  const methods = strings(server.token_endpoint_auth_methods_supported);
  const grants = strings(server.grant_types_supported);
  let answer: Record<string, unknown> | undefined;
  try {
    const response = await sendOutbound({ url: registration, method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ client_name: "Enclavis Connect", redirect_uris: [redirectUri], grant_types: grants === undefined || grants.includes("refresh_token") ? ["authorization_code", "refresh_token"] : ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: methods === undefined || methods.includes("none") ? "none" : "client_secret_post", application_type: "native" }), timeoutMs: 10_000, overallTimeoutMs: 15_000, maximumBytes: 64 * 1024 });
    const value: unknown = response.status === 200 || response.status === 201 ? JSON.parse(response.body) : undefined;
    answer = record(value) ? value : undefined;
  } catch { answer = undefined; }
  if (typeof answer?.client_id !== "string" || answer.client_id.length === 0 || answer.client_id.length > 512) return { cause: `${host} did not accept Connect as a new app.`, fix: "Try again in a moment. If it keeps happening, add it with a key instead." };
  const client = { clientId: answer.client_id, ...(typeof answer.client_secret === "string" && answer.client_secret.length > 0 ? { clientSecret: answer.client_secret } : {}) };
  await credentials.put(locator, JSON.stringify({ redirectUri, ...client }));
  return client;
};

/**
 * How to sign in to an MCP address that asks for it: RFC 9728 resource metadata, then RFC 8414 or
 * OpenID metadata for the server it names, then a client. Undefined when the address does not ask.
 */
export const discoverSignIn = async (source: string, redirectUri: string, credentials: CredentialStore, clientMetadataUrl?: string): Promise<OAuthInput | SignInUnavailable | undefined> => {
  const challenge = await probe(source);
  if (challenge === false) return undefined;
  const address = new URL(source);
  const host = address.host;
  const path = trimmed(address.pathname);
  const named = parameter(challenge, "resource_metadata");
  const resource = await firstJson(named !== undefined ? [named] : [`${address.origin}/.well-known/oauth-protected-resource${path}`, `${address.origin}/.well-known/oauth-protected-resource`]);
  if (typeof resource?.resource === "string") {
    let declared: URL | undefined; try { declared = new URL(resource.resource); } catch { declared = undefined; }
    if (declared?.origin !== address.origin || !`${path}/`.startsWith(`${trimmed(declared.pathname)}/`)) return { cause: `${host} described a different address than the one you added, so Connect did not use its sign in details.`, fix: "Check the address, then try again." };
  }
  const issuer = strings(resource?.authorization_servers)?.[0] ?? address.origin;
  let issuerUrl: URL; try { issuerUrl = new URL(issuer); } catch { return { cause: `${host} named a sign in server Connect cannot read.`, fix: "Check the address. If it is right, add it with a key instead." }; }
  const server = await firstJson(serverMetadataLocations(issuerUrl), (value) => typeof value.issuer === "string" && trimmed(value.issuer) === trimmed(issuer) && endpoint(value.authorization_endpoint) !== undefined && endpoint(value.token_endpoint) !== undefined);
  if (server === undefined) return { cause: `${host} asks you to sign in, but Connect could not find how.`, fix: "Check the address. If it is right, add it with a key instead." };
  const methods = strings(server.code_challenge_methods_supported);
  if (methods !== undefined && !methods.includes("S256")) return { cause: `${new URL(issuer).host} does not offer the protected sign in Connect uses.`, fix: "Add it with a key instead." };
  const authorizationEndpoint = endpoint(server.authorization_endpoint)!;
  const tokenEndpoint = endpoint(server.token_endpoint)!;
  const known = knownOAuthClients.find((client) => client.authorizationEndpoint === authorizationEndpoint && client.tokenEndpoint === tokenEndpoint);
  // A server that reads client metadata documents takes Connect's document address as its client id, so nothing is registered (connect-hosted-services.v1 F3).
  const client = known !== undefined ? { clientId: known.clientId } : clientMetadataUrl !== undefined && server.client_id_metadata_document_supported === true ? { clientId: clientMetadataUrl } : await clientFor(credentials, issuer, server, redirectUri, host);
  if ("cause" in client) return client;
  const scopes = (parameter(challenge, "scope")?.split(" ").filter(Boolean) ?? strings(resource?.scopes_supported) ?? []).slice(0, 32);
  const revocationEndpoint = endpoint(server.revocation_endpoint);
  // RFC 8707: the grant is asked for this address only, when the address fits an authorization parameter.
  const canonical = `${address.origin}${path}`;
  return { kind: "oauth", provider: issuerUrl.host, authorizationEndpoint, tokenEndpoint, ...client, scopes, subscriptionProfile: "generic_oauth", ...(revocationEndpoint === undefined ? {} : { revocationEndpoint }), ...(canonical.length <= 128 && /^[A-Za-z0-9._~:/ -]+$/.test(canonical) ? { authorizationParameters: { resource: canonical } } : {}) };
};

/** A tool source added by address asks Connect to find out whether it needs a sign in. Anything else adds without a credential. */
export const resolveDetectedSignIn = async (command: Extract<ConnectionCommandV1, { readonly kind: "add_tool_source" }>, redirectUri: string, credentials: CredentialStore, clientMetadataUrl?: string): Promise<ConnectionCommandV1 | SignInUnavailable> => {
  const source = command.source.trim();
  // The callback is registered in the form the authorization request sends it, so a bare origin gains its slash.
  const found = command.protocol === "mcp" && parseStdioSource(source) === undefined && mayCarryCredential(source) && redirectUri.length > 0 ? await discoverSignIn(source, new URL(redirectUri).toString(), credentials, clientMetadataUrl) : undefined;
  return found !== undefined && "cause" in found ? found : { ...command, credential: found ?? { kind: "none" } };
};
