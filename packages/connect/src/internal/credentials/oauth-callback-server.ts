import { createServer, type Server } from "node:http";
import type { OAuthOperations } from "./oauth-operations.js";
import type { OAuthSubscriptionProfile } from "../../contracts/types.js";
import { rememberedPort, rememberPort } from "../agents/loopback-address.js";

const isBoundTcpAddress = (value: ReturnType<Server["address"]>): value is Exclude<ReturnType<Server["address"]>, string | null> => value !== null && Object.prototype.toString.call(value) === "[object Object]";

export interface OAuthCallbackServer {
  readonly origin: string;
  readonly prepareProfile: (profile: OAuthSubscriptionProfile) => Promise<void>;
  readonly releaseProfile: (profile: OAuthSubscriptionProfile) => Promise<void>;
  readonly close: () => Promise<void>;
}

interface CallbackPair { readonly origin: string; readonly close: () => Promise<void> }
interface ActiveCallback { readonly token: symbol; readonly pair: CallbackPair; readonly expiry: NodeJS.Timeout }
/** Also what `sign-in finish` prints for the same refusal. */
export const otherServerText = "Connect did not use this sign in. The answer did not come from the sign in server Connect asked. Start the sign in again in Connect.";
const callbackPath = (profile: OAuthSubscriptionProfile): string => profile === "codex_subscription" ? "/auth/callback" : profile === "claude_subscription" ? "/callback" : "/";

const startLoopbackPair = async (operations: OAuthOperations, port: number, profile: OAuthSubscriptionProfile, onOutcome: (outcome: Awaited<ReturnType<OAuthOperations["completeByState"]>>) => Promise<void>): Promise<CallbackPair> => {
  let origin = "";
  const makeServer = (): Server => createServer({ maxHeaderSize: 8 * 1024, requireHostHeader: true }, (request, response) => {
    void (async () => {
      const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
      const address = new URL(request.url ?? "/", origin);
      const validPath = address.pathname === callbackPath(profile);
      // A client named by its metadata document comes back on 127.0.0.1 (connect-hosted-services.v1 F3), so that host is taken on the generic callback path only.
      const loopbackIp = profile === "generic_oauth" && validPath && request.headers.host === `127.0.0.1:${new URL(origin).port}`;
      if (request.method !== "GET" || request.headers.host !== new URL(origin).host && !loopbackIp) { response.writeHead(400, headers); response.end("Invalid OAuth callback."); return; }
      if (!validPath || address.search.length > 4096) { response.writeHead(404, headers); response.end("Not found."); return; }
      let state = address.searchParams.get("state");
      let code = address.searchParams.get("code") ?? undefined;
      if (profile === "claude_subscription" && code !== undefined) { const fragments = code.split("#"); code = fragments[0]; if (fragments[1]) state = fragments[1]; }
      const error = address.searchParams.get("error") ?? undefined;
      if (!state || (!code && !error)) { response.writeHead(400, headers); response.end("OAuth callback is incomplete."); return; }
      const callback: { state: string; code?: string; error?: string; iss?: string } = { state };
      const iss = address.searchParams.get("iss");
      if (iss !== null) callback.iss = iss;
      if (code) callback.code = code;
      if (error) callback.error = error;
      const outcome = await operations.completeByState(callback);
      // The browser asked well when the token address refused or did not answer: that is the provider's failure, not a bad request.
      // RFC 9207: an answer that names another sign in server, or none where its server always names itself, may come from a mix up.
      const otherServer = outcome.status === "rejected" && outcome.reason === "issuer_mismatch";
      const status = outcome.status === "succeeded" ? 200 : outcome.status === "authorization_pending" ? 202 : otherServer ? 403 : outcome.status === "effect_unknown" || outcome.status === "failed" && outcome.reason === "exchange_failed" ? 502 : 400;
      response.writeHead(status, { ...headers, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer" });
      response.end(status === 200 ? "<!doctype html><title>Connect</title><p>Authorization completed. You can close this window.</p>" : otherServer ? `<!doctype html><title>Connect</title><p>${otherServerText}</p>` : "<!doctype html><title>Connect</title><p>Authorization was not completed. Return to Connect.</p>");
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

/** `addressFile` keeps the generic callback on one port across starts, so an app the owner registered with it keeps working. */
export const startOAuthCallbackServer = async (operations: OAuthOperations, initialProfiles: readonly OAuthSubscriptionProfile[] = [], addressFile?: string): Promise<OAuthCallbackServer> => {
  const active = new Map<OAuthSubscriptionProfile, ActiveCallback>();
  const releaseProfile = async (profile: OAuthSubscriptionProfile, token?: symbol): Promise<void> => {
    if (profile === "generic_oauth") return;
    const callback = active.get(profile);
    if (callback === undefined || (token !== undefined && callback.token !== token)) return;
    active.delete(profile);
    clearTimeout(callback.expiry);
    await callback.pair.close();
  };
  const settle = async (profile: OAuthSubscriptionProfile, token: symbol, outcome: Awaited<ReturnType<OAuthOperations["completeByState"]>>): Promise<void> => {
    if ("subscriptionProfile" in outcome) await releaseProfile(outcome.subscriptionProfile, token);
  };
  const prepareProfile = async (profile: OAuthSubscriptionProfile): Promise<void> => {
    const port = fixedPort(profile);
    if (port === undefined) return;
    // A restored listener may still be active when a fresh authorization is
    // begun. Replace it so its old fixed ten-minute timer cannot close the
    // fresh callback server during the retry.
    await releaseProfile(profile);
    const token = Symbol(profile);
    const pair = await startLoopbackPair(operations, port, profile, (outcome) => settle(profile, token, outcome));
    const expiry = setTimeout(() => { void releaseProfile(profile, token); }, authorizationLifetimeMs);
    expiry.unref();
    active.set(profile, { token, pair, expiry });
  };
  const remembered = rememberedPort(addressFile);
  const startGeneric = (port: number) => startLoopbackPair(operations, port, "generic_oauth", async () => undefined);
  // A port another program took since is given up for a new one; the owner then registers the new callback.
  const generic = remembered.kind === "port" ? await startGeneric(remembered.port).catch(() => startGeneric(0)) : await startGeneric(0);
  try { rememberPort(addressFile, Number(new URL(generic.origin).port)); } catch { /* Unwritten, the next start takes a new port, as before this file existed. */ }
  const close = async (): Promise<void> => { const callbacks = [...active.values()]; active.clear(); for (const callback of callbacks) clearTimeout(callback.expiry); await Promise.allSettled([generic.close(), ...callbacks.map((callback) => callback.pair.close())]); };
  try {
    for (const profile of new Set(initialProfiles)) await prepareProfile(profile);
  } catch (error) {
    await close();
    throw error;
  }
  return { origin: generic.origin, prepareProfile, releaseProfile, close };
};
