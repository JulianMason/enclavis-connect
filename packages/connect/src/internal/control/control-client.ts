import { Agent, request } from "node:http";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { controlPipeOf } from "../lifecycle/windows-host.js";
import { connectEnvironment, defaultSocketPath } from "../lifecycle/connect-environment.js";
import type { BrowserReceiptStatus, IssuedBrowserTicket } from "./browser-server.js";
import type { AgentAttachmentLeafV1 } from "../../agent-access/index.js";
import { agentDisplayName, launchLeafIsSound } from "../agents/agent-adapter.js";

export const controlSocketPath = (): string => defaultSocketPath(dataDirectory());

/** What a client connects to for a control socket path: the path itself, or on Windows the pipe its file names. */
export const controlEndpoint = (socketPath: string): string => process.platform === "win32" ? controlPipeOf(socketPath) : socketPath;

// A session grant may perform one native attachment probe. Keep its client
// deadline bounded, but give that probe the same order of time as --version.
const sessionGrantTimeoutMs = 12_000;

/** Who is answering, read without waiting for anything status gathers. */
export interface ConnectHealth { readonly status: "running"; readonly startedAt: string; readonly version: string; readonly sourceCommit?: string; readonly executableDigest?: string; readonly processId: number; readonly environment?: readonly { readonly name: string; readonly used: boolean }[] }

// Each request opens its own connection (agent: false). A kept alive one can outlive a daemon restart and fail the next ask.
export const readHealth = (socketPath: string): Promise<ConnectHealth | undefined> => new Promise((resolve) => {
  const req = request({ agent: false, socketPath: controlEndpoint(socketPath), path: "/v1/health", method: "GET", timeout: 3_000 }, (res) => {
    let body = "";
    res.once("error", () => resolve(undefined));
    res.once("aborted", () => resolve(undefined));
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => { body += chunk; if (body.length > 4096) req.destroy(); });
    res.on("end", () => {
      try {
        const value = JSON.parse(body) as Partial<ConnectHealth> & { schema?: string };
        resolve(res.statusCode === 200 && value.schema === "ConnectHealthV1" && value.status === "running" && typeof value.startedAt === "string" && typeof value.version === "string" && Number.isSafeInteger(value.processId) && (value.processId ?? 0) > 0 ? value as ConnectHealth : undefined);
      }
      catch { resolve(undefined); }
    });
  });
  const deadline = setTimeout(() => { req.destroy(); resolve(undefined); }, 3_000);
  req.once("close", () => { clearTimeout(deadline); resolve(undefined); });
  req.on("timeout", () => { req.destroy(); });
  req.on("error", () => { resolve(undefined); });
  req.end();
});

// Status includes the caller-visible catalogue. It uses the same finite Product
// Control query as Desktop and browser callers; only the bootstrap ticket and
// agent-grant endpoints remain transport-specific.
export const requestStatus = (socketPath = controlSocketPath(), timeoutMs = 10_000): Promise<ControlStatusV1> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => { if (settled) return; settled = true; req.destroy(); reject(error); };
    const envelope = JSON.stringify({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} });
    const req = request({ agent: false, socketPath: controlEndpoint(socketPath), path: "/v1/control/action", method: "POST", timeout: timeoutMs, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(envelope) } }, (res) => {
      let body = "";
      res.once("error", fail);
      res.once("aborted", () => fail(new Error("connectd interrupted its status response")));
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; if (body.length > 1_048_576) fail(new Error("connectd status response exceeded 1 MiB")); });
      res.on("end", () => {
        if (settled) return;
        if (res.statusCode !== 200) {
          fail(new Error(`connectd returned HTTP ${res.statusCode ?? 0}`));
          return;
        }
        try {
          const value: unknown = JSON.parse(body);
          if (!value || typeof value !== "object" || !("product" in value) || !("browser" in value) || !validateProductProjection(value.product)) { fail(new Error("connectd returned invalid product projection")); return; }
          settled = true;
          resolve(value as ControlStatusV1);
        } catch {
          fail(new Error("connectd returned invalid status JSON"));
        }
      });
    });
    const deadline = setTimeout(() => fail(new Error(`connectd status timed out after ${timeoutMs}ms`)), timeoutMs);
    req.once("close", () => { clearTimeout(deadline); if (!settled) fail(new Error("connectd closed without returning status")); });
    req.on("error", () => fail(new Error("connectd is not answering. Start it, then try again.")));
    req.end(envelope);
  });

/** The operations the owner's command line sends: the plain three, and the answer to a waiting call. */
export const controlCommandOperations = ["query", "prepare", "commit", "resume", "cancel", "retry"] as const;
export type ControlCommandOperation = typeof controlCommandOperations[number];

/** One Product Control action over the owner's socket, answered as parsed JSON. */
/** `confirm` is the owner's explicit yes, which a headless Connect takes in place of its window. */
export const requestControl = (actionId: string, operation: ControlCommandOperation, input: object, socketPath = controlSocketPath(), timeoutMs = 120_000, confirm = false): Promise<unknown> => new Promise((resolve, reject) => {
  const envelope = JSON.stringify({ schema: "connect.control.v1", actionId, operation, input });
  const uncertain = operation === "query" ? "" : " The outcome is unknown. Check the current state before repeating this action.";
  const interrupted = () => reject(new Error(`Connect lost the connection before the reply was complete.${uncertain}`));
  const req = request({ agent: false, socketPath: controlEndpoint(socketPath), path: "/v1/control/action", method: "POST", timeout: timeoutMs, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(envelope), ...confirm ? { "x-connect-confirm": "yes" } : {} } }, (res) => {
    let body = "";
    res.on("error", interrupted);
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => { body += chunk; });
    res.on("end", () => { try { const value: unknown = JSON.parse(body); if (res.statusCode === 200) resolve(value); else reject(new Error(`connectd returned HTTP ${res.statusCode ?? 0}: ${body.slice(0, 200)}`)); } catch { reject(new Error("connectd returned invalid JSON")); } });
  });
  req.setTimeout(timeoutMs, () => {
    reject(new Error(`Connect timed out after ${timeoutMs / 1000} seconds.${uncertain}`));
    req.destroy();
  });
  req.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED") reject(new Error("Could not reach Connect. Check that it is running."));
    else interrupted();
  });
  req.end(envelope);
});

export const requestBrowserTicket = (socketPath = controlSocketPath(), timeoutMs = 2_000): Promise<{ origin: string } & IssuedBrowserTicket> => new Promise((resolve, reject) => {
  let settled = false;
  const fail = (error: Error): void => { if (!settled) { settled = true; req.destroy(); reject(error); } };
  const req = request({ agent: false, socketPath: controlEndpoint(socketPath), path: "/v1/control/browser-ticket", method: "POST", timeout: timeoutMs }, (res) => {
    let body = ""; res.setEncoding("utf8"); res.on("data", (chunk: string) => { body += chunk; if (body.length > 16_384) fail(new Error("browser ticket response exceeded limit")); });
    res.on("end", () => { if (settled) return; if (res.statusCode !== 200) { fail(new Error(`connectd returned HTTP ${res.statusCode ?? 0}`)); return; } try { const value = JSON.parse(body) as { origin?: unknown; ticket?: unknown; ticket_sha256?: unknown; issued_at?: unknown }; if (typeof value.origin !== "string" || typeof value.ticket !== "string" || typeof value.ticket_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.ticket_sha256) || typeof value.issued_at !== "string") throw new Error(); settled = true; resolve({ origin: value.origin, ticket: value.ticket, ticket_sha256: value.ticket_sha256, issued_at: value.issued_at }); } catch { fail(new Error("connectd returned invalid browser ticket")); } });
  });
  req.setTimeout(timeoutMs, () => fail(new Error(`connectd browser ticket timed out after ${timeoutMs}ms`)));
  req.on("error", () => fail(new Error("connectd is not answering. Start it, then try again."))); req.end();
});

export const requestBrowserReceipt = (ticketSha256: string, socketPath = controlSocketPath(), timeoutMs = 2_000): Promise<BrowserReceiptStatus> => new Promise((resolve, reject) => {
  if (!/^[0-9a-f]{64}$/.test(ticketSha256)) { reject(new Error("connectd browser receipt requires a SHA-256 ticket identifier")); return; }
  let settled = false;
  const fail = (error: Error): void => { if (!settled) { settled = true; req.destroy(); reject(error); } };
  const req = request({ agent: false, socketPath: controlEndpoint(socketPath), path: `/v1/control/browser-receipt?ticket_sha256=${ticketSha256}`, method: "GET", timeout: timeoutMs }, (res) => {
    let body = ""; res.setEncoding("utf8"); res.on("data", (chunk: string) => { body += chunk; if (body.length > 16_384) fail(new Error("browser receipt response exceeded limit")); });
    res.on("end", () => { if (settled) return; if (res.statusCode !== 200) { fail(new Error(`connectd returned HTTP ${res.statusCode ?? 0}`)); return; } try { const value = JSON.parse(body) as Partial<BrowserReceiptStatus>; if (value.schema !== "BrowserReceiptStatusV1" || value.ticket_sha256 !== ticketSha256 || !["pending", "redeemed", "expired", "unknown"].includes(String(value.state)) || typeof value.session_issued !== "boolean" || (value.issued_at !== undefined && typeof value.issued_at !== "string") || (value.redeemed_at !== undefined && typeof value.redeemed_at !== "string")) throw new Error(); settled = true; resolve(value as BrowserReceiptStatus); } catch { fail(new Error("connectd returned invalid browser receipt")); } });
  });
  req.setTimeout(timeoutMs, () => fail(new Error(`connectd browser receipt timed out after ${timeoutMs}ms`)));
  req.on("error", () => fail(new Error("connectd is not answering. Start it, then try again."))); req.end();
});

// A busy daemon may take seconds to restore and attest a harness file before it answers, so the helper waits for it. A daemon
// that is not running fails at once: the socket is missing or refuses.
export const requestAttachmentCredential = (agentId: string, generation: number, socketPath = controlSocketPath(), timeoutMs = 30_000): Promise<string> => new Promise((resolve, reject) => {
  const startedAt = Date.now();
  const trace = (event: string, status?: number): void => console.error(JSON.stringify({ event, agent: "internal", generation: Number.isSafeInteger(generation) ? generation : "invalid", elapsedMs: Date.now() - startedAt, ...(status === undefined ? {} : { status }) }));
  trace("credential_helper_start");
  const suffix = `&generation=${generation}`;
  const req = request({ agent: false, socketPath: controlEndpoint(socketPath), path: `/v1/control/credential-helper?agent=${encodeURIComponent(agentId)}${suffix}`, method: "GET", timeout: timeoutMs }, (res) => {
    let body = ""; res.setEncoding("utf8"); res.on("data", (chunk: string) => { body += chunk; if (body.length > 32_768) req.destroy(new Error("credential response exceeded limit")); });
    res.on("end", () => {
      trace("credential_helper_response_status", res.statusCode ?? 0);
      if (res.statusCode === 200) { resolve(body); return; }
      // A refused pass tells the owner, beside the trace lines, the one thing to do.
      if (res.statusCode === 404) console.error(`Connect needs to repair its link to ${agentDisplayName(agentId) ?? "this harness"}. Open Enclavis Connect and choose Repair.`);
      reject(new Error("attachment credential unavailable"));
    });
  });
  req.once("socket", () => trace("credential_helper_socket_assigned"));
  req.setTimeout(timeoutMs, () => { trace("credential_helper_timeout"); req.destroy(new Error("credential helper timed out")); });
  req.on("error", (error) => { trace("credential_helper_error"); reject(error); }); req.end();
});

/** What a helper receives: where to send model calls, and a pass that soon expires. */
export interface AgentGrantV1 {
  readonly schema: "AgentGrantV1";
  readonly model_origin: string;
  readonly token: string;
  readonly expires_at: string;
}

/**
 * What to tell the owner when connectd refuses a pass.
 *
 * There are few reasons and each has one plain cause, so the owner is told the
 * cause rather than a status code they would have to look up.
 */
/** The one step that gives a harness its Enclavis models: the owner's Allow. */
export const allowCommand = "enclavis-connect control enclavis.allow commit '{}' --confirm";
export const allowStep = (): string => connectEnvironment.noMacDesktop() ? `Run ${allowCommand}` : "Open Connect, then Account, then Allow.";

const refusal = (status: number, body: string): Error => {
  const reason = ((): unknown => { try { return (JSON.parse(body) as { error?: unknown }).error; } catch { return undefined; } })();
  if (reason === "unknown_agent") return new Error("connectd does not know a harness by that name");
  if (reason === "agent_not_attached") return new Error("that harness is not attached, so there is no pass for it");
  if (reason === "enclavis_allow_needed") return new Error(`that harness waits for your Allow to use your Enclavis models. ${allowStep()}`);
  if (reason === "enclavis_test_failed") return new Error("that harness failed its test with your Enclavis models, so it cannot run yet. Connect tests it again when it next connects to Enclavis.");
  if (reason === "too_many_launchers") return new Error("connectd is holding as many launcher passes as it can");
  return new Error(`connectd returned HTTP ${status}`);
};

export const requestGrant = (agentId: string, socketPath = controlSocketPath(), timeoutMs = 2_000): Promise<AgentGrantV1> => new Promise((resolve, reject) => {
  let settled = false;
  const fail = (error: Error): void => { if (!settled) { settled = true; req.destroy(); reject(error); } };
  const req = request({ agent: false, socketPath: controlEndpoint(socketPath), path: `/v1/control/grants?agent=${encodeURIComponent(agentId)}`, method: "POST", timeout: timeoutMs }, (res) => {
    let body = ""; res.setEncoding("utf8"); res.on("data", (chunk: string) => { body += chunk; if (body.length > 16_384) fail(new Error("grant response exceeded limit")); });
    res.on("end", () => {
      if (settled) return;
      if (res.statusCode !== 200) { fail(refusal(res.statusCode ?? 0, body)); return; }
      try {
        const value = JSON.parse(body) as Partial<AgentGrantV1>;
        if (value.schema !== "AgentGrantV1" || typeof value.model_origin !== "string" || !value.model_origin.startsWith("http://127.0.0.1:") || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token) || typeof value.expires_at !== "string") throw new Error();
        settled = true;
        resolve({ schema: "AgentGrantV1", model_origin: value.model_origin, token: value.token, expires_at: value.expires_at });
      } catch { fail(new Error("connectd returned an invalid grant")); }
    });
  });
  req.setTimeout(timeoutMs, () => fail(new Error(`connectd grant timed out after ${timeoutMs}ms`)));
  req.on("error", () => fail(new Error("connectd is not answering. Start it, then try again."))); req.end();
});

/**
 * A pass for an agent this process is about to start, held for as long as this
 * process keeps the connection.
 *
 * The connection is the pass. Nothing here has to remember to give it back: if
 * this process ends, however it ends, the socket closes and connectd ends the
 * pass. `release` is the tidy way to say the same thing.
 */
export interface HeldAgentGrant {
  readonly model_origin: string;
  readonly token: string;
  readonly pi_extension_path?: string;
  readonly launch?: AgentAttachmentLeafV1;
  /** The registered project this launcher's folder is in, and the seat its harness hands over for it. */
  readonly project?: { readonly name: string; readonly seat: string };
  readonly isCurrent: () => boolean;
  release(): void;
}
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && Object.prototype.toString.call(value) === "[object Object]";
const decodeLaunch = (value: unknown, token: string): AgentAttachmentLeafV1 | undefined => {
  if (!isRecord(value)) return undefined;
  const candidate = value;
  const argv = candidate.argv;
  if (typeof candidate.attachmentGeneration !== "number" || !Number.isSafeInteger(candidate.attachmentGeneration) || candidate.attachmentGeneration < 1 || typeof candidate.installationVersion !== "string" || typeof candidate.executablePath !== "string" || !candidate.executablePath.startsWith("/") || typeof candidate.configPath !== "string" || !candidate.configPath.startsWith("/") || typeof candidate.cwd !== "string" || !candidate.cwd.startsWith("/") || !Array.isArray(argv) || argv.length < 1 || argv[0] !== candidate.executablePath || argv.some((item) => typeof item !== "string")) return undefined;
  const environment = candidate.environment;
  if (environment !== undefined && (!isRecord(environment) || !Object.values(environment).every((item) => typeof item === "string"))) return undefined;
  if (candidate.grantTokenEnvironmentVariable !== undefined && (typeof candidate.grantTokenEnvironmentVariable !== "string" || candidate.grantTokenEnvironmentVariable.length === 0)) return undefined;
  const environmentRecord = environment === undefined ? undefined : Object.fromEntries(Object.entries(environment).map(([key, item]) => [key, String(item)]));
  const leaf: AgentAttachmentLeafV1 = { attachmentGeneration: candidate.attachmentGeneration, installationVersion: candidate.installationVersion, executablePath: candidate.executablePath, configPath: candidate.configPath, cwd: candidate.cwd, argv: argv.map((item) => String(item)), ...(environmentRecord === undefined ? {} : { environment: environmentRecord }), ...(candidate.grantTokenEnvironmentVariable === undefined ? {} : { grantTokenEnvironmentVariable: candidate.grantTokenEnvironmentVariable }), ...(candidate.connectTokenEnvironment === true ? { connectTokenEnvironment: true } : {}), ...(candidate.credentialHelper === true ? { credentialHelper: true } : {}) };
  return launchLeafIsSound(leaf, token) ? leaf : undefined;
};

/** Where `run` puts `<harness>:<seat>` for that harness's credential helper; another harness started inside it does not use it. */
export const PROJECT_SEAT_ENV = "ENCLAVIS_CONNECT_PROJECT_SEAT";

export const ROOM_TOKEN_ENV = "ENCLAVIS_CONNECT_ROOM_TOKEN";

/** Both CLI entry points must preserve the launcher's project. The server checks seat lifetime. */
export const harnessCredential = async (agentId: string, generation: number, socket?: string): Promise<string> => {
  const room = process.argv.includes("--room");
  const value = process.env[room ? ROOM_TOKEN_ENV : PROJECT_SEAT_ENV];
  if (room && !value?.startsWith(`${agentId}:`)) throw new Error("Room credential unavailable.");
  if (!value?.startsWith(`${agentId}:`)) return requestAttachmentCredential(agentId, generation, socket);
  const seat = value.slice(agentId.length + 1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(seat)) throw new Error("Invalid project seat.");
  return seat;
};
export const holdGrant = (agentId: string, supplied: readonly string[] = [], memory: string | undefined = undefined, socketPath = controlSocketPath(), timeoutMs = sessionGrantTimeoutMs, cwd: string | undefined = undefined, mailbox?: string): Promise<HeldAgentGrant> => new Promise((resolve, reject) => {
  // The response stream is the lifetime of the held grant. A dedicated
  // keep-alive agent prevents Node's default `Connection: close` behaviour
  // from closing that stream immediately after the first line is read.
  const agent = new Agent({ keepAlive: true });
  let settled = false;
  const fail = (error: Error): void => { if (!settled) { settled = true; req.destroy(); agent.destroy(); reject(error); } };
  const req = request({ agent, headers: mailbox ? { "x-connect-mailbox": mailbox } : {}, socketPath: controlEndpoint(socketPath), path: `/v1/control/grants/session?agent=${encodeURIComponent(agentId)}&args=${encodeURIComponent(JSON.stringify(supplied))}${memory === undefined ? "" : `&memory=${encodeURIComponent(memory)}`}${cwd === undefined ? "" : `&cwd=${encodeURIComponent(cwd)}`}`, method: "POST", timeout: timeoutMs }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    // The answer is one line and the connection then stays open, so this reads
    // to the newline rather than waiting for an end that will not come while
    // the pass is alive.
    res.on("data", (chunk: string) => {
      if (settled) return;
      body += chunk;
      if (body.length > 16_384) { fail(new Error("session grant response exceeded limit")); return; }
      const line = body.indexOf("\n");
      if (line < 0) return;
      if (res.statusCode !== 200) { fail(refusal(res.statusCode ?? 0, body)); return; }
      try {
        const value: unknown = JSON.parse(body.slice(0, line));
        if (!isRecord(value) || value.schema !== "AgentSessionGrantV1" || typeof value.model_origin !== "string" || !value.model_origin.startsWith("http://127.0.0.1:") || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token) || (value.pi_extension_path !== undefined && (typeof value.pi_extension_path !== "string" || !value.pi_extension_path.startsWith("/"))) || (value.project_seat !== undefined && (typeof value.project_seat !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.project_seat) || value.project_seat === value.token || typeof value.project !== "string"))) throw new Error();
        settled = true;
        // The read timeout goes now. A pass that is meant to outlive a long
        // agent session must not be cut short by a clock meant for an answer.
        req.setTimeout(0);
        let released = false;
        let current = true;
        res.once("close", () => { current = false; });
        res.once("end", () => { current = false; });
        req.once("close", () => { current = false; });
        req.once("error", () => { current = false; });
        const launch = decodeLaunch(value.launch, value.token);
        resolve({ model_origin: value.model_origin, token: value.token, ...(typeof value.pi_extension_path === "string" ? { pi_extension_path: value.pi_extension_path } : {}), ...(launch === undefined ? {} : { launch }), ...(typeof value.project_seat === "string" ? { project: { name: String(value.project), seat: value.project_seat } } : {}), isCurrent: () => current && !released, release: () => { if (released) return; released = true; current = false; req.destroy(); agent.destroy(); } });
      } catch { fail(new Error("connectd returned an invalid session grant")); }
    });
    // A refusal is one short body with no newline, so it arrives as an end
    // rather than as the line a pass would have been.
    res.on("end", () => fail(res.statusCode === 200 ? new Error("connectd ended the session grant") : refusal(res.statusCode ?? 0, body)));
  });
  req.setTimeout(timeoutMs, () => fail(new Error(`connectd session grant timed out after ${timeoutMs}ms`)));
  req.on("error", () => fail(new Error("connectd is not answering. Start it, then try again.")));
  req.end();
});
