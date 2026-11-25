import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "./model-endpoint-primitives.js";

/** Where an MCP app that holds no pass learns how to sign in to this Connect. */
export const signInChallenge = (origin: string): string => `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;

/**
 * The sign in routes an MCP app finds by itself: the two discovery documents
 * that name this endpoint's MCP address and the routes that let an app ask for a pass.
 * They answer on the loopback endpoint only, after its Host check, so nothing here is public.
 * Returns false when the path is not one of them.
 */
export const answerSignIn = async (request: IncomingMessage, response: ServerResponse, path: string, origin: string): Promise<boolean> => {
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
  return false;
};
