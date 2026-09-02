import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { ProductProjection } from "../projection/product-projection.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { controlSocketPath } from "./control-client.js";
import type { BrowserServer } from "./browser-server.js";
import type { Connections } from "../../connections/index.js";
import { handleConnectionApply, handleConnectionPrepare, type CommandResponse } from "./connection-commands.js";
import { handlePackageRecipePrepare } from "./package-recipe-commands.js";
import { handleAgentApply, handleAgentPrepare } from "./agent-commands.js";
import type { AgentAccess } from "../../agent-access/index.js";
import type { GrantRegister } from "../agents/grants.js";
import { listPendingInvocationApprovals } from "../persistence/invocation-store.js";
import type { Catalogue } from "../../catalogue/index.js";
import { handleInvocationResume } from "./invocation-commands.js";
import { handleMcpAppOpen, handleMcpAppRead } from "./mcp-app-commands.js";
import { handlePackageApply, handlePackagePrepare } from "./package-commands.js";
import type { Packages } from "../../packages/index.js";
import type { HerdrHost } from "../host/herdr-host.js";
import { handleWorkbenchFolder, handleWorkbenchOpen } from "./workbench-commands.js";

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
const answerCommand = async (request: IncomingMessage, response: ServerResponse, run: (raw: string) => Promise<CommandResponse>, unreadable: string): Promise<void> => {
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
    response.writeHead(outcome.status, { "content-type": "application/json", "content-length": Buffer.byteLength(outcome.body) });
    response.end(outcome.body);
  } catch { fail(500, "internal_error"); }
};

/** Where an attached agent sends its model calls. Metadata, never a secret. */
export interface AgentOrigin { readonly origin: string }

export interface ControlServer {
  readonly socketPath: string;
  readonly server: Server;
  close(): Promise<void>;
}

export const removeStaleControlSocket = (socketPath: string): void => {
  try { unlinkSync(socketPath); } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
};

export const createControlStatus = async (projection: ProductProjection, database: OwnerDatabase, browser: Pick<BrowserServer, "origin">, agent: AgentOrigin): Promise<ControlStatusV1> => {
  const product = await projection.snapshot();
  if (!validateProductProjection(product)) throw new Error("daemon projection violated ProductProjectionV1 invariants");
  return { schema: "ControlStatusV1", product, database: { owner: "connectd", schemaVersion: database.schemaVersion }, credentialStore: inspectCredentialStore(), browser: { origin: browser.origin, transport: "authenticated-same-origin" }, agent: { modelOrigin: agent.origin, transport: "loopback-grant" }, pendingApprovals: listPendingInvocationApprovals(database.database) };
};

const maxCommandBytes = 8 * 1024;

/** Reads a bounded body. A caller that overruns the limit is disconnected, not buffered. */
const readCommandBody = (request: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let value = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    value += chunk;
    if (Buffer.byteLength(value) > maxCommandBytes) { request.destroy(); reject(new Error("request body exceeded 8 KiB")); }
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
  readonly agent: AgentOrigin;
  readonly grants: GrantRegister;
  /** Optional for narrow control-server fixtures; production always supplies it. */
  readonly catalogue?: Catalogue;
  /** Optional for narrow control-server fixtures; production always supplies it. */
  readonly packages?: Packages;
  /** Optional in narrow fixtures; production supplies the fail-closed Herdr seam. */
  readonly herdr?: HerdrHost;
  /**
   * The agents this daemon knows how to attach.
   *
   * A pass is asked for by name, and the name is checked against this. A caller
   * that could invent a name would hold a pass belonging to no agent, which no
   * detach could ever end.
   */
  readonly agentIds: readonly string[];
  readonly socketPath?: string;
}

type Asked = { readonly agentId: string; readonly revokedBefore: bigint } | { readonly error: string };

export const startControlServer = async ({
  projection,
  database,
  browser,
  connections,
  agents,
  agent,
  grants,
  catalogue,
  packages,
  herdr,
  agentIds,
  socketPath = controlSocketPath(),
}: ControlServerParts): Promise<ControlServer> => {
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
  const passFor = async (url: string | undefined): Promise<Asked> => {
    const named = new URL(url ?? "/", "http://connect.invalid").searchParams.get("agent");
    if (named === null || !agentIds.includes(named)) return { error: "unknown_agent" };
    // Reading the record takes time, and a detach can finish inside that time.
    // A detach puts the file back first and ends the agent's passes last, so a
    // count that has not moved by the time the pass is minted means no detach
    // finished while this answer was being worked out. Without it, a read that
    // said attached could be followed by the detach, and the pass minted after
    // it would be one nothing takes away.
    const revokedBefore = grants.timesRevoked(named);
    let attached: boolean;
    // A projection this daemon cannot read is not permission to issue a pass.
    try { attached = (await projection.snapshot()).agentAccess.agents.some((entry) => entry.agentId === named && entry.attached); }
    catch { return { error: "agent_not_attached" }; }
    return attached ? { agentId: named, revokedBefore } : { error: "agent_not_attached" };
  };
  /**
   * Whether the owner detached this agent while its pass was being worked out.
   *
   * Nothing may be awaited between this answer and the mint that follows it.
   */
  const detachedSince = (asked: { readonly agentId: string; readonly revokedBefore: bigint }): boolean =>
    grants.timesRevoked(asked.agentId) !== asked.revokedBefore;
  const routeIs = (url: string | undefined, path: string): boolean => new URL(url ?? "/", "http://connect.invalid").pathname === path;
  const server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (req, res) => {
    if (req.method === "GET" && req.url === "/v1/control/status") {
      void createControlStatus(projection, database, browser, agent).then((status) => {
        const body = `${JSON.stringify(status)}\n`;
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
      }).catch(() => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "projection_unavailable" }));
      });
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
      void passFor(req.url).then((asked) => {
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
      void passFor(req.url).then((asked) => {
        if (!("agentId" in asked)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: asked.error })); return; }
        if (detachedSince(asked)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "agent_not_attached" })); return; }
        // This pass ends when the connection asking for it ends. A caller that
        // has already gone will never end it again, so a pass minted for it
        // would hold a launcher's place for as long as this daemon runs.
        if (gone) return;
        let held;
        try { held = grants.issueHeld(asked.agentId); }
        catch { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "too_many_launchers" })); return; }
        // This response deliberately remains open for the life of the child
        // agent. The control server otherwise applies its normal short socket
        // timeout and can revoke the pass in the middle of a multi-step turn.
        // The client closing this socket, agent detachment, or daemon shutdown
        // remains the sole end condition for a launcher-held grant.
        req.socket.setTimeout(0);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        // No content-length and no end: the body is one line now, and the rest
        // of this connection is the life of the pass.
        const piExtension = process.env.ENCLAVIS_CONNECT_PI_EXTENSION;
        res.write(`${JSON.stringify({ schema: "AgentSessionGrantV1", model_origin: agent.origin, token: held.token, ...(typeof piExtension === "string" && piExtension.startsWith("/") ? { pi_extension_path: piExtension } : {}) })}\n`);
        res.once("close", () => held.release());
      });
      return;
    }
    // The socket is mode 0600, so its only reachable caller is this user. That is
    // the same trust boundary as the credential store the daemon writes into, and
    // it is what lets the installed window act without a second secret.
    if (req.method === "POST" && (req.url === "/v1/control/connections/prepare" || req.url === "/v1/control/connections/apply")) {
      const apply = req.url.endsWith("/apply");
      void answerCommand(req, res, (raw) => apply ? handleConnectionApply(connections, raw, "desktop-window") : handleConnectionPrepare(connections, raw), "invalid_connection_request");
      return;
    }
    if (req.method === "POST" && req.url === "/v1/control/invocations/resume") {
      if (catalogue === undefined) { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "catalogue_unavailable" })); return; }
      void answerCommand(req, res, (raw) => handleInvocationResume(catalogue, raw), "invalid_invocation_approval");
      return;
    }
    if (req.method === "POST" && req.url === "/v1/control/apps/open") {
      void answerCommand(req, res, async (raw) => handleMcpAppOpen(browser, raw), "invalid_mcp_app_request");
      return;
    }
    if (req.method === "POST" && req.url === "/v1/control/apps/read") {
      void answerCommand(req, res, async (raw) => handleMcpAppRead(browser, raw), "invalid_mcp_app_bridge_request");
      return;
    }
    // Attaching an agent runs that agent's own binary twice and waits for both
    // calls to arrive here, so this answer can be a minute or more in coming.
    // The caller is told nothing until the change has settled one way or the
    // other, because a half told attachment is the one thing the owner must
    // never be shown.
    if (req.method === "POST" && (req.url === "/v1/control/agents/prepare" || req.url === "/v1/control/agents/apply")) {
      const apply = req.url.endsWith("/apply");
      void answerCommand(req, res, (raw) => apply ? handleAgentApply(agents, raw, "desktop-window") : handleAgentPrepare(agents, raw), "invalid_agent_request");
      return;
    }
    if (req.method === "POST" && (req.url === "/v1/control/packages/prepare" || req.url === "/v1/control/packages/apply")) {
      if (packages === undefined) { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "packages_unavailable" })); return; }
      const apply = req.url.endsWith("/apply");
      void answerCommand(req, res, (raw) => apply ? handlePackageApply(packages, raw, "desktop-window") : handlePackagePrepare(packages, raw), "invalid_package_request");
      return;
    }
    if (req.method === "POST" && req.url === "/v1/control/package-recipes/prepare") {
      if (packages === undefined) { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "packages_unavailable" })); return; }
      void answerCommand(req, res, (raw) => handlePackageRecipePrepare(packages, connections, raw), "invalid_package_recipe_request");
      return;
    }
    if (req.method === "POST" && req.url === "/v1/control/workbench/folder") {
      void answerCommand(req, res, (raw) => handleWorkbenchFolder(herdr, raw, "desktop-window"), "invalid_workbench_folder");
      return;
    }
    if (req.method === "POST" && req.url === "/v1/control/workbench/open") {
      void answerCommand(req, res, (raw) => handleWorkbenchOpen(herdr, raw, "desktop-window"), "invalid_workbench_open");
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  server.headersTimeout = 3_000;
  server.requestTimeout = 5_000;
  server.maxHeadersCount = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o600);
  return {
    socketPath,
    server,
    // A held pass is an open connection that never ends by itself, so waiting
    // for it would mean the daemon never stops when the owner asks it to. Every
    // pass ends when the daemon does, so the connections carrying them end here
    // too.
    close: () => new Promise<void>((resolve, reject) => {
      // The door is shut before the sweep, not after it. A connection accepted
      // between a sweep and the shutting would be missed, and one held pass on
      // it is enough to keep the daemon serving.
      server.close((error) => {
        if (error) { reject(error); return; }
        if (existsSync(socketPath)) unlinkSync(socketPath);
        resolve();
      });
      server.closeAllConnections();
    }),
  };
};
