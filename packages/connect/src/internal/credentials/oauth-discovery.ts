import { createHash } from "node:crypto";
import type { ConnectionCommandV1, ConnectionCredentialInputV1, OAuthClientSetupV1, ToolProtocolV1 } from "../../contracts/types.js";
import { parseStdioSource } from "../upstream/stdio-source.js";
import { mayCarryCredential, sendOutbound } from "../upstream/http-request.js";
import { discoveryDocument } from "../protocols/google-discovery.js";
import type { CredentialStore } from "./os-credential-store.js";
import type { OwnedOAuthClient } from "./oauth-operations.js";
import { clientSetupFor, compactGoogleScopes, googleAuthorizationParameters, googleIssuer } from "./oauth-client-setup.js";

type OAuthInput = Extract<ConnectionCredentialInputV1, { readonly kind: "oauth" }>;
/** Why Connect cannot set up a sign in, in words the owner can act on, and how to register an app when that is the fix. */
export interface SignInUnavailable { readonly cause: string; readonly fix: string; readonly clientSetup?: OAuthClientSetupV1 }
/** An app the owner registered with the provider themselves. */
type SuppliedClient = { readonly clientId: string; readonly clientSecret?: string };
/**
 * The owner's own apps: one typed for this sign in, and those that signed in a grant Connect still keeps.
 * A typed app is kept only with the grant it signs in, so a mistyped one is never offered again.
 */
export interface OwnClients { readonly supplied?: SuppliedClient; readonly owned?: () => Promise<readonly OwnedOAuthClient[]> }
/** A sign in found from a provider's metadata. `ownClient` marks a client the owner registered, kept with the grant once it works. */
/** `issuer` and `issuerResponse` carry RFC 9207: the issuer its metadata names, and whether it says every answer names it. */
export type FoundSignIn = OAuthInput & { readonly ownClient?: true; readonly issuer?: string; readonly issuerResponse?: true };
type FoundClient = SuppliedClient & { readonly ownClient?: true };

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

/**
 * The client for one provider: the owner's own app when they give one, keeping the saved secret when they give only
 * the same client ID; else an own app that already signed in through this token address and callback; else a saved
 * registration while the callback address it names still holds; else one RFC 7591 registration.
 * A kept app or registration is reused only for a source on the same site it signed in, so a source that
 * names another provider's server cannot borrow an app the owner made for that provider.
 */
const clientFor = async (credentials: CredentialStore, issuer: string, server: Record<string, unknown>, redirectUri: string, source: string, scopes: readonly string[], { supplied, owned }: OwnClients): Promise<FoundClient | SignInUnavailable> => {
  const { host, origin } = new URL(source);
  const locator = { kind: "oauth_client" as const, account: createHash("sha256").update(issuer).update("\n").update(origin).digest("hex").slice(0, 32) };
  const tokenEndpoint = endpoint(server.token_endpoint);
  const own = (await owned?.().catch(() => []) ?? []).filter((client) => client.tokenEndpoint === tokenEndpoint && client.redirectUri === redirectUri && URL.parse(client.source)?.origin === origin);
  const keptSecret = supplied?.clientSecret === undefined ? own.find((client) => client.clientId === supplied?.clientId)?.clientSecret : undefined;
  if (supplied !== undefined) return { ...supplied, ...(keptSecret === undefined ? {} : { clientSecret: keptSecret }), ownClient: true };
  const first = own[0];
  if (first !== undefined) return { clientId: first.clientId, ...(first.clientSecret === undefined ? {} : { clientSecret: first.clientSecret }), ownClient: true };
  try {
    const saved: unknown = JSON.parse(await credentials.read(locator) ?? "null");
    if (record(saved) && saved.redirectUri === redirectUri && typeof saved.clientId === "string") return { clientId: saved.clientId, ...(typeof saved.clientSecret === "string" ? { clientSecret: saved.clientSecret } : {}) };
  } catch { /* An unreadable saved client is replaced by a new registration. */ }
  const registration = endpoint(server.registration_endpoint);
  if (registration === undefined) {
    const clientSetup = clientSetupFor([issuer, endpoint(server.authorization_endpoint), tokenEndpoint, source], host, redirectUri, scopes.length > 0 ? scopes : strings(server.scopes_supported) ?? []);
    const service = clientSetup.guide === "slack" ? "Slack" : clientSetup.guide === "google" ? "Google" : host;
    return { cause: `${service} asks you to sign in with an app you register there first. It does not let Connect register one.`, fix: `Register your own app, then give Connect its client ID${clientSetup.guide === "slack" ? "" : " and secret"}.`, clientSetup };
  }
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
const discoverSignIn = async (source: string, redirectUri: string, credentials: CredentialStore, clientMetadataUrl: string | undefined, clients: OwnClients): Promise<FoundSignIn | SignInUnavailable | undefined> => {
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
  const scopes = (parameter(challenge, "scope")?.split(" ").filter(Boolean) ?? strings(resource?.scopes_supported) ?? []).slice(0, 32);
  // RFC 8707: the grant is asked for this address only, when the address fits an authorization parameter.
  const canonical = `${address.origin}${path}`;
  return await signInThrough(issuer, source, scopes, redirectUri, credentials, clientMetadataUrl, clients, canonical.length <= 128 && /^[A-Za-z0-9._~:/ -]+$/.test(canonical) ? { authorizationParameters: { resource: canonical } } : {});
};

/**
 * A Discovery document names the scopes it needs but no sign in server. Google's serves every API under
 * googleapis.com; any other host serves its own. Its operations may live on another Google host, so the
 * grant is sent there too, and that is shown to the owner before they approve.
 */
const discoverGoogleSignIn = async (source: string, redirectUri: string, credentials: CredentialStore, clients: OwnClients): Promise<FoundSignIn | SignInUnavailable | undefined> => {
  const document = await discoveryDocument(source);
  const declared = document?.auth;
  const scopes = record(declared) && record(declared.oauth2) && record(declared.oauth2.scopes) ? compactGoogleScopes(Object.keys(declared.oauth2.scopes)) : [];
  if (scopes.length === 0) return undefined;
  const address = new URL(source);
  const google = (host: string): boolean => host === "googleapis.com" || host.endsWith(".googleapis.com");
  let root: URL | undefined; try { root = new URL(String(document?.rootUrl)); } catch { root = undefined; }
  // Only a host the source shares, or another Google API host for a Google source, may receive the grant.
  const audience = root === undefined || root.origin === address.origin || !(root.hostname === address.hostname || google(address.hostname) && google(root.hostname)) ? undefined : root.origin;
  return await signInThrough(google(address.hostname) ? googleIssuer : address.origin, source, scopes, redirectUri, credentials, undefined, clients, { authorizationParameters: googleAuthorizationParameters, ...(audience === undefined ? {} : { deliveryAudience: audience }) });
};

/** Signs in through the server an issuer describes in its RFC 8414 or OpenID metadata. */
const signInThrough = async (issuer: string, source: string, scopes: readonly string[], redirectUri: string, credentials: CredentialStore, clientMetadataUrl: string | undefined, clients: OwnClients, extra: Pick<OAuthInput, "authorizationParameters" | "deliveryAudience">): Promise<FoundSignIn | SignInUnavailable> => {
  const host = new URL(source).host;
  let issuerUrl: URL; try { issuerUrl = new URL(issuer); } catch { return { cause: `${host} named a sign in server Connect cannot read.`, fix: "Check the address. If it is right, add it with a key instead." }; }
  const server = await firstJson(serverMetadataLocations(issuerUrl), (value) => typeof value.issuer === "string" && trimmed(value.issuer) === trimmed(issuer) && endpoint(value.authorization_endpoint) !== undefined && endpoint(value.token_endpoint) !== undefined);
  if (server === undefined) return { cause: `${host} asks you to sign in, but Connect could not find how.`, fix: "Check the address. If it is right, add it with a key instead." };
  const methods = strings(server.code_challenge_methods_supported);
  if (methods !== undefined && !methods.includes("S256")) return { cause: `${new URL(issuer).host} does not offer the protected sign in Connect uses.`, fix: "Add it with a key instead." };
  const authorizationEndpoint = endpoint(server.authorization_endpoint)!;
  const tokenEndpoint = endpoint(server.token_endpoint)!;
  const known = knownOAuthClients.find((client) => client.authorizationEndpoint === authorizationEndpoint && client.tokenEndpoint === tokenEndpoint);
  // A server that reads client metadata documents takes Connect's document address as its client id, so nothing is registered (connect-hosted-services.v1 F3).
  const client = clients.supplied === undefined && known !== undefined ? { clientId: known.clientId } : clients.supplied === undefined && clientMetadataUrl !== undefined && server.client_id_metadata_document_supported === true ? { clientId: clientMetadataUrl } : await clientFor(credentials, issuer, server, redirectUri, source, scopes, clients);
  if ("cause" in client) return client;
  const revocationEndpoint = endpoint(server.revocation_endpoint);
  return { kind: "oauth", provider: issuerUrl.host, authorizationEndpoint, tokenEndpoint, ...client, scopes, subscriptionProfile: "generic_oauth", ...(revocationEndpoint === undefined ? {} : { revocationEndpoint }), ...extra, issuer: server.issuer as string, ...(server.authorization_response_iss_parameter_supported === true ? { issuerResponse: true as const } : {}) };
};

/** How a tool source signs in, found from its address: an MCP server's metadata, or the scopes a Discovery document names. */
export const findSignIn = async (protocol: ToolProtocolV1, source: string, redirectUri: string, credentials: CredentialStore, clientMetadataUrl?: string, clients: OwnClients = {}): Promise<FoundSignIn | SignInUnavailable | undefined> => {
  if (parseStdioSource(source) !== undefined || !mayCarryCredential(source) || redirectUri.length === 0) return undefined;
  // The callback is registered in the form the authorization request sends it, so a bare origin gains its slash.
  const callback = new URL(redirectUri).toString();
  return protocol === "mcp" ? await discoverSignIn(source, callback, credentials, clientMetadataUrl, clients) : protocol === "discovery" ? await discoverGoogleSignIn(source, callback, credentials, clients) : undefined;
};

/** The app a command names, when it names one. */
export const suppliedClient = ({ clientId, clientSecret }: { readonly clientId?: string; readonly clientSecret?: string }): SuppliedClient | undefined =>
  clientId === undefined ? undefined : { clientId, ...(clientSecret === undefined ? {} : { clientSecret }) };

/** A tool source added by address asks Connect to find out whether it needs a sign in. Anything else adds without a credential. */
export const resolveDetectedSignIn = async (command: Extract<ConnectionCommandV1, { readonly kind: "add_tool_source" }>, redirectUri: string, credentials: CredentialStore, clientMetadataUrl?: string, owned?: OwnClients["owned"]): Promise<ConnectionCommandV1 | SignInUnavailable> => {
  const found = await findSignIn(command.protocol, command.source.trim(), redirectUri, credentials, clientMetadataUrl, { supplied: suppliedClient(command.credential.kind === "detect" ? command.credential : {}), owned });
  return found !== undefined && "cause" in found ? found : { ...command, credential: found ?? { kind: "none" } };
};
