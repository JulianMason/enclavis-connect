import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { removeStaleControlSocket } from "../lifecycle/data-directory.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { connectEnvironment, defaultDataDirectory } from "../lifecycle/connect-environment.js";
import { openControlPipe } from "../lifecycle/windows-host.js";
import { projectContaining } from "../persistence/project-store.js";
import { controlSocketPath } from "./control-client.js";
import type { BrowserServer } from "./browser-server.js";
import type { Connections } from "../../connections/index.js";
import type { AgentAccess } from "../../agent-access/index.js";
import type { AgentAttachmentLeafV1 } from "../../agent-access/index.js";
import type { GrantRegister } from "../agents/grants.js";
import { bindMailbox } from "../agents/offline-mail.js";
import { memoryModeNamed } from "../agents/memory-mode.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { Packages } from "../../packages/index.js";
import type { Toolkits } from "../../toolkits/index.js";
import type { ChannelDelivery } from "../../channels/index.js";
import type { HerdrHost } from "../host/herdr-host.js";
import type { Workspaces } from "../host/herdr-workspaces.js";
import type { Reach } from "./reach-commands.js";
import type { ProductProjection } from "../projection/product-projection.js";
import { createPostAuthenticationCommandDispatcher, type DesktopDelivery } from "./command-dispatcher.js";
import { controlOpenApiDocument } from "./control-openapi.js";
import { startControlApi, stopControlApi } from "./control-api-port.js";
import type { AgentImports } from "../agents/agent-imports.js";
import type { AppUpdater } from "../update/app-updater.js";
import { createControlStatus, type AgentOrigin } from "./control-status.js";
import { peerIsConnectWindow } from "./window-peer.js";
import { appFrames, redactText } from "../reports/report-redact.js";
import { headlessConfirmable, watchWindow } from "./browser-access.js";
import { sendLoopback } from "../upstream/http-request.js";
import type { ProductState } from "./product-state.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { liveAttachments } from "../persistence/attachment-store.js";
import { noteRefusal } from "../agents/refusal-watch.js";
import { harnessHook } from "../agents/harness-tool-gate.js";
import type { EnclavisAuthorityAdapter } from "../adapters/enclavis/enclavis-authority-adapter.js";
import type { ProviderLimitV1, UsageQueryV1, UsageReportV1 } from "../../contracts/usage-types.js";
import type { ToolCallLogQueryV1, ToolCallLogV1 } from "../../contracts/tool-call-types.js";

const valueTag = (value: string | undefined) => Object.prototype.toString.call(value);
const isText = (value: string | undefined): value is string => valueTag(value) === "[object String]";
const piExtensionPath = (): string | undefined => {
  const path = process.env.ENCLAVIS_CONNECT_PI_EXTENSION;
  return isText(path) && isAbsolute(path) ? path : undefined;
};

/**
 * Answers one command on this socket.
 *
 * A body this server could not read is the caller's fault, so it is refused. A
 * command that was read and then failed inside the daemon is not: the daemon
 * broke, and saying the request was invalid would send the owner looking in the
 * wrong place. The loopback page is told the same two things by the same two
 * names, so a fault cannot take a different path through the product depending
 * on which surface the owner used.
 */
const answerCommand = async (request: IncomingMessage, response: ServerResponse, run: (raw: string) => Promise<{ readonly status: number; readonly body: string } | undefined>, unreadable: string): Promise<void> => {
  const fail = (status: number, error: string): void => {
    if (response.headersSent) return;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error }));
  };
  let raw: string;
  try { raw = await readCommandBody(request); }
  catch { fail(400, unreadable); return; }
  try {
    const outcome = await run(raw);
    if (outcome === undefined) { fail(404, "not_found"); return; }
    response.writeHead(outcome.status, { "content-type": "application/json", "content-length": Buffer.byteLength(outcome.body) });
    response.end(outcome.body);
  } catch (error) {
    // The caller hears internal_error only. The daemon log keeps the cause, scrubbed as a report is, and never the request.
    const thrown = error instanceof Error ? error : undefined;
    console.error(JSON.stringify({ event: "control_command_failed", error: thrown?.name ?? typeof error, message: redactText(thrown?.message ?? String(error)).slice(0, 600), frames: appFrames(thrown?.stack) }));
    fail(500, "internal_error");
  }
};

export interface ControlServer {
  readonly socketPath: string;
  readonly server: Server;
  close(): Promise<void>;
}

export { removeStaleControlSocket };

// The largest command carries a shared tool file or a skill's text, so Bring in and skill edits of normal size fit.
const maxCommandBytes = 1024 * 1024;

/** Reads a bounded body. A caller that overruns the limit is disconnected, not buffered. */
const readCommandBody = (request: IncomingMessage, most = maxCommandBytes): Promise<string> => new Promise((resolve, reject) => {
  let value = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    value += chunk;
    if (Buffer.byteLength(value) > most) { request.destroy(); reject(new Error("request body too large")); }
  });
  request.on("end", () => resolve(value));
  request.on("error", reject);
});

export interface ControlServerParts {
  readonly projection: ProductProjection;
  readonly database: OwnerDatabase;
  readonly browser: BrowserServer;
  readonly connections: Connections;
  readonly agents: AgentAccess;
  /** Daemon-private attachment material reader; never a product-control capability. */
  readonly attachmentCredential?: (agentId: string, generation: number) => Promise<string | undefined>;
  readonly agent: AgentOrigin;
  readonly grants: GrantRegister;
  /** Optional for narrow control-server fixtures; production always supplies it. */
  readonly catalogue?: Catalogue;
  /** Optional for narrow control-server fixtures; production always supplies it. */
  readonly packages?: Packages;
  /** Optional for narrow control-server fixtures; production always supplies it. */
  readonly toolkits?: Toolkits;
  readonly channels?: ChannelDelivery;
  readonly herdr?: HerdrHost;
  readonly workspaces?: Workspaces;
  readonly reach?: Reach;
  readonly productState?: ProductState;
  /**
   * The agents this daemon knows how to attach.
   *
   * A pass is asked for by name, and the name is checked against this. A caller
   * that could invent a name would hold a pass belonging to no agent, which no
   * detach could ever end.
   */
  readonly agentIds: readonly string[];
  readonly credentials?: CredentialStore;
  readonly localOwner?: Pick<Catalogue, "invoke" | "propose">;
  readonly socketPath?: string;
  readonly enclavis?: EnclavisAuthorityAdapter;
  readonly usage?: (query: UsageQueryV1) => Promise<UsageReportV1>;
  readonly toolCalls?: (query: ToolCallLogQueryV1) => Promise<ToolCallLogV1>;
  readonly planLimits?: () => Promise<readonly ProviderLimitV1[]>;
  /** A cheap liveness answer that reads no owner state. */
  readonly health?: () => { readonly schema: "ConnectHealthV1"; readonly status: "running"; readonly startedAt: string; readonly version: string; readonly sourceCommit?: string; readonly executableDigest?: string; readonly processId: number; readonly environment: readonly { readonly name: string; readonly used: boolean }[] };
  readonly registrationsChanged?: () => Promise<void>;
  readonly imports?: AgentImports;
  readonly updater?: AppUpdater;
}

type Asked = { readonly agentId: string; readonly revokedBefore: bigint; readonly launch?: AgentAttachmentLeafV1; readonly supplied?: readonly string[] } | { readonly error: string };

export const startControlServer = async ({
  projection,
  database,
  browser,
  connections,
  agents,
  attachmentCredential,
  agent,
  grants,
  catalogue,
  packages,
  toolkits,
  channels,
  herdr,
  workspaces,
  reach,
  productState,
  agentIds,
  credentials,
  localOwner,
  enclavis,
  usage,
  planLimits,
  toolCalls,
  health,
  registrationsChanged,
  imports,
  updater,
  socketPath = controlSocketPath(),
}: ControlServerParts): Promise<ControlServer> => {
  const commands = createPostAuthenticationCommandDispatcher({
    connections,
    agents,
    apps: browser,
    catalogue,
    packages,
    toolkits,
    channels,
    herdr,
    workspaces,
    reach,
    productState,
    presentation: browser.presentation,
    database: database.database,
    status: () => createControlStatus(projection, database, browser, agent, catalogue),
    usage,
    ...(planLimits === undefined ? {} : { planLimits }),
    toolCalls,
    enclavis,
    registrationsChanged,
    imports,
    updater,
    ...(credentials === undefined ? {} : { webhooks: { credentials, origin: () => agent.origin } }),
    ...(localOwner === undefined ? {} : { localOwner }),
  });
  /**
   * Whether a pass may be issued for the agent this request names.
   *
   * A pass is for an agent the owner has attached, and for no one else. A name
   * this daemon does not know gets nothing, and neither does an agent that is
   * not attached now: minting one for a detached agent would hand straight back
   * what the detach took away. The attachment is read at the moment the pass is
   * asked for, so a detach that has already released the record closes this door
   * before it finishes putting the file back.
   */
  const passFor = async (url: string | undefined, includeLaunch: boolean): Promise<Asked> => {
    const parsed = new URL(url ?? "/", "http://connect.invalid");
    const named = parsed.searchParams.get("agent");
    if (named === null || !agentIds.includes(named)) return { error: "unknown_agent" };
    const revokedBefore = grants.timesRevoked(named);
    if (!includeLaunch) {
      let attached: boolean;
      try { attached = await agents.isAttached(named); }
      catch { return { error: "agent_not_attached" }; }
      return attached ? { agentId: named, revokedBefore } : { error: "agent_not_attached" };
    }
    // A session launch needs the complete attachment leaf. It is already the
    // single owner of live attachment, canary, binary, config, and source
    // validation, so an earlier isAttached probe would repeat that work.
    let supplied: readonly string[] = [];
    try { const value: unknown = JSON.parse(parsed.searchParams.get("args") ?? "[]"); if (!Array.isArray(value) || value.length > 128 || value.some((entry) => typeof entry !== "string" || entry.length > 4096)) return { error: "invalid_launch_arguments" }; supplied = value; } catch { return { error: "invalid_launch_arguments" }; }
    const launch = await agents.attachmentLeaf?.(named, undefined, supplied);
    if (launch !== undefined) return { agentId: named, revokedBefore, launch, supplied };
    // An attachment to Enclavis models that waits on Allow, or failed its test after it, says so rather than not attached.
    const waiting = agents.enclavisModels?.(named);
    return { error: waiting === "waiting" ? "enclavis_allow_needed" : waiting === "failed" ? "enclavis_test_failed" : "agent_not_attached" };
  };
  /**
   * Whether the owner detached this agent while its pass was being worked out.
   *
   * Nothing may be awaited between this answer and the mint that follows it.
   */
  const detachedSince = (asked: { readonly agentId: string; readonly revokedBefore: bigint }): boolean =>
    grants.timesRevoked(asked.agentId) !== asked.revokedBefore;
  const routeIs = (url: string | undefined, path: string): boolean => new URL(url ?? "/", "http://connect.invalid").pathname === path;
  // The Connect window holds one open connection here for as long as it runs,
  // and only a request carrying that seat's key may answer an approval. One
  // holder at a time: a second asker is refused while the first stays. The
  // seat goes only to the Connect app's own signed code (window-peer.ts).
  let windowSeat: Buffer | undefined;
  // Private scratch parent only. No listener, public query, log entry or persisted receipt.
  const scratch = process.send && process.platform === "darwin" && !connectEnvironment.headless() ? connectEnvironment.dataDirectory() : undefined;
  const delivery: DesktopDelivery | undefined = scratch && scratch !== defaultDataDirectory() && database.path === join(scratch, "connect.sqlite") &&
    socketPath === join(scratch, "connectd.sock") && process.execPath === join(scratch, "runtime/connectd") &&
    !process.env.ENCLAVIS_CONNECT_INSTALL_PATH && process.env.ENCLAVIS_CONNECT_WINDOW_PATH === join(scratch, "../bin/enclavis-connect-desktop") &&
    browser.runtimeIdentity().status === "verified" ? { attempts: 0 } : undefined;
  watchWindow(() => windowSeat !== undefined);
  const holdsSeat = (req: IncomingMessage): boolean => {
    const asked = req.headers["x-connect-window"];
    if (windowSeat === undefined || typeof asked !== "string") return false;
    const given = Buffer.from(asked);
    return given.length === windowSeat.length && timingSafeEqual(given, windowSeat);
  };
  /*
   * A headless Connect has no window. Then, and only on this owner's socket, the owner's own command
   * line stands in for it when it sends the explicit confirm. On such a box the owner's system account
   * is the boundary. Touch ID left on keeps the window, so that choice is never bypassed.
   */
  const headlessConfirm = (req: IncomingMessage): boolean => headlessConfirmable() && req.headers["x-connect-confirm"] === "yes";
  // One route table for both doors. The API port reaches only the document,
  // health and actions, and an action through it never sits in the window's seat.
  const portRoutes = ["GET /v1/control/openapi.json", "GET /v1/health", "POST /v1/control/action"];
  const routes = (req: IncomingMessage, res: ServerResponse, viaPort: boolean): void => {
    if (viaPort && !portRoutes.includes(`${req.method} ${req.url}`)) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "not_found" })); return; }
    if (req.method === "GET" && routeIs(req.url, "/v1/control/openapi.json")) { const body = `${JSON.stringify(controlOpenApiDocument(), null, 2)}\n`; res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }); res.end(body); return; }
    // service stop asks here on every platform: Windows has no signal to send, and elsewhere the process id health reports can name nothing. The daemon ends as on SIGTERM.
    if (req.method === "POST" && routeIs(req.url, "/v1/control/stop")) { res.writeHead(202).end(); setImmediate(() => process.emit("SIGTERM")); return; }
    if (req.method === "GET" && routeIs(req.url, "/v1/health") && health !== undefined) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(health())); return; }
    if (req.method === "GET" && routeIs(req.url, "/v1/control/credential-helper") && credentials !== undefined && attachmentCredential !== undefined) {
      const query = new URL(req.url ?? "/", "http://connect.invalid").searchParams;
      const agentId = query.get("agent");
      const rawGeneration = query.get("generation");
      const generation = rawGeneration === null ? NaN : Number(rawGeneration);
      const startedAt = Date.now();
      const traceAgentId = agentId !== null && agentIds.includes(agentId) ? agentId : "invalid";
      const traceGeneration = Number.isSafeInteger(generation) ? generation : "invalid";
      // Only a refused, failed or slow ask is logged, since agents ask often.
      const trace = (event: string, status: number): void => {
        console.error(JSON.stringify({ event, agentId: traceAgentId, generation: traceGeneration, elapsedMs: Date.now() - startedAt, status }));
        if (status === 404 && traceAgentId !== "invalid") noteRefusal(database.database, traceAgentId, "credential_helper");
      };
      void (async () => {
        const secret = agentId === null || !Number.isSafeInteger(generation) ? undefined : await attachmentCredential(agentId, generation);
        const row = secret === undefined ? undefined : liveAttachments(database.database).find((candidate) => candidate.agentId === agentId && candidate.generation === generation && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
        if (row?.verifierDigest === undefined) { trace("credential_response_status", 404); res.writeHead(404); res.end(); return; }
        const current = liveAttachments(database.database).find((candidate) => candidate.attachmentId === row.attachmentId && candidate.generation === row.generation && candidate.verifierDigest === row.verifierDigest && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
        if (secret === undefined || current === undefined) { trace("credential_response_status", 404); res.writeHead(404); res.end(); return; }
        const finalSecret = current.lifecycleState === "staging" ? await attachmentCredential(agentId!, generation) : secret;
        const final = liveAttachments(database.database).find((candidate) => candidate.attachmentId === current.attachmentId && candidate.generation === current.generation && candidate.verifierDigest === current.verifierDigest && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
        if (finalSecret !== secret || final === undefined) { trace("credential_response_status", 404); res.writeHead(404); res.end(); return; }
        if (Date.now() - startedAt > 1_000) trace("credential_response_status", 200);
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }); res.end(finalSecret);
      })().catch(() => { if (!res.headersSent) { trace("credential_response_status", 500); res.writeHead(500); res.end(); } });
      return;
    }
    if (req.method === "POST" && req.url === "/v1/control/browser-ticket") {
      const issued = browser.issueTicket();
      const body = `${JSON.stringify({ origin: browser.origin, ...issued })}\n`;
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }); res.end(body); return;
    }
    if (req.method === "GET" && req.url?.startsWith("/v1/control/browser-receipt?ticket_sha256=")) {
      // A half written escape is not a digest, and it must not be a way to
      // throw this daemon over: an exception here leaves the request handler
      // and takes the process with it.
      let ticketSha256: string;
      try { ticketSha256 = decodeURIComponent(req.url.slice("/v1/control/browser-receipt?ticket_sha256=".length)); }
      catch { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "invalid_ticket_digest" })); return; }
      if (!/^[0-9a-f]{64}$/.test(ticketSha256)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "invalid_ticket_digest" })); return; }
      const body = `${JSON.stringify(browser.receiptStatus(ticketSha256))}\n`;
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }); res.end(body); return;
    }
    // A grant is minted here and nowhere else. The socket is the owner's own
    // door, so a helper that can open it is already the owner; what it receives
    // is not the owner's key but a five minute pass to this daemon.
    if (req.method === "POST" && routeIs(req.url, "/v1/control/grants")) {
      // While Connect checks an agent it is attaching, that agent asking for its pass gets the pass the check watches,
      // so a harness that asks by command is seen doing the check. That pass ends when the check does.
      const named = new URL(req.url ?? "/", "http://connect.invalid").searchParams.get("agent");
      const checked = named === null || !agentIds.includes(named) ? undefined : agents.checkingPass?.(named);
      if (checked !== undefined && grants.holds(checked)) {
        const body = `${JSON.stringify({ schema: "AgentGrantV1", model_origin: agent.origin, token: checked, expires_at: new Date(Date.now() + grants.remainingMs(checked)).toISOString() })}\n`;
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(body) }); res.end(body);
        return;
      }
      void passFor(req.url, false).then((asked) => {
        if (!("agentId" in asked)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: asked.error })); return; }
        if (detachedSince(asked)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "agent_not_attached" })); return; }
        const issued = grants.issue(asked.agentId);
        const body = `${JSON.stringify({ schema: "AgentGrantV1", model_origin: agent.origin, ...issued })}\n`;
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(body) }); res.end(body);
      });
      return;
    }
    // A launcher's pass, held open on the socket that asked for it.
    //
    // The answer is written and the connection stays open. That connection is
    // what the pass is bound to: while the launcher runs, it holds the socket;
    // when it stops, or is killed, or the terminal it ran in closes, the socket
    // closes and the pass ends here. Nothing has to be trusted to give it back.
    if (req.method === "POST" && routeIs(req.url, "/v1/control/grants/session")) {
      // Watched from here, before anything is read, so a caller that goes while
      // the record is being read is still seen to have gone.
      let gone = false;
      res.once("close", () => { gone = true; });
      const query = new URL(req.url ?? "/", "http://connect.invalid").searchParams;
      const memoryAsked = query.get("memory");
      // The folder the launcher runs in names the registered project that holds it, if any. Only this
      // socket's own user can ask, so this is the person's own choice, made by where they ran the harness.
      const folder = query.get("cwd");
      const memory = memoryModeNamed(memoryAsked);
      if (memoryAsked !== null && memory === undefined) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "invalid_memory_mode" })); return; }
      void passFor(req.url, true).then((asked) => {
        if (!("agentId" in asked)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: asked.error })); return; }
        if (asked.launch === undefined || detachedSince(asked)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "agent_not_attached" })); return; }
        // This pass ends when the connection asking for it ends. A caller that
        // has already gone will never end it again, so a pass minted for it
        // would hold a launcher's place for as long as this daemon runs.
        if (gone) return;
        let held;
        const project = folder === null ? undefined : projectContaining(database.database, folder);
        const mail = req.headers["x-connect-mailbox"];
        const launch = project && folder && asked.supplied && ["agent", "args", "cwd", "memory"].every(key => query.getAll(key).length <= 1)
          ? { folder, args: asked.supplied, attachment: { database: database.database, generation: asked.launch.attachmentGeneration, projectFolder: project.folder } } : undefined;
        try { held = grants.issueHeld(asked.agentId, mail === undefined ? memory : "private", project?.projectId, mail === undefined ? "launch" : "mailbox", launch); }
        catch { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "too_many_launchers" })); return; }
        if (mail !== undefined) {
          const run = grants.runOf(held.token);
          let bound = false;
          try { bound = !!run && !!project && memoryAsked === null && typeof mail === "string" && bindMailbox(database.database, project.projectId, asked.agentId, run, mail); }
          catch { /* Refuse stale or ambiguous owner state without disclosing a mailbox. */ }
          if (!bound) { held.release(); res.writeHead(403); res.end(); return; }
        }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        // No content-length and no end: the body is one line now, and the rest
        // of this connection is the life of the pass.
        res.write(`${JSON.stringify({ schema: "AgentSessionGrantV1", model_origin: agent.origin, token: held.token, pi_extension_path: piExtensionPath(), launch: asked.launch, ...(project === undefined || held.seat === undefined ? {} : { project: project.name, project_seat: held.seat }) })}\n`);
        res.once("close", () => held.release());
      });
      return;
    }
    if (req.method === "POST" && routeIs(req.url, "/v1/control/window-seat")) {
      req.resume();
      if (windowSeat !== undefined) { res.writeHead(409, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "window_seat_taken" })); return; }
      void peerIsConnectWindow(req.socket).then((isWindow) => {
        if (res.destroyed) return;
        if (!isWindow) { res.writeHead(403, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "window_seat_refused" })); return; }
        if (windowSeat !== undefined) { res.writeHead(409, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "window_seat_taken" })); return; }
        const key = randomBytes(32).toString("base64url");
        const seat = Buffer.from(key);
        windowSeat = seat;
        res.once("close", () => { if (windowSeat === seat) windowSeat = undefined; });
        res.writeHead(200, { "cache-control": "no-store", "x-connect-window": key });
        res.flushHeaders();
      });
      return;
    }
    // One MCP message from the connect command, passed to this daemon's own
    // tool endpoint with the caller's bearer: a harness token or a pass. The
    // endpoint checks that bearer exactly as it checks a harness's own call.
    if (req.method === "POST" && req.url === "/v1/control/mcp") {
      const authorization = req.headers.authorization;
      // A command that leaves stops its call here too, so a call waiting for the person ends as the endpoint ends a harness that left.
      const left = new AbortController();
      res.once("close", () => { if (!res.writableFinished) left.abort(); });
      void readCommandBody(req, 1_048_576).then(async (raw) => {
        const answer = await sendLoopback(`${agent.origin}/mcp`, { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18", ...(authorization === undefined ? {} : { authorization }) }, raw, left.signal);
        res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(answer.body) }); res.end(answer.body);
      }).catch((error: unknown) => {
        if (res.headersSent || left.signal.aborted) return;
        const cause = error instanceof Error && error.message ? error.message.slice(0, 300) : "no cause given";
        res.writeHead(502, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "mcp_unreachable", message: `connectd could not pass this to its own tool address: ${cause}.` }));
      });
      return;
    }
    // A harness's own tool call, from the hook Connect put in that harness. An own ask waits for an
    // answer in Connect only while the owner has the phone remote on.
    if (req.method === "POST" && routeIs(req.url, "/v1/control/harness-hook")) {
      let gone = false;
      res.once("close", () => { gone = !res.writableFinished; });
      const harness = new URL(req.url ?? "/", "http://connect.invalid").searchParams.get("harness") ?? "";
      void readCommandBody(req, 1_048_576).then((raw) => harnessHook(database.database, harness, raw, () => gone)).then((body) => {
        if (!res.headersSent && !res.destroyed) { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(body) }); res.end(body); }
      }, () => { if (!res.headersSent && !res.destroyed) { res.writeHead(200, { "content-length": 0 }); res.end(); } });
      return;
    }
    // The socket is mode 0600, so its only reachable caller is this user. It
    // delegates only its authenticated command vocabulary; grants and browser
    // tickets above remain transport-specific.
    if (req.method === "POST" && req.url?.startsWith("/v1/control/")) {
      if (req.url === "/v1/control/action") {
        void answerCommand(req, res, (raw) => {
          if (viaPort) return commands.executeEnvelope(raw, "desktop-window", { kind: "local-control" });
          const seated = holdsSeat(req);
          return commands.executeEnvelope(raw, "desktop-window", {
            kind: "local-control",
            ...req.headers["x-connect-surface"] === "desktop-window" ? { surface: "desktop-window" as const } : {},
            ...seated || headlessConfirm(req) ? { window: true as const } : {},
          }, seated ? delivery : undefined);
        }, "invalid_control_envelope");
        return;
      }
      if (!["/v1/control/workbench/folder", "/v1/control/workbench/open"].includes(req.url)) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "not_found" })); return; }
      const path = req.url.slice("/v1/control".length);
      void answerCommand(req, res, (raw) => commands.execute(path, raw, "desktop-window", false, undefined), "invalid_control_command");
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  };
  const server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (req, res) => routes(req, res, false));
  server.headersTimeout = 3_000;
  server.requestTimeout = 5_000;
  server.maxHeadersCount = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // A Windows pipe has no mode bits; its default access list already keeps other users from writing to it.
    server.listen(process.platform === "win32" ? openControlPipe(socketPath) : socketPath, () => resolve());
  });
  if (process.platform !== "win32") chmodSync(socketPath, 0o600);
  const bound = lstatSync(socketPath, { bigint: true });
  if (credentials !== undefined) await startControlApi(credentials, (req, res) => routes(req, res, true));
  return {
    socketPath,
    server,
    // A held pass is an open connection that never ends by itself, so waiting
    // for it would mean the daemon never stops when the owner asks it to. Every
    // pass ends when the daemon does, so the connections carrying them end here
    // too.
    close: async () => { await stopControlApi(); await new Promise<void>((resolve, reject) => {
      // The door is shut before the sweep, not after it. A connection accepted
      // between a sweep and the shutting would be missed, and one held pass on
      // it is enough to keep the daemon serving.
      server.close((error) => {
        if (error) { reject(error); return; }
        try {
          const current = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
          if (current && current.dev === bound.dev && current.ino === bound.ino) removeStaleControlSocket(socketPath);
        } catch (error) { reject(error); return; }
        // Final count only after closing the socket, including retries against a vanished card.
        if (!delivery || !process.connected || !process.send) { resolve(); return; }
        // The daemon calls process.exit after close. Give this single write a bounded
        // chance to finish; only the parent can verify receipt. Never resend.
        const deadline = setTimeout(() => resolve(), 500);
        const finish = () => { clearTimeout(deadline); resolve(); };
        try {
          if (browser.runtimeIdentity().status !== "verified") return finish();
          const summary = delivery.attempts === 1 ? delivery : { attempts: delivery.attempts };
          process.send({ schema: "DesktopDeliveryV1", ...summary }, finish);
        } catch { finish(); }
      });
      server.closeAllConnections();
    }); },
  };
};
