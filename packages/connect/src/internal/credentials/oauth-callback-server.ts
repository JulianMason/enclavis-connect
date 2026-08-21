import { createServer, type Server } from "node:http";
import type { OAuthOperations } from "./oauth-operations.js";

export interface OAuthCallbackServer {
  readonly origin: string;
  close(): Promise<void>;
}

/**
 * The OAuth redirect listener is intentionally not a route on the Desktop UI
 * server. A provider redirect has no Connect UI session and must never mint or
 * accept one. The provider callback proves only its own state challenge.
 */
export const startOAuthCallbackServer = async (operations: OAuthOperations): Promise<OAuthCallbackServer> => {
  let origin = "";
  const callbackServer = (): Server => {
    const server: Server = createServer({ maxHeaderSize: 8 * 1024, requireHostHeader: true }, (request, response) => {
    void (async () => {
      if (request.method !== "GET" || request.headers.host !== new URL(origin).host) { response.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end("Invalid OAuth callback."); return; }
      const address = new URL(request.url ?? "/", origin);
      if (address.pathname !== "/oauth/callback" || address.search.length > 4096) { response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end("Not found."); return; }
      const state = address.searchParams.get("state");
      const code = address.searchParams.get("code") ?? undefined;
      const error = address.searchParams.get("error") ?? undefined;
      if (!state || (!code && !error)) { response.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end("OAuth callback is incomplete."); return; }
      const outcome = await operations.completeByState({ state, ...(code ? { code } : {}), ...(error ? { error } : {}) });
      const status = outcome.status === "succeeded" ? 200 : outcome.status === "authorization_pending" ? 202 : outcome.status === "effect_unknown" ? 502 : 400;
      response.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
      response.end(status === 200 ? "<!doctype html><title>Connect</title><p>Authorization completed. You can close this window.</p>" : "<!doctype html><title>Connect</title><p>Authorization was not completed. Return to Connect.</p>");
    })().catch(() => { response.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end("OAuth callback failed."); });
    });
    server.headersTimeout = 3_000;
    server.requestTimeout = 5_000;
    server.keepAliveTimeout = 1_000;
    server.maxHeadersCount = 24;
    return server;
  };
  const ipv4 = callbackServer();
  const ipv6 = callbackServer();
  const listen = (server: Server, host: string, port: number) => new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host, port }, resolve); });
  await listen(ipv4, "127.0.0.1", 0);
  const address = ipv4.address();
  if (!address || typeof address === "string") throw new Error("Connect OAuth callback server did not bind loopback");
  try {
    await listen(ipv6, "::1", address.port);
  } catch (error) {
    await new Promise<void>((resolve) => ipv4.close(() => resolve()));
    throw error;
  }
  // Microsoft’s desktop public-client registration accepts `http://localhost`.
  // Keep both loopback families live because browsers may resolve it to either.
  origin = `http://localhost:${address.port}`;
  const close = (server: Server) => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return { origin, close: async () => { await Promise.all([close(ipv4), close(ipv6)]); } };
};
