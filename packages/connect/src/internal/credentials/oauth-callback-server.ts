import { createServer, type Server } from "node:http";
import type { OAuthOperations } from "./oauth-operations.js";
import type { OAuthSubscriptionProfile } from "../../contracts/types.js";

const isBoundTcpAddress = (value: ReturnType<Server["address"]>): value is Exclude<ReturnType<Server["address"]>, string | null> => value !== null && Object.prototype.toString.call(value) === "[object Object]";

export interface OAuthCallbackServer {
  readonly origin: string;
  readonly prepareProfile: (profile: OAuthSubscriptionProfile) => Promise<void>;
  readonly releaseProfile: (profile: OAuthSubscriptionProfile) => Promise<void>;
  readonly close: () => Promise<void>;
}

interface CallbackPair { readonly origin: string; readonly close: () => Promise<void> }
const callbackPath = (profile: OAuthSubscriptionProfile): string => profile === "codex_subscription" ? "/auth/callback" : profile === "claude_subscription" ? "/callback" : "/";

const startLoopbackPair = async (operations: OAuthOperations, port: number, profile: OAuthSubscriptionProfile, onOutcome: (outcome: Awaited<ReturnType<OAuthOperations["completeByState"]>>) => Promise<void>): Promise<CallbackPair> => {
  let origin = "";
  const makeServer = (): Server => createServer({ maxHeaderSize: 8 * 1024, requireHostHeader: true }, (request, response) => {
    void (async () => {
      const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
      if (request.method !== "GET" || request.headers.host !== new URL(origin).host) { response.writeHead(400, headers); response.end("Invalid OAuth callback."); return; }
      const address = new URL(request.url ?? "/", origin);
      const validPath = address.pathname === callbackPath(profile) || profile === "generic_oauth" && address.pathname === "/oauth/callback";
      if (!validPath || address.search.length > 4096) { response.writeHead(404, headers); response.end("Not found."); return; }
      let state = address.searchParams.get("state");
      let code = address.searchParams.get("code") ?? undefined;
      if (profile === "claude_subscription" && code !== undefined) { const fragments = code.split("#"); code = fragments[0]; if (fragments[1]) state = fragments[1]; }
      const error = address.searchParams.get("error") ?? undefined;
      if (!state || (!code && !error)) { response.writeHead(400, headers); response.end("OAuth callback is incomplete."); return; }
      const callback: { state: string; code?: string; error?: string } = { state };
      if (code) callback.code = code;
      if (error) callback.error = error;
      const outcome = await operations.completeByState(callback);
      const status = outcome.status === "succeeded" ? 200 : outcome.status === "authorization_pending" ? 202 : outcome.status === "effect_unknown" ? 502 : 400;
      response.writeHead(status, { ...headers, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer" });
      response.end(status === 200 ? "<!doctype html><title>Connect</title><p>Authorization completed. You can close this window.</p>" : "<!doctype html><title>Connect</title><p>Authorization was not completed. Return to Connect.</p>");
      void onOutcome(outcome).catch(() => undefined);
    })().catch(() => { response.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end("OAuth callback failed."); });
  });
  const ipv4 = makeServer(); const ipv6 = makeServer();
  const listen = (server: Server, host: string, listenPort: number) => new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host, port: listenPort }, resolve); });
  await listen(ipv4, "127.0.0.1", port);
  const address = ipv4.address();
  if (!isBoundTcpAddress(address)) throw new Error("Connect OAuth callback server did not bind loopback");
  origin = `http://localhost:${address.port}`;
  try { await listen(ipv6, "::1", address.port); } catch (error) { await new Promise<void>((resolve) => ipv4.close(() => resolve())); throw error; }
  const close = (server: Server) => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return { origin, close: async () => { await Promise.all([close(ipv4), close(ipv6)]); } };
};

const fixedPort = (profile: OAuthSubscriptionProfile): number | undefined => profile === "codex_subscription" ? 1455 : profile === "claude_subscription" ? 54545 : undefined;
const authorizationLifetimeMs = 10 * 60 * 1000;

export const startOAuthCallbackServer = async (operations: OAuthOperations): Promise<OAuthCallbackServer> => {
  const active = new Map<OAuthSubscriptionProfile, { readonly pair: CallbackPair; readonly expiry: NodeJS.Timeout }>();
  const releaseProfile = async (profile: OAuthSubscriptionProfile): Promise<void> => { if (profile === "generic_oauth") return; const callback = active.get(profile); if (callback === undefined) return; active.delete(profile); clearTimeout(callback.expiry); await callback.pair.close(); };
  const settle = async (outcome: Awaited<ReturnType<OAuthOperations["completeByState"]>>): Promise<void> => { if ("subscriptionProfile" in outcome) await releaseProfile(outcome.subscriptionProfile); };
  const prepareProfile = async (profile: OAuthSubscriptionProfile): Promise<void> => { const port = fixedPort(profile); if (port === undefined || active.has(profile)) return; const pair = await startLoopbackPair(operations, port, profile, settle); const expiry = setTimeout(() => { void releaseProfile(profile); }, authorizationLifetimeMs); expiry.unref(); active.set(profile, { pair, expiry }); };
  const generic = await startLoopbackPair(operations, 0, "generic_oauth", settle);
  return { origin: generic.origin, prepareProfile, releaseProfile, close: async () => { const callbacks = [...active.values()]; active.clear(); for (const callback of callbacks) clearTimeout(callback.expiry); await Promise.allSettled([generic.close(), ...callbacks.map((callback) => callback.pair.close())]); } };
};
