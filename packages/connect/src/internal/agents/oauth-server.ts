import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { registerOAuthClient } from "../persistence/oauth-client-store.js";
import { readBody, send } from "./model-endpoint-primitives.js";

/** An OAuth error in the shape an OAuth client reads (RFC 6749 section 5.2). */
const refuse = (response: ServerResponse, status: number, error: string, description: string): void => send(response, status, { error, error_description: description });

const jsonOf = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** Where an MCP app that holds no pass learns how to sign in to this Connect. */
export const signInChallenge = (origin: string): string => `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;

/**
 * The sign in routes an MCP app finds by itself: the two discovery documents
 * that name this endpoint's MCP address and the routes that let an app ask for a pass.
 * They answer on the loopback endpoint only, after its Host check, so nothing here is public.
 * Returns false when the path is not one of them.
 */
export const answerSignIn = async (request: IncomingMessage, response: ServerResponse, path: string, origin: string, database: DatabaseSync): Promise<boolean> => {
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
    const asked = jsonOf(await readBody(request).catch(() => ""));
    const registered = registerOAuthClient(database, asked);
    if ("error" in registered) { refuse(response, 400, registered.error, registered.description); return true; }
    const { client } = registered;
    send(response, 201, { client_id: client.clientId, client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000), client_name: client.name, redirect_uris: client.redirectUris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
    return true;
  }
  return false;
};
