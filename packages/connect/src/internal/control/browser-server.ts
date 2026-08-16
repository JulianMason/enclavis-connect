import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import type { ProductProjection } from "../projection/product-projection.js";
import { uiAssets } from "../../ui-assets.js";
import { lifecycleCommand } from "../host/lifecycle-actions.js";
import { runOwnedCommand } from "../../../../../scripts/bounded-io.mjs";

const ticketTtlMs = 60_000;
const sessionTtlMs = 15 * 60_000;
const maxBodyBytes = 8 * 1024;
type Capability = { expiresAt: number };

export interface BrowserServer {
  readonly origin: string;
  issueTicket(): string;
  close(): Promise<void>;
}

const headers = (contentType: string): Record<string, string> => ({
  "content-type": contentType,
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
});

const send = (response: ServerResponse, status: number, body: string, contentType = "application/json"): void => {
  response.writeHead(status, { ...headers(contentType), "content-length": Buffer.byteLength(body) });
  response.end(body);
};

const body = (request: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let value = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    value += chunk;
    if (Buffer.byteLength(value) > maxBodyBytes) { request.destroy(); reject(new Error("request body exceeded 8 KiB")); }
  });
  request.on("end", () => resolve(value));
  request.on("error", reject);
});

const bearer = (request: IncomingMessage): string | undefined => {
  const value = request.headers.authorization;
  return typeof value === "string" && /^Bearer [A-Za-z0-9_-]{43}$/.test(value) ? value.slice(7) : undefined;
};

export const startBrowserServer = async (projection: ProductProjection, database: OwnerDatabase): Promise<BrowserServer> => {
  const tickets = new Map<string, Capability>();
  const sessions = new Map<string, Capability>();
  let origin = "";
  const status = async (): Promise<ControlStatusV1> => {
    const product = await projection.snapshot();
    if (!validateProductProjection(product)) throw new Error("daemon projection violated ProductProjectionV1 invariants");
    return { schema: "ControlStatusV1", product, database: { owner: "connectd", schemaVersion: database.schemaVersion }, credentialStore: inspectCredentialStore(), browser: { origin, transport: "authenticated-same-origin" } };
  };
  const valid = (map: Map<string, Capability>, value: string | undefined): boolean => {
    if (!value) return false;
    const entry = map.get(value);
    if (!entry || entry.expiresAt <= Date.now()) { if (entry) map.delete(value); return false; }
    return true;
  };
  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (request, response) => {
    void (async () => {
      if (request.headers.host !== new URL(origin).host) { send(response, 400, JSON.stringify({ error: "invalid_host" })); return; }
      const path = new URL(request.url ?? "/", origin).pathname;
      if (path === "/" || path === "/index.html") { if (request.method !== "GET") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; } send(response, 200, uiAssets.index, "text/html; charset=utf-8"); return; }
      if (["/app.js", "/render.js", "/styles.css", "/refresh-controller.js"].includes(path)) { if (request.method !== "GET") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; } const asset = path === "/app.js" ? uiAssets.app : path === "/render.js" ? uiAssets.render : path === "/styles.css" ? uiAssets.styles : uiAssets.refreshController; send(response, 200, asset, path.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8"); return; }
      if (!path.startsWith("/v1/ui/") || request.headers.origin !== origin) { send(response, 403, JSON.stringify({ error: "invalid_origin" })); return; }
      const token = bearer(request);
      if (path === "/v1/ui/session" && request.method === "POST") {
        if (!valid(tickets, token)) { send(response, 401, JSON.stringify({ error: "invalid_or_expired_ticket" })); return; }
        tickets.delete(token!);
        const session = randomBytes(32).toString("base64url");
        sessions.set(session, { expiresAt: Date.now() + sessionTtlMs });
        send(response, 200, JSON.stringify({ schema: "BrowserSessionV1", token: session, expiresInMs: sessionTtlMs })); return;
      }
      if (!valid(sessions, token)) { send(response, 401, JSON.stringify({ error: "invalid_or_expired_session" })); return; }
      if (path === "/v1/ui/status") {
        if (request.method !== "POST") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; }
        send(response, 200, JSON.stringify(await status())); return;
      }
      if (path === "/v1/ui/lifecycle" && request.method === "POST") {
        let action: unknown;
        try { action = JSON.parse(await body(request)).action; } catch { send(response, 400, JSON.stringify({ error: "invalid_json" })); return; }
        if (!["stop", "uninstall-preserve", "uninstall-remove"].includes(String(action))) { send(response, 400, JSON.stringify({ error: "invalid_lifecycle_action" })); return; }
        const sidecar = process.env.ENCLAVIS_CONNECT_SIDECAR ?? process.execPath;
        const args = lifecycleCommand(String(action));
        // Uninstall/stop can terminate this daemon. A detached short-lived
        // child must finish the same lifecycle mapping after its parent exits;
        // it is not a durable owner and carries no alternate product state.
         void runOwnedCommand(sidecar, args, { detached: true, stdio: "ignore", env: { ...process.env, ENCLAVIS_CONNECT_SIDECAR: sidecar }, timeoutMs: 30_000, gracefulMs: 1_000, hardMs: 1_000, label: `browser lifecycle ${String(action)}` }).catch((error: unknown) => console.error(error));
        send(response, 202, JSON.stringify({ schema: "LifecycleAcceptedV1", action, terminal: "settling" })); return;
      }
      send(response, 404, JSON.stringify({ error: "not_found" }));
    })().catch(() => send(response, 500, JSON.stringify({ error: "internal_error" })));
  });
  server.headersTimeout = 3_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  server.maxHeadersCount = 32;
  server.setTimeout(5_000, (socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port: 0 }, resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("browser server did not expose a loopback port");
  origin = `http://127.0.0.1:${address.port}`;
  const expiry = setInterval(() => { const now = Date.now(); for (const [key, value] of tickets) if (value.expiresAt <= now) tickets.delete(key); for (const [key, value] of sessions) if (value.expiresAt <= now) sessions.delete(key); }, 30_000);
  expiry.unref();
  return {
    origin,
    issueTicket: () => { const ticket = randomBytes(32).toString("base64url"); tickets.set(ticket, { expiresAt: Date.now() + ticketTtlMs }); return ticket; },
    close: () => new Promise<void>((resolve, reject) => { clearInterval(expiry); server.close((error) => error ? reject(error) : resolve()); }),
  };
};
