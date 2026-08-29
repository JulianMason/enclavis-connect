import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ControlStatusV1 } from "../../contracts/types.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import type { ProductProjection } from "../projection/product-projection.js";
import { uiAssets } from "../../ui-assets.js";
import { lifecycleCommand } from "../host/lifecycle-actions.js";
import { runOwnedCommand } from "../../../../../scripts/bounded-io.mjs";
import { createControlStatus, type AgentOrigin } from "./control-server.js";
import type { Connections } from "../../connections/index.js";
import { handleConnectionApply, handleConnectionPrepare, type CommandResponse } from "./connection-commands.js";
import { handlePackageRecipePrepare } from "./package-recipe-commands.js";
import { handleAgentApply, handleAgentPrepare } from "./agent-commands.js";
import { handlePackageApply, handlePackagePrepare } from "./package-commands.js";
import type { AgentAccess } from "../../agent-access/index.js";
import type { Packages } from "../../packages/index.js";
import type { Catalogue } from "../../catalogue/index.js";
import { handleInvocationResume } from "./invocation-commands.js";
import { handleMcpAppOpen, handleMcpAppRead } from "./mcp-app-commands.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { mcpAppCsp, readMcpAppArtifact } from "../artifacts/mcp-app.js";

const ticketTtlMs = 60_000;
const sessionTtlMs = 15 * 60_000;
const maxBodyBytes = 8 * 1024;
type Capability = { expiresAt: number };
type AppCapability = Capability & { artifactId: string; sha256: string; declaredArtifactIds: readonly string[]; documentServed: boolean };
type TicketReceipt = { issued_at: string; expiresAt: number; redeemed_at?: string; session_issued: boolean };
export type IssuedBrowserTicket = { ticket: string; ticket_sha256: string; issued_at: string };
export type BrowserReceiptStatus = { schema: "BrowserReceiptStatusV1"; ticket_sha256: string; state: "pending" | "redeemed" | "expired" | "unknown"; issued_at?: string; redeemed_at?: string; session_issued: boolean };
export type McpAppOpenV1 = { schema: "McpAppOpenV1"; artifactId: string; sha256: string; declaredArtifactIds: readonly string[]; bridgeToken: string; url: string };
export type McpAppArtifactReadV1 = { schema: "McpAppArtifactReadV1"; artifactId: string; sha256: string; mediaType: string; contentBase64: string };
const maxTicketReceipts = 1024;
/**
 * How long a socket may sit quiet while the daemon works on one command.
 *
 * Every other exchange here is short, so the idle clock is short. A command is
 * not: connecting an upstream is a real network call, and attaching an agent
 * runs that agent's own binary twice and waits for both calls to arrive. On the
 * ordinary clock the page would lose the connection while the work was still
 * going, and be left unable to say what happened. The installed window waits
 * exactly this long, so both surfaces wait alike.
 *
 * Seven minutes is what the daemon holds itself to, not a guess: each of the
 * two checks may take its whole three minute budget, a change that has waited
 * more than half a minute for its turn is given up on rather than started late,
 * and the file work at each end is what is left. A shorter clock would drop the
 * connection while connectd was still working, and the owner would be told the
 * answer was lost while their agent was attaching.
 */
const commandQuietMs = 420_000;
/** The ordinary idle clock, restored as soon as the long command is answered. */
const quietMs = 5_000;

/**
 * Holds the socket open for the length of one command.
 *
 * The clock is lifted before the work starts and put back as soon as it is
 * answered, so a long command cannot leave the ordinary exchanges on this
 * server waiting longer than they should.
 */
const answering = async (request: IncomingMessage, work: () => Promise<CommandResponse>): Promise<CommandResponse> => {
  request.socket.setTimeout(commandQuietMs);
  try { return await work(); } finally { request.socket.setTimeout(quietMs); }
};

export interface BrowserServer {
  readonly origin: string;
  issueTicket(): IssuedBrowserTicket;
  receiptStatus(ticketSha256: string): BrowserReceiptStatus;
  /** A one-use URL for one immutable app bundle; it is never a Connect bearer. */
  openMcpApp(artifactId: string): McpAppOpenV1 | undefined;
  /** Reads a bundle-declared artifact through an unforgeable, short-lived app scope. */
  readMcpAppArtifact(bridgeToken: string, artifactId: string): McpAppArtifactReadV1 | undefined;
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

export const startBrowserServer = async (projection: ProductProjection, database: OwnerDatabase, connections: Connections, agents: AgentAccess, agent: AgentOrigin, catalogue?: Catalogue, artifacts?: ArtifactStore, packages?: Packages): Promise<BrowserServer> => {
  const tickets = new Map<string, Capability>();
  const receipts = new Map<string, TicketReceipt>();
  const sessions = new Map<string, Capability>();
  const appTickets = new Map<string, AppCapability>();
  let origin = "";
  const status = async (): Promise<ControlStatusV1> => createControlStatus(projection, database, { origin }, agent);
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
      if (["/app.js", "/preset-directory.js", "/render.js", "/styles.css", "/refresh-controller.js", "/model-provider-directory.js", "/oauth-public-clients.js"].includes(path)) { if (request.method !== "GET") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; } const asset = path === "/app.js" ? uiAssets.app : path === "/preset-directory.js" ? uiAssets.presetDirectory : path === "/render.js" ? uiAssets.render : path === "/styles.css" ? uiAssets.styles : path === "/refresh-controller.js" ? uiAssets.refreshController : path === "/model-provider-directory.js" ? uiAssets.modelProviderDirectory : uiAssets.oauthPublicClients; send(response, 200, asset, path.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8"); return; }
      const app = /^\/v1\/apps\/([A-Za-z0-9_-]{43})$/.exec(path);
      if (app !== null) {
        if (request.method !== "GET") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; }
        const capability = appTickets.get(app[1]);
        if (!capability || capability.expiresAt <= Date.now() || capability.documentServed) { if (capability !== undefined && capability.expiresAt <= Date.now()) appTickets.delete(app[1]); send(response, 404, JSON.stringify({ error: "mcp_app_unavailable" })); return; }
        const artifact = readMcpAppArtifact(artifacts, capability.artifactId);
        if (!artifact || artifact.sha256 !== capability.sha256) { send(response, 404, JSON.stringify({ error: "mcp_app_unavailable" })); return; }
        capability.documentServed = true;
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(artifact.html), "content-security-policy": mcpAppCsp, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" });
        response.end(artifact.html);
        return;
      }
      if (!path.startsWith("/v1/ui/") || request.headers.origin !== origin) { send(response, 403, JSON.stringify({ error: "invalid_origin" })); return; }
      const token = bearer(request);
      if (path === "/v1/ui/session" && request.method === "POST") {
        if (!valid(tickets, token)) { send(response, 401, JSON.stringify({ error: "invalid_or_expired_ticket" })); return; }
        const ticketSha256 = createHash("sha256").update(token!).digest("hex");
        const receipt = receipts.get(ticketSha256);
        if (!receipt || receipt.expiresAt <= Date.now()) { tickets.delete(token!); if (receipt) receipts.delete(ticketSha256); send(response, 401, JSON.stringify({ error: "invalid_or_expired_ticket" })); return; }
        tickets.delete(token!);
        const session = randomBytes(32).toString("base64url");
        receipt.redeemed_at = new Date().toISOString();
        receipt.session_issued = true;
        sessions.set(session, { expiresAt: Date.now() + sessionTtlMs });
        send(response, 200, JSON.stringify({ schema: "BrowserSessionV1", token: session, expiresInMs: sessionTtlMs })); return;
      }
      if (!valid(sessions, token)) { send(response, 401, JSON.stringify({ error: "invalid_or_expired_session" })); return; }
      if (path === "/v1/ui/status") {
        if (request.method !== "POST") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; }
        send(response, 200, JSON.stringify(await status())); return;
      }
      if ((path === "/v1/ui/connections/prepare" || path === "/v1/ui/connections/apply") && request.method === "POST") {
        // The same handler the installed window reaches over the unix socket, so
        // the browser cannot be given a wider or narrower command surface.
        const raw = await body(request);
        const outcome = await answering(request, async () => path.endsWith("/apply")
          ? handleConnectionApply(connections, raw, "desktop-browser")
          : handleConnectionPrepare(connections, raw));
        send(response, outcome.status, outcome.body); return;
      }
      if (path === "/v1/ui/package-recipes/prepare" && request.method === "POST") {
        if (packages === undefined) { send(response, 503, JSON.stringify({ error: "packages_unavailable" })); return; }
        const outcome = await answering(request, async () => handlePackageRecipePrepare(packages, connections, await body(request)));
        send(response, outcome.status, outcome.body); return;
      }
      if ((path === "/v1/ui/agents/prepare" || path === "/v1/ui/agents/apply") && request.method === "POST") {
        // The same handler the installed window reaches over the unix socket.
        const raw = await body(request);
        const outcome = await answering(request, async () => path.endsWith("/apply")
          ? handleAgentApply(agents, raw, "desktop-browser")
          : handleAgentPrepare(agents, raw));
        send(response, outcome.status, outcome.body); return;
      }
      if ((path === "/v1/ui/packages/prepare" || path === "/v1/ui/packages/apply") && request.method === "POST") {
        if (packages === undefined) { send(response, 503, JSON.stringify({ error: "packages_unavailable" })); return; }
        const outcome = await answering(request, async () => path.endsWith("/apply")
          ? handlePackageApply(packages, await body(request), "desktop-browser")
          : handlePackagePrepare(packages, await body(request)));
        send(response, outcome.status, outcome.body); return;
      }
      if (path === "/v1/ui/invocations/resume" && request.method === "POST") {
        if (catalogue === undefined) { send(response, 503, JSON.stringify({ error: "catalogue_unavailable" })); return; }
        const outcome = await answering(request, async () => handleInvocationResume(catalogue, await body(request)));
        send(response, outcome.status, outcome.body); return;
      }
      if (path === "/v1/ui/apps/open" && request.method === "POST") {
        const outcome = handleMcpAppOpen({ openMcpApp }, await body(request));
        send(response, outcome.status, outcome.body); return;
      }
      if (path === "/v1/ui/apps/read" && request.method === "POST") {
        const outcome = handleMcpAppRead({ readMcpAppArtifact: readAppArtifact }, await body(request));
        send(response, outcome.status, outcome.body); return;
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
    })().catch((error: unknown) => {
      // The rendered owner message must stay redacted, but the daemon log needs
      // the narrow operational reason when a real Desktop command breaks.
      // Connection commands never put credential material in error messages.
      console.error(`Desktop command failed: ${error instanceof Error ? error.message : String(error)}`);
      send(response, 500, JSON.stringify({ error: "internal_error" }));
    });
  });
  server.headersTimeout = 3_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  server.maxHeadersCount = 32;
  server.setTimeout(quietMs, (socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port: 0 }, resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("browser server did not expose a loopback port");
  origin = `http://127.0.0.1:${address.port}`;
  const mintMcpApp = (artifactId: string): McpAppOpenV1 | undefined => {
    const artifact = readMcpAppArtifact(artifacts, artifactId);
    if (!artifact) return undefined;
    const bridgeToken = randomBytes(32).toString("base64url");
    appTickets.set(bridgeToken, { expiresAt: Date.now() + ticketTtlMs, artifactId, sha256: artifact.sha256, declaredArtifactIds: artifact.declaredArtifactIds, documentServed: false });
    return { schema: "McpAppOpenV1", artifactId, sha256: artifact.sha256, declaredArtifactIds: artifact.declaredArtifactIds, bridgeToken, url: `${origin}/v1/apps/${bridgeToken}` };
  };
  const readAppArtifact = (bridgeToken: string, artifactId: string): McpAppArtifactReadV1 | undefined => {
    const capability = appTickets.get(bridgeToken);
    if (!capability || capability.expiresAt <= Date.now() || !capability.documentServed || !capability.declaredArtifactIds.includes(artifactId)) return undefined;
    const artifact = artifacts?.readCurrent(artifactId);
    if (!artifact || artifact.bytes.byteLength > 512 * 1024) return undefined;
    return { schema: "McpAppArtifactReadV1", artifactId: artifact.artifactId, sha256: artifact.sha256, mediaType: artifact.mediaType, contentBase64: artifact.bytes.toString("base64") };
  };
  const openMcpApp = (artifactId: string): McpAppOpenV1 | undefined => {
    return mintMcpApp(artifactId);
  };
  const expiry = setInterval(() => { const now = Date.now(); for (const [key, value] of tickets) if (value.expiresAt <= now) tickets.delete(key); for (const [key, value] of receipts) if (value.expiresAt <= now) { tickets.delete(key); receipts.delete(key); } for (const [key, value] of sessions) if (value.expiresAt <= now) sessions.delete(key); for (const [key, value] of appTickets) if (value.expiresAt <= now) appTickets.delete(key); }, 30_000);
  expiry.unref();
  return {
    origin,
    issueTicket: () => {
      const ticket = randomBytes(32).toString("base64url");
      const ticket_sha256 = createHash("sha256").update(ticket).digest("hex");
      const issued_at = new Date().toISOString();
      const expiresAt = Date.now() + ticketTtlMs;
      tickets.set(ticket, { expiresAt });
      receipts.set(ticket_sha256, { issued_at, expiresAt, session_issued: false });
      while (receipts.size > maxTicketReceipts) { const oldest = receipts.keys().next().value; if (oldest === undefined) break; receipts.delete(oldest); }
      return { ticket, ticket_sha256, issued_at };
    },
    receiptStatus: (ticketSha256) => {
      const receipt = receipts.get(ticketSha256);
      if (!receipt) return { schema: "BrowserReceiptStatusV1", ticket_sha256: ticketSha256, state: "unknown", session_issued: false };
      if (receipt.expiresAt <= Date.now()) { receipts.delete(ticketSha256); return { schema: "BrowserReceiptStatusV1", ticket_sha256: ticketSha256, state: "expired", session_issued: false }; }
      return { schema: "BrowserReceiptStatusV1", ticket_sha256: ticketSha256, state: receipt.redeemed_at ? "redeemed" : "pending", issued_at: receipt.issued_at, ...(receipt.redeemed_at ? { redeemed_at: receipt.redeemed_at } : {}), session_issued: receipt.session_issued };
    },
    openMcpApp,
    readMcpAppArtifact: readAppArtifact,
    // The window polls, so there is nearly always a connection open. Waiting for
    // it to close by itself would keep the daemon serving after the owner asked
    // it to stop.
    close: () => new Promise<void>((resolve, reject) => { clearInterval(expiry); server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); }),
  };
};
