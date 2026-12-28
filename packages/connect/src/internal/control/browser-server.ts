import { createHash, randomBytes } from "node:crypto";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import type { ProductProjection } from "../projection/product-projection.js";
import { uiAssets } from "../../ui-assets.js";
import { lifecycleHandoffCommand } from "../host/lifecycle-actions.js";
import { runOwnedCommand } from "../../../../../scripts/bounded-io.mjs";
import { createPostAuthenticationCommandDispatcher } from "./command-dispatcher.js";
import type { AgentImports } from "../agents/agent-imports.js";
import type { AppUpdater } from "../update/app-updater.js";
import { createControlStatus, type AgentOrigin } from "./control-status.js";
import type { CommandResponse } from "./connection-commands.js";
import type { Connections } from "../../connections/index.js";
import type { AgentAccess } from "../../agent-access/index.js";
import type { Packages } from "../../packages/index.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { screenParents } from "./built-tool-screen.js";
import { isMcpAppDocument, mcpAppCsp, readMcpAppArtifact } from "../artifacts/mcp-app.js";
import type { McpAppReferenceV1 } from "./mcp-app-commands.js";
import type { Toolkits } from "../../toolkits/index.js";
import type { HerdrHost } from "../host/herdr-host.js";
import type { Workspaces } from "../host/herdr-workspaces.js";
import type { ProductState } from "./product-state.js";
import { createSurfaceSessionAuthority, type SurfaceCallerV1, type SurfaceSessionAuthority } from "./surface-session-authority.js";
import type { WireObject } from "../agents/wire-value.js";
import { cloudComputerByKey, pairCloud, pairComputer, parseReachAction, type Reach } from "./reach-commands.js";
import { browserProof, linkRedeemed, notePlan, recordBrowserChange, refusedSetup, remoteChangeAnswer, sessionEnded } from "./browser-access.js";
import { linkedToEnclavis, noteCloudPaired, pairedDeviceKind, pairedDeviceName } from "../persistence/paired-device-store.js";
import { cloudConnections } from "./cloud-connections.js";
import { connectStatus } from "./connect-status.js";
import { connectionKeys } from "./connection-keys.js";
import { cloudSource } from "./cloud-source.js";
import { brainSync } from "./brain-sync.js";
import { loosensMemoryMode } from "./memory-commands.js";
import { linkSeatAllows, linkSeatChange, linkSignsInAgentPlan, phoneAllows, phoneAnswersOneCall, phoneAsksChange, phonePairsCloud, phonePairsComputer } from "./phone-actions.js";
import { listModelConnections } from "../persistence/model-connection-store.js";
import { lanAllows, lanDevice, pairLanDevice, startLanDashboard, stopLanDashboard } from "./lan-dashboard.js";
import { createRuntimeIdentity, type RuntimeIdentitySource } from "../host/runtime-identity.js";
import { controlSocketPath } from "./control-client.js";
import type { EnclavisAuthorityAdapter } from "../adapters/enclavis/enclavis-authority-adapter.js";
import type { ToolCallLogQueryV1, ToolCallLogV1 } from "../../contracts/tool-call-types.js";
import type { ProviderLimitV1, UsageQueryV1, UsageReportV1 } from "../../contracts/usage-types.js";

const ticketTtlMs = 60_000;
// A window link may be printed for the owner to open by hand, so it lasts five minutes. It still works once.
const windowTicketTtlMs = 5 * 60_000;
const sessionTtlMs = 15 * 60_000;
// A year of local day boundaries for the usage heatmap is about 10 KiB.
const maxBodyBytes = 16 * 1024;
type Capability = { expiresAt: number };
type AppCapability = Capability & { artifactId: string; sha256: string; mediaType: string; declaredArtifactIds: readonly string[]; documentServed: boolean; remoteBytes?: Buffer };
type SessionCapability = Capability & { surfaceSessionId: string; generation: number; deviceId?: string };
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
const answering = async (request: IncomingMessage, work: () => Promise<CommandResponse | undefined>): Promise<CommandResponse | undefined> => {
  request.socket.setTimeout(commandQuietMs);
  try { return await work(); } finally { request.socket.setTimeout(quietMs); }
};

export interface BrowserServer {
  readonly origin: string;
  readonly runtimeIdentity: () => ReturnType<RuntimeIdentitySource["status"]>;
  readonly presentation: SurfaceSessionAuthority;
  issueTicket(): IssuedBrowserTicket;
  receiptStatus(ticketSha256: string): BrowserReceiptStatus;
  /** A one-use URL for one immutable app bundle; it is never a Connect bearer. */
  openMcpApp(reference: McpAppReferenceV1): Promise<McpAppOpenV1 | undefined>;
  /** Reads a bundle-declared artifact through an unforgeable, short-lived app scope. */
  readMcpAppArtifact(bridgeToken: string, artifactId: string): Promise<McpAppArtifactReadV1 | undefined>;
  /** A control envelope from a paired phone. Only the phone list passes; the action then runs as from a browser tab, never the window seat. A settings change only asks the person, naming the device. */
  phoneAction(raw: string, deviceId: string): Promise<CommandResponse>;
  close(): Promise<void>;
}

const headers = (contentType: string) => ({
  "content-type": contentType,
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self' http://127.0.0.1:*; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
});
const isText = <Value>(value: Value): value is Value & string => Object.prototype.toString.call(value) === "[object String]";

const send = (response: ServerResponse, status: number, body: string | Buffer, contentType = "application/json", cookie?: string): void => {
  response.writeHead(status, { ...headers(contentType), "content-length": Buffer.byteLength(body), ...cookie === undefined ? {} : { "set-cookie": cookie } });
  response.end(body);
};

const sendAsset = (response: ServerResponse, asset: { body: string; contentType: string } | undefined): void => {
  if (asset === undefined) { send(response, 404, JSON.stringify({ error: "not_found" })); return; }
  const bytes = Buffer.from(asset.body, "base64");
  response.writeHead(200, { ...headers(asset.contentType), "content-length": bytes.byteLength });
  response.end(bytes);
};

const body = (request: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let value = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    value += chunk;
    if (Buffer.byteLength(value) > maxBodyBytes) { request.destroy(); reject(new Error("request body exceeded 16 KiB")); }
  });
  request.on("end", () => resolve(value));
  request.on("error", reject);
});

const bearer = (request: IncomingMessage): string | undefined => {
  const value = request.headers.authorization;
  return isText(value) && /^Bearer [A-Za-z0-9_-]{43}$/.test(value) ? value.slice(7) : undefined;
};

export const startBrowserServer = async (projection: ProductProjection, database: OwnerDatabase, connections: Connections, agents: AgentAccess, agent: AgentOrigin, catalogue?: Catalogue, artifacts?: ArtifactStore, packages?: Packages, toolkits?: Toolkits, herdr?: HerdrHost, productState?: ProductState, suppliedRuntimeIdentity?: RuntimeIdentitySource, enclavis?: EnclavisAuthorityAdapter, registrationsChanged?: () => Promise<void>, usage?: (query: UsageQueryV1) => Promise<UsageReportV1>, imports?: AgentImports, updater?: AppUpdater, toolCalls?: (query: ToolCallLogQueryV1) => Promise<ToolCallLogV1>, workspaces?: Workspaces, credentials?: CredentialStore, localOwner?: Pick<Catalogue, "invoke" | "propose">, planLimits?: () => Promise<readonly ProviderLimitV1[]>, reach?: Reach): Promise<BrowserServer> => {
  const tickets = new Map<string, Capability>();
  const receipts = new Map<string, TicketReceipt>();
  const sessions = new Map<string, SessionCapability>();
  const presentation = createSurfaceSessionAuthority(async () => productState === undefined ? undefined : (await productState.get()).state.view);
  const appTickets = new Map<string, AppCapability>();
  const runtimeIdentity = suppliedRuntimeIdentity ?? createRuntimeIdentity(controlSocketPath());
  let origin = "";
  const status = () => createControlStatus(projection, database, { origin, runtimeIdentity: runtimeIdentity.status }, agent, catalogue);
  const lifecycle = async (raw: string): Promise<CommandResponse> => {
    let action: unknown;
    try { action = JSON.parse(raw).action; } catch { return { status: 400, body: JSON.stringify({ error: "invalid_lifecycle_action" }) }; }
    if (action !== "stop" && action !== "uninstall-preserve" && action !== "uninstall-remove") return { status: 400, body: JSON.stringify({ error: "invalid_lifecycle_action" }) };
    const sidecar = process.env.ENCLAVIS_CONNECT_SIDECAR ?? process.execPath;
    // The browser reconciles its status after a lifecycle acceptance. Let that
    // bounded local request finish before the one-shot job closes this process,
    // so the next reconciliation can render the unavailable state cleanly.
    const { XPC_SERVICE_NAME: _launchdServiceName, ...lifecycleEnvironment } = process.env;
    setTimeout(() => {
      void runOwnedCommand(sidecar, lifecycleHandoffCommand(action), { detached: false, stdio: "ignore", env: { ...lifecycleEnvironment, ENCLAVIS_CONNECT_SIDECAR: sidecar }, timeoutMs: 30_000, gracefulMs: 1_000, hardMs: 1_000, label: `browser lifecycle ${action}` }).catch(console.error);
    }, 1_500);
    return { status: 202, body: JSON.stringify({ schema: "LifecycleAcceptedV1", action, terminal: "settling" }) };
  };
  const commands = createPostAuthenticationCommandDispatcher({
    connections,
    agents,
    apps: {
      openMcpApp: (reference) => openMcpApp(reference),
      readMcpAppArtifact: (bridgeToken, artifactId) => readAppArtifact(bridgeToken, artifactId),
    },
    catalogue,
    packages,
    toolkits,
    herdr,
    workspaces,
    // The phone remote and paired devices. A change that gives power still takes the window, or this tab's link (browser-access.ts).
    reach,
    productState,
    presentation,
    database: database.database,
    status,
    usage,
    ...(planLimits === undefined ? {} : { planLimits }),
    toolCalls,
    // Stop and remove drive the Mac launch agent. Elsewhere the owner uses enclavis-connect service.
    lifecycle: process.platform === "darwin" ? lifecycle : undefined,
    enclavis,
    registrationsChanged,
    imports,
    updater,
    ...(credentials === undefined ? {} : { webhooks: { credentials, origin: () => agent.origin } }),
    ...(localOwner === undefined ? {} : { localOwner }),
  });
  const valid = (map: Map<string, Capability>, value: string | undefined): boolean => {
    if (!value) return false;
    const entry = map.get(value);
    // Leave expired sessions for the sweep, which also closes their grants and pending asks.
    if (!entry || entry.expiresAt <= Date.now()) return false;
    return true;
  };
  /* A device on the local network comes in with lanOrigin set; its server has already checked the Host. */
  const handle = (request: IncomingMessage, response: ServerResponse, lanOrigin?: string): void => {
    void (async () => {
      if (lanOrigin === undefined && request.headers.host !== new URL(origin).host) { send(response, 400, JSON.stringify({ error: "invalid_host" })); return; }
      const door = lanOrigin ?? origin;
      let path: string;
      try { path = decodeURIComponent(new URL(request.url ?? "/", door).pathname); } catch { send(response, 400, JSON.stringify({ error: "invalid_path" })); return; }
      if (path.includes("\0") || path.includes("\\") || path.split("/").includes("..")) { send(response, 400, JSON.stringify({ error: "invalid_path" })); return; }
      if (path === "/" || path === "/index.html") { if (request.method !== "GET") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; } sendAsset(response, uiAssets["index.html"]); return; }
      // The runtime identity and app views are for this machine only.
      if (lanOrigin !== undefined && (path === "/v1/runtime-identity" || path.startsWith("/v1/apps/"))) { send(response, 404, JSON.stringify({ error: "not_found" })); return; }
      if (path === "/v1/runtime-identity") { if (request.method !== "GET") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; } const binding = runtimeIdentity.status(); if (binding.status === "verified") send(response, 200, JSON.stringify(binding.identity)); else send(response, 503, JSON.stringify(binding)); return; }
      const assetName = path.slice(1);
      if (assetName.endsWith(".map")) { send(response, 404, JSON.stringify({ error: "not_found" })); return; }
      if (Object.hasOwn(uiAssets, assetName)) { if (request.method !== "GET") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; } sendAsset(response, uiAssets[assetName]); return; }
      const app = /^\/v1\/apps\/([A-Za-z0-9_-]{43})$/.exec(path);
      if (app !== null) {
        if (request.method !== "GET") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; }
        const capability = appTickets.get(app[1]);
        if (!capability || capability.expiresAt <= Date.now() || capability.documentServed) { if (capability !== undefined && capability.expiresAt <= Date.now()) appTickets.delete(app[1]); send(response, 404, JSON.stringify({ error: "mcp_app_unavailable" })); return; }
        const artifact = capability.remoteBytes === undefined ? readMcpAppArtifact(artifacts, capability.artifactId) : { html: capability.remoteBytes.toString("utf8"), sha256: capability.sha256 };
        if (!artifact || artifact.sha256 !== capability.sha256) { send(response, 404, JSON.stringify({ error: "mcp_app_unavailable" })); return; }
        capability.documentServed = true;
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(artifact.html), "content-security-policy": mcpAppCsp, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" });
        response.end(artifact.html);
        return;
      }
      const pairing = lanOrigin !== undefined && path === "/v1/lan/pair";
      if (!path.startsWith("/v1/ui/") && !pairing) { send(response, 404, JSON.stringify({ error: "not_found" })); return; }
      if (request.headers.origin !== door) { send(response, 403, JSON.stringify({ error: "invalid_origin" })); return; }
      if (pairing) {
        if (request.method !== "POST") { send(response, 405, JSON.stringify({ error: "method_not_allowed" })); return; }
        const paired = pairLanDevice(request, await body(request));
        send(response, paired.status, paired.body, "application/json", paired.cookie); return;
      }
      const token = bearer(request);
      // A paired device holds its own cookie in place of the window's one time link.
      const device = lanOrigin === undefined ? undefined : lanDevice(request);
      if (lanOrigin !== undefined && path === "/v1/ui/session" && request.method === "POST") {
        if (device === undefined) { send(response, 401, JSON.stringify({ error: "pairing_required" })); return; }
        const session = randomBytes(32).toString("base64url");
        const surface = presentation.register();
        sessions.set(session, { expiresAt: Date.now() + sessionTtlMs, ...surface, deviceId: device });
        // The page hides what this door refuses, so it learns here that it came in through the local network.
        send(response, 200, JSON.stringify({ schema: "BrowserSessionV1", token: session, expiresInMs: sessionTtlMs, ...surface, lan: true })); return;
      }
      if (path === "/v1/ui/session" && request.method === "POST") {
        if (!valid(tickets, token)) { send(response, 401, JSON.stringify({ error: "invalid_or_expired_ticket" })); return; }
        const ticketSha256 = createHash("sha256").update(token!).digest("hex");
        const receipt = receipts.get(ticketSha256);
        if (!receipt || receipt.expiresAt <= Date.now()) { tickets.delete(token!); if (receipt) receipts.delete(ticketSha256); send(response, 401, JSON.stringify({ error: "invalid_or_expired_ticket" })); return; }
        tickets.delete(token!);
        const session = randomBytes(32).toString("base64url");
        const surface = presentation.register();
        receipt.redeemed_at = new Date().toISOString();
        receipt.session_issued = true;
        sessions.set(session, { expiresAt: Date.now() + sessionTtlMs, ...surface });
        linkRedeemed(surface.surfaceSessionId);
        send(response, 200, JSON.stringify({ schema: "BrowserSessionV1", token: session, expiresInMs: sessionTtlMs, ...surface })); return;
      }
      // A session works only through the door it was made at, and a removed device loses its session at once.
      if (!valid(sessions, token) || sessions.get(token!)?.deviceId !== device || lanOrigin !== undefined && device === undefined) { send(response, 401, JSON.stringify({ error: "invalid_or_expired_session" })); return; }
      if (path === "/v1/ui/status") { send(response, 410, JSON.stringify({ error: "control_required" })); return; }
      if (request.method === "POST" && path !== "/v1/ui/lifecycle") {
        const raw = await body(request);
        if (path === "/v1/ui/action") {
          // The one gate for a device on the local network: an action not on its list is for this machine only.
          if (lanOrigin !== undefined && !lanAllows(raw)) { send(response, 403, JSON.stringify({ error: "connect_local_only" })); return; }
          const session = sessions.get(token!);
          if (!session || session.expiresAt <= Date.now() || (lanOrigin !== undefined && lanDevice(request) !== device)) { send(response, 401, JSON.stringify({ error: "invalid_or_expired_session" })); return; }
          // A setup change this tab proved by its link or by Approve in the window sits in the window's seat for that one change (browser-access.ts).
          const proof = lanOrigin === undefined ? browserProof(session.surfaceSessionId, raw) : undefined;
          const caller: SurfaceCallerV1 = proof === undefined ? { kind: "browser-local-user", surfaceSessionId: session.surfaceSessionId, generation: session.generation, identity: session.surfaceSessionId } : { kind: "local-control", window: true };
          const outcome = await answering(request, () => commands.executeEnvelope(raw, "desktop-browser", caller));
          if (outcome !== undefined && proof !== undefined) recordBrowserChange(database.database, raw, proof, outcome);
          const tabStillOpen = lanOrigin === undefined && sessions.get(token!) === session && session.expiresAt > Date.now();
          if (outcome !== undefined && tabStillOpen) notePlan(database.database, session.surfaceSessionId, raw, outcome);
          const said = outcome === undefined || proof !== undefined || !tabStillOpen ? outcome : refusedSetup(session.surfaceSessionId, raw, outcome);
          if (said !== undefined) { send(response, said.status, said.body); return; }
        }
        send(response, 410, JSON.stringify({ error: "control_required" })); return;
      }
      if (path === "/v1/ui/lifecycle") { send(response, 410, JSON.stringify({ error: "control_required" })); return; }
      send(response, 404, JSON.stringify({ error: "not_found" }));
    })().catch((error) => {
      // The rendered owner message must stay redacted, but the daemon log needs
      // the narrow operational reason when a real Desktop command breaks.
      // Connection commands never put credential material in error messages.
      console.error(`Desktop command failed: ${error instanceof Error ? error.message : String(error)}`);
      send(response, 500, JSON.stringify({ error: "internal_error" }));
    });
  };
  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (request, response) => handle(request, response));
  server.headersTimeout = 3_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  server.maxHeadersCount = 32;
  server.setTimeout(quietMs, (socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port: runtimeIdentity.port }, resolve); });
  const address = server.address();
  if (!address || isText(address)) throw new Error("browser server did not expose a loopback port");
  origin = `http://127.0.0.1:${address.port}`;
  screenParents.add(origin);
  try { runtimeIdentity.setBrowserOrigin(origin); } catch (error) { await new Promise<void>((resolve) => server.close(() => resolve())); throw error; }
  const mintMcpApp = (artifactId: string): McpAppOpenV1 | undefined => {
    const artifact = readMcpAppArtifact(artifacts, artifactId);
    if (!artifact) return undefined;
    const bridgeToken = randomBytes(32).toString("base64url");
    appTickets.set(bridgeToken, { expiresAt: Date.now() + ticketTtlMs, artifactId, sha256: artifact.sha256, mediaType: "text/html", declaredArtifactIds: artifact.declaredArtifactIds, documentServed: false });
    return { schema: "McpAppOpenV1", artifactId, sha256: artifact.sha256, declaredArtifactIds: artifact.declaredArtifactIds, bridgeToken, url: `${origin}/v1/apps/${bridgeToken}` };
  };
  const readAppArtifact = async (bridgeToken: string, artifactId: string): Promise<McpAppArtifactReadV1 | undefined> => {
    const capability = appTickets.get(bridgeToken);
    if (!capability || capability.expiresAt <= Date.now() || !capability.documentServed || !capability.declaredArtifactIds.includes(artifactId)) return undefined;
    if (capability.remoteBytes !== undefined) return artifactId === capability.artifactId ? { schema: "McpAppArtifactReadV1", artifactId, sha256: capability.sha256, mediaType: capability.mediaType, contentBase64: capability.remoteBytes.toString("base64") } : undefined;
    const artifact = artifacts?.readCurrent(artifactId);
    if (!artifact || artifact.bytes.byteLength > 512 * 1024) return undefined;
    return { schema: "McpAppArtifactReadV1", artifactId: artifact.artifactId, sha256: artifact.sha256, mediaType: artifact.mediaType, contentBase64: artifact.bytes.toString("base64") };
  };
  const openMcpApp = async (reference: McpAppReferenceV1): Promise<McpAppOpenV1 | undefined> => {
    if (reference.authorityId !== "enclavis") return mintMcpApp(reference.artifactId);
    if (enclavis === undefined || reference.sha256 === undefined || reference.mediaType === undefined || reference.size === undefined || reference.mcpApp !== true || reference.declaredArtifactIds === undefined) return undefined;
    const bytes = await enclavis.readArtifact({ schema: "RemoteAuthorityArtifactReferenceV1", authorityId: "enclavis", artifactId: reference.artifactId, sha256: reference.sha256, mediaType: reference.mediaType, size: reference.size, mcpApp: true, declaredArtifactIds: reference.declaredArtifactIds });
    if (!isMcpAppDocument(bytes, reference.mediaType)) return undefined;
    const bridgeToken = randomBytes(32).toString("base64url");
    appTickets.set(bridgeToken, { expiresAt: Date.now() + ticketTtlMs, artifactId: reference.artifactId, sha256: reference.sha256, mediaType: reference.mediaType, declaredArtifactIds: reference.declaredArtifactIds, documentServed: false, remoteBytes: bytes });
    return { schema: "McpAppOpenV1", artifactId: reference.artifactId, sha256: reference.sha256, declaredArtifactIds: reference.declaredArtifactIds, bridgeToken, url: `${origin}/v1/apps/${bridgeToken}` };
  };
  if (credentials !== undefined) await startLanDashboard(database.database, credentials, handle);
  const expiry = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of tickets) if (value.expiresAt <= now) tickets.delete(key);
    for (const [key, value] of receipts) if (value.expiresAt <= now) receipts.delete(key);
    for (const [key, value] of sessions) if (value.expiresAt <= now) {
      sessions.delete(key);
      presentation.close(value.surfaceSessionId);
      sessionEnded(value.surfaceSessionId);
    }
    for (const [key, value] of appTickets) if (value.expiresAt <= now) appTickets.delete(key);
  }, 30_000);
  expiry.unref();
  let phoneSurface: ReturnType<typeof presentation.register> | undefined;
  return {
    origin,
    runtimeIdentity: runtimeIdentity.status,
    presentation,
    issueTicket: () => {
      const ticket = randomBytes(32).toString("base64url");
      const ticket_sha256 = createHash("sha256").update(ticket).digest("hex");
      const issued_at = new Date().toISOString();
      const expiresAt = Date.now() + windowTicketTtlMs;
      tickets.set(ticket, { expiresAt });
      while (tickets.size > maxTicketReceipts) { const oldest = tickets.keys().next().value; if (oldest === undefined) break; tickets.delete(oldest); }
      receipts.set(ticket_sha256, { issued_at, expiresAt, session_issued: false });
      while (receipts.size > maxTicketReceipts) { const oldest = receipts.keys().next().value; if (oldest === undefined) break; receipts.delete(oldest); }
      return { ticket, ticket_sha256, issued_at };
    },
    receiptStatus: (ticketSha256) => {
      const receipt = receipts.get(ticketSha256);
      if (!receipt) return { schema: "BrowserReceiptStatusV1", ticket_sha256: ticketSha256, state: "unknown", session_issued: false };
      if (receipt.expiresAt <= Date.now()) { receipts.delete(ticketSha256); return { schema: "BrowserReceiptStatusV1", ticket_sha256: ticketSha256, state: "expired", session_issued: false }; }
      const status = { schema: "BrowserReceiptStatusV1" as const, ticket_sha256: ticketSha256, state: receipt.redeemed_at ? "redeemed" as const : "pending" as const, issued_at: receipt.issued_at, session_issued: receipt.session_issued };
      if (receipt.redeemed_at) return { ...status, redeemed_at: receipt.redeemed_at };
      return status;
    },
    openMcpApp,
    readMcpAppArtifact: readAppArtifact,
    phoneAction: async (raw, deviceId) => {
      // The Enclavis team cloud reaches only Brain sync, the accounts it offers and its own tools, never the phone's list.
      const kind = pairedDeviceKind(database.database, deviceId);
      const keyed = await connectionKeys(database.database, credentials, raw, kind) ?? await cloudSource(database.database, credentials, reach?.members, raw, kind);
      if (keyed !== undefined) return keyed;
      // The Enclavis web link is the seat: a change any other phone asks the owner for runs now, and Activity says it came over the link.
      const linked = linkedToEnclavis(database.database, deviceId);
      const change = (unnamed: string): Promise<CommandResponse> => (linked ? commands.linkedChange : commands.askRemoteChange)(raw, pairedDeviceName(database.database, deviceId) ?? unnamed, deviceId);
      if (phonePairsComputer(raw)) {
        if (kind !== "phone" || reach === undefined) return { status: 403, body: JSON.stringify({ error: "connect_local_only" }) };
        const { operation, input } = JSON.parse(raw) as { operation: string; input: WireObject };
        if (parseReachAction("devices.pair_computer", operation, input) === undefined) return { status: 422, body: JSON.stringify({ error: "reach_refused", message: "Send devices.pair_computer as a commit with an X25519 publicKey and a name of 1 to 64 characters." }) };
        // The cloud computer already paired with this key answers at once. A new key is the owner's to approve, or the Enclavis link's.
        if (cloudComputerByKey(database.database, String(input.publicKey)) !== undefined) return await pairComputer(reach.link, database.database, input);
        return await change("A phone");
      }
      if (kind === "cloud") return connectStatus(raw) ?? await cloudConnections(database.database, raw, credentials) ?? brainSync(database.database, raw);
      // Only a phone kind link, confirmed with its six digits, pairs the team cloud.
      if (phonePairsCloud(raw)) {
        if (kind !== "phone" || reach === undefined) return { status: 403, body: JSON.stringify({ error: "connect_local_only" }) };
        const { operation, input } = JSON.parse(raw) as { operation: unknown; input: WireObject };
        const paired = await pairCloud(reach.link, database.database, operation, input);
        if (paired.status === 200) noteCloudPaired(database.database, pairedDeviceName(database.database, deviceId) ?? "A phone");
        return paired;
      }
      if (linked ? !linkSeatAllows(raw) : !phoneAllows(raw)) return { status: 403, body: JSON.stringify({ error: "connect_local_only" }) };
      if (linked && linkSignsInAgentPlan(raw, (connectionId) => listModelConnections(database.database).find((row) => row.connectionId === connectionId)?.subscriptionProfile)) return { status: 409, body: JSON.stringify({ error: "sign_in_through_agent", message: "Sign in through the agent instead. Connect reads the agent's own sign in." }) };
      const sent = JSON.parse(raw) as { actionId: string; input: { askId?: unknown } & Readonly<Record<string, unknown>> };
      if (sent.actionId === "remote_change.read") return remoteChangeAnswer(sent.input.askId, deviceId);
      if (phoneAsksChange(raw) || linkSeatChange(raw) || sent.actionId === "memory.change" && loosensMemoryMode(database.database, sent.input)) return await change("A paired device");
      // The rest of what the link sends runs as the window would, with no press on the Mac.
      if (linked || phoneAnswersOneCall(raw)) return await commands.executeEnvelope(raw, "desktop-window", { kind: "local-control", window: true });
      phoneSurface ??= presentation.register();
      return await commands.executeEnvelope(raw, "desktop-browser", { kind: "browser-local-user", surfaceSessionId: phoneSurface.surfaceSessionId, generation: phoneSurface.generation, identity: phoneSurface.surfaceSessionId }) ?? { status: 404, body: JSON.stringify({ error: "not_found" }) };
    },
    // The window polls, so there is nearly always a connection open. Waiting for
    // it to close by itself would keep the daemon serving after the owner asked
    // it to stop.
    close: () => stopLanDashboard().then(() => new Promise<void>((resolve, reject) => { clearInterval(expiry); for (const value of sessions.values()) { presentation.close(value.surfaceSessionId); sessionEnded(value.surfaceSessionId); } sessions.clear(); if (phoneSurface !== undefined) presentation.close(phoneSurface.surfaceSessionId); server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); })),
  };
};
