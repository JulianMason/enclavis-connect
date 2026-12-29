/*
 * The local Enclavis runner, reached over the sealed link. Connect finds the runner's installed
 * command and home, checks that it answers as a runner before it sends any pass,
 * and holds one runner session for every device, in memory only: never on disk, in a log or in a
 * record. Each WebSocket gets a fresh ticket from that session. A device reaches the runner's /ws, its
 * live browser stream, its public description and its byte routes (attachment upload, asset read, and
 * the browser stream's download and upload), and nothing else.
 */
import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { request as httpRequest, type ClientRequest } from "node:http";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { basename, dirname, join } from "node:path";
import type WebSocket from "ws";
import { onPath } from "../agents/adapters/agent-binary.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { loopbackSocket } from "./mac-link.js";
import { installRunner, runnerBehind, runnerNote, setAsideOther } from "./runner-install.js";
import type { LinkMember } from "./member-keys.js";
import { sendOutbound, type OutboundResponse } from "../upstream/http-request.js";

/** What the runner lets Connect do for a device. Nothing that manages access or settings. */
const scopes = ["orchestration:read", "orchestration:operate", "filesystem:read", "filesystem:write", "terminal:read", "terminal:operate", "source-control:write", "providers:manage", "preview:operate"];
const subject = "connect";
const describePath = "/.well-known/t3/environment";
/** A session this close to its end is made again before the next WebSocket. */
const renewMs = 60 * 60_000;
/** How long Connect's stop waits for the revoke. */
const closeMs = 5_000;
const notRunning = JSON.stringify({ error: { message: "Enclavis is not running on this Mac.", code: "runner_unavailable" } });

/** The largest body a device sends on a byte route, and the largest answer: RUNNER_BYTES_CAP in sealed-link-web. */
/** The team member a link's key belongs to, for the runner's Activity: set by Connect, never by the device. */
const memberHeaders = (who: LinkMember | undefined): Record<string, string> => who === undefined ? {} : { "x-enclavis-member-id": who.memberId, "x-enclavis-member-name": encodeURIComponent(who.name) };

export const runnerBytesCap = 25 * 1024 * 1024;
// The signed token is one segment, <base64url>.<signature>, and the path is the authority: no runner session goes with it.
const token = "[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+";
const uploadPath = new RegExp(`^/api/attachments/upload/${token}$`);
const assetPath = new RegExp(`^/api/assets/${token}/[^/]+$`);
// The browser stream's byte routes carry no signed token, so Connect adds its own ticket to each.
const previewPrefix = "/api/preview-stream/";
const previewUpload = `${previewPrefix}upload`;
const previewDownload = `${previewPrefix}download`;
/**
 * The runner's byte routes: true for POST of an attachment or browser stream upload, GET or HEAD of an
 * asset by its token and name, and GET of a browser stream download; false for anything else under
 * their prefixes, undefined for any other path.
 */
export const runnerBytesRoute = (method: string, path: string): boolean | undefined => !/^\/api\/(assets|attachments|preview-stream)(\/|$)/.test(path) ? undefined
  : (method === "POST" && (uploadPath.test(path) || path === previewUpload)) || ((method === "GET" || method === "HEAD") && assetPath.test(path)) || (method === "GET" && path === previewDownload);
const bytesAsked = new Set(["content-type", "range", "if-range", "if-none-match", "if-modified-since"]);
// Answers only: content-disposition carries the file name of a browser stream download.
const bytesAnswered = ["content-type", "content-length", "content-range", "etag", "cache-control", "last-modified", "accept-ranges", "content-disposition"];
const tooLarge = JSON.stringify({ error: { message: "That is larger than 25 MB.", code: "too_large", limit: runnerBytesCap } });
const lengthRequired = JSON.stringify({ error: { message: "An upload says its size in Content-Length.", code: "length_required" } });
const lengthWrong = JSON.stringify({ error: { message: "The upload was not the size its Content-Length said.", code: "length_mismatch" } });
const runnerFailed = JSON.stringify({ error: { message: "Enclavis on this Mac did not answer that.", code: "runner_unavailable" } });

/**
 * How a byte answer goes back to the device. sent runs once the chunk is on its way, so the next is read only then.
 * reset stops an answer already begun, with the JSON error that says why.
 */
export interface BytesReply { head(status: number, headers: Record<string, string>): void; body(chunk: Buffer, sent: () => void): void; end(): void; reset(reason: string): void }
/** The device's body as it arrives, and the drop of the whole request. */
export interface BytesRequest { write(chunk: Buffer): void; end(): void; destroy(): void }

/** The runner's command and its home folder, the T3CODE_HOME its service runs with. */
interface RunnerPlace { readonly command: string; readonly baseDir: string }

/** What a device may reach on the runner, and the end of it all. */
export interface RunnerBridge {
  readonly paths: readonly string[];
  readonly gets: readonly string[];
  /** A loopback WebSocket to the runner with a fresh ticket, or undefined when the runner is not there. */
  open(asked: URL, protocols: readonly string[], who?: LinkMember): Promise<WebSocket | undefined>;
  get(path: string): Promise<{ readonly status: number; readonly body: string }>;
  /**
   * One request on a byte route, its body streamed to the runner and its answer streamed back, each
   * at most runnerBytesCap. Only the listed headers pass either way. The path is never logged.
   */
  bytes(method: string, target: URL, asked: Readonly<Record<string, unknown>>, reply: BytesReply, who?: LinkMember): BytesRequest;
  /** Revokes Connect's runner session and closes every runner WebSocket at once. */
  end(): void;
  /** How many runner WebSockets are open now. */
  activity(): { readonly open: number };
  /** As end, for Connect's stop: no runner WebSocket after it, and the revoke waits a few seconds at most. */
  close(): Promise<void>;
  /** Whether this Mac's runner answers: ready, installed but not answering, or no command at all. */
  state(): Promise<RunnerState>;
  /**
   * Runs the runner's service install once for each time it is not ready, then gives the state. With no
   * runner, that one try first puts the pinned runner here; a note says in plain words why it cannot.
   * Connect's own runner at a version other than the pin moves to the pin the same way, ready or not.
   * again runs it for Connect's own ready runner too, so a service installed before gets a new model door.
   */
  installOnce(again?: boolean): Promise<{ readonly state: RunnerState; readonly note?: string }>;
  /** As state, but installing while installOnce runs, so a wait can say the runner is being set up. */
  shown(): Promise<RunnerShown>;
}

export type RunnerState = "ready" | "not_ready" | "missing";
export type RunnerShown = RunnerState | "installing";

/** A Connect linked to Enclavis sets up a missing runner with no press. It never throws: a failed try is logged and a repair press stays. */
export const setUpMissingRunner = async (runner: Pick<RunnerBridge, "state" | "installOnce">): Promise<void> => {
  try {
    if (await runner.state() !== "missing") return;
    const done = await runner.installOnce();
    console.error(JSON.stringify({ event: "runner_setup", outcome: "linked_auto", state: done.state, ...(done.note === undefined ? {} : { note: done.note }) }));
  } catch (error) {
    console.error(JSON.stringify({ event: "runner_setup", outcome: "linked_auto_failed", message: error instanceof Error ? error.message : String(error) }));
  }
};

/**
 * The home an installed enclavis command runs in. The runner's install writes the command as a
 * short script, or a link, that runs <home>/runtime/versions/<version>/t3 (pinnedRuntime.ts in the
 * runner), so a home set with T3CODE_HOME shows in the command itself.
 */
const homeOf = async (command: string): Promise<string | undefined> => {
  try {
    const real = await realpath(command);
    const script = (await stat(real)).size <= 4096 ? /^#!\/bin\/sh\nexec '((?:[^']|'\\'')*)' "\$@"\n$/.exec(await readFile(real, "utf8"))?.[1]?.replaceAll("'\\''", "'") : undefined;
    const target = script ?? real;
    const versions = dirname(dirname(target));
    return basename(target) === "t3" && basename(versions) === "versions" && basename(dirname(versions)) === "runtime" ? dirname(dirname(versions)) : undefined;
  } catch { return undefined; }
};

/**
 * The enclavis command on Connect's PATH, else in ~/.local/bin (the runner installer's folder, which launchd's PATH lacks) or the other usual folders,
 * and its home: the one the command names, else the runner's default (cli/install.ts and os-jank.ts in the runner).
 */
const installedRunner = async (): Promise<RunnerPlace | undefined> => {
  const command = onPath("enclavis", process.env.PATH ?? "");
  return command === undefined ? undefined : { command, baseDir: await homeOf(command) ?? join(homedir(), ".enclavis") };
};

/** A Connect on a named data folder reaches only the runner its runner setting names, never the one installed here. */
export const findRunner = async (): Promise<RunnerPlace | undefined> => {
  const named = connectEnvironment.runner();
  return named === undefined ? await installedRunner() : named ?? undefined;
};

/**
 * The port the runner records in its home while it runs, once that port answers its description as a
 * runner does. The recorded pid is not checked: a runner started in another pid namespace (the cloud
 * computer runs each operation in its own) has a pid Connect cannot see. The description comes back too.
 */
const running = async (place: RunnerPlace): Promise<{ readonly port: number; readonly described: string } | undefined> => {
  let state: { port?: unknown };
  try { state = JSON.parse(await readFile(join(place.baseDir, "userdata", "server-runtime.json"), "utf8")) as typeof state; } catch { return undefined; }
  const { port } = state;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  const described = await loopback(port, describePath, "GET", 5_000).then((answer) => answer.status === 200 ? answer.body : undefined, () => undefined);
  let said: { environmentId?: unknown; serverVersion?: unknown; capabilities?: unknown } | undefined;
  try { said = described === undefined ? undefined : JSON.parse(described) as typeof said; } catch { return undefined; }
  return typeof said?.environmentId === "string" && typeof said.serverVersion === "string" && typeof said.capabilities === "object" && said.capabilities !== null ? { port, described: described! } : undefined;
};

/**
 * One runner command, with no shell. Any exit but 0 is a failure, and its output is not kept. A caller
 * that asks gets how it ended and the last stderr line, short and with the home folder shown as ~, since
 * logs go into problem reports. A service command waits for the runner to stop (the service manager
 * allows it up to 90 s, which the runner gives 120 s), so it gets more time than that.
 */
const runner = (place: RunnerPlace, args: readonly string[], failed?: (why: Record<string, string>) => void, environment?: Record<string, string>): Promise<string | undefined> => new Promise((resolve) => {
  const timeout = args[0] === "service" ? 180_000 : 60_000;
  execFile(place.command, [...args, "--base-dir", place.baseDir], { timeout, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, ...environment } }, (error, stdout, stderr) => {
    const reason = error === null ? undefined : stderr.split("\n").map((line) => line.trim()).filter(Boolean).at(-1)?.split(homedir()).join("~").slice(0, 200);
    if (error !== null) failed?.({ exit: error.killed ? "timeout" : error.signal ?? String(error.code), ...(reason === undefined ? {} : { reason }) });
    resolve(error === null ? stdout : undefined);
  });
});

const ownSessions = async (place: RunnerPlace): Promise<readonly string[] | undefined> => {
  const listed = await runner(place, ["auth", "session", "list", "--json"]);
  try {
    const all = listed === undefined ? undefined : JSON.parse(listed) as unknown;
    return Array.isArray(all) ? all.flatMap((each: { subject?: unknown; sessionId?: unknown }) => each?.subject === subject && typeof each.sessionId === "string" ? [each.sessionId] : []) : undefined;
  } catch { return undefined; }
};

/** Revoke always exits 0, so only the list after it says the sessions are gone. */
const revokeOwn = async (place: RunnerPlace): Promise<boolean> => {
  const before = await ownSessions(place);
  if (before === undefined) return false;
  for (const sessionId of before) await runner(place, ["auth", "session", "revoke", sessionId]);
  return before.length === 0 || (await ownSessions(place))?.length === 0;
};

const issue = async (place: RunnerPlace): Promise<{ readonly token: string; readonly expiresAt: number } | undefined> => {
  const issued = await runner(place, ["auth", "session", "issue", "--json", "--label", "Enclavis Connect", "--subject", subject, "--ttl", "24h", ...scopes.flatMap((scope) => ["--scope", scope])]);
  try {
    const said = issued === undefined ? undefined : JSON.parse(issued) as { token?: unknown; expiresAt?: unknown };
    const expiresAt = typeof said?.expiresAt === "string" ? Date.parse(said.expiresAt) : Number.NaN;
    return typeof said?.token === "string" && said.token.length > 0 && Number.isFinite(expiresAt) ? { token: said.token, expiresAt } : undefined;
  } catch { return undefined; }
};

// The core client, not fetch: the packaged daemon runs --jitless, where fetch has no WebAssembly to parse with.
const loopback = (port: number, path: string, method: "GET" | "POST", timeoutMs: number, headers: Record<string, string> = {}): Promise<OutboundResponse> =>
  sendOutbound({ url: `http://127.0.0.1:${port}${path}`, method, headers, timeoutMs, maximumBytes: 1024 * 1024, proxy: "direct", quiet: true });

const ticketFor = async (port: number, token: string): Promise<string | 401 | undefined> => {
  const answer = await loopback(port, "/api/auth/websocket-ticket", "POST", 10_000, { authorization: `Bearer ${token}` }).catch(() => undefined);
  if (answer?.status === 401) return 401;
  let said: { ticket?: unknown } | undefined;
  try { said = answer?.status === 200 ? JSON.parse(answer.body) as typeof said : undefined; } catch { said = undefined; }
  return typeof said?.ticket === "string" && said.ticket.length > 0 ? said.ticket : undefined;
};

/** environment: what the runner's service install is given, the model door's origin and pass file path. */
export const createRunnerBridge = (options: { readonly paused: () => boolean; readonly log?: (line: Record<string, string>) => void; readonly changed?: () => void; readonly environment?: () => Record<string, string> }): RunnerBridge => {
  const log = options.log ?? ((line) => console.error(JSON.stringify(line)));
  const sockets = new Set<WebSocket>();
  let held: { readonly place: RunnerPlace; readonly token: string; readonly expiresAt: number } | undefined;
  // Each end starts a new generation, so a session or socket made while it ran is not kept.
  let generation = 0;
  // Runner commands run one at a time, so a list, revoke and issue never cross.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => { const next = queue.then(work, work); queue = next.catch(() => undefined); return next; };
  // After Connect's stop began, no device reaches the runner again.
  let closed = false;
  const off = (): boolean => closed || options.paused();
  // Set by an install while the runner is not ready; a ready state clears it, so each episode tries once.
  let installTried = false;
  let trying: Promise<RunnerState> | undefined;
  const state = async (): Promise<RunnerState> => {
    const place = await findRunner();
    if (place === undefined) return "missing";
    if (await running(place) === undefined) return "not_ready";
    installTried = false;
    return "ready";
  };

  /** The session's token, made again when it is near its end, when the runner moved, or when the runner refused stale. */
  const session = (place: RunnerPlace, stale?: string): Promise<string | undefined> => serial(async () => {
    if (held !== undefined && held.place.command === place.command && held.place.baseDir === place.baseDir && held.token !== stale && held.expiresAt - Date.now() > renewMs) return held.token;
    const mine = generation;
    held = undefined;
    const made = await revokeOwn(place) ? await issue(place) : undefined;
    if (made === undefined) { log({ event: "runner_session_failed" }); return undefined; }
    if (mine !== generation) { await revokeOwn(place); return undefined; }
    held = { place, ...made };
    log({ event: "runner_session_issued" });
    return made.token;
  });

  /** Ends every runner WebSocket at once, then revokes Connect's sessions. True once the runner lists none. */
  const end = (): Promise<boolean> => {
    generation += 1;
    const was = held;
    held = undefined;
    for (const socket of sockets) socket.terminate();
    sockets.clear();
    return serial(async () => {
      const place = was?.place ?? await findRunner();
      const revoked = place === undefined || await revokeOwn(place);
      if (!revoked) log({ event: "runner_revoke_failed" });
      return revoked;
    });
  };

  /** A fresh WebSocket ticket from Connect's session, made again once when the runner refused the session as stale. */
  const ticket = async (place: RunnerPlace, port: number): Promise<string | undefined> => {
    let token = await session(place);
    let made = token === undefined ? undefined : await ticketFor(port, token);
    if (made === 401) { token = await session(place, token); made = token === undefined ? undefined : await ticketFor(port, token); }
    return typeof made === "string" ? made : undefined;
  };

  return {
    paths: ["/ws", `${previewPrefix}ws`],
    gets: [describePath],
    open: async (asked, protocols, who) => {
      const mine = generation;
      const place = off() ? undefined : await findRunner();
      const at = place === undefined ? undefined : await running(place);
      if (place === undefined || at === undefined) return undefined;
      const pass = await ticket(place, at.port);
      if (pass === undefined || mine !== generation || off()) return undefined;
      // The ticket is Connect's own: set replaces every one the device put in its path.
      const query = new URLSearchParams(asked.search);
      query.set("wsTicket", pass);
      const socket = loopbackSocket(`ws://127.0.0.1:${at.port}${asked.pathname}?${query}`, protocols, memberHeaders(who));
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
      return socket;
    },
    get: async () => {
      const place = off() ? undefined : await findRunner();
      const at = place === undefined ? undefined : await running(place);
      return at === undefined ? { status: 502, body: notRunning } : { status: 200, body: at.described };
    },
    bytes: (method, target, asked, reply, who) => {
      const mine = generation;
      const posting = method === "POST";
      const preview = target.pathname.startsWith(previewPrefix);
      const route = preview ? (posting ? "preview_upload" : "preview_download") : posting ? "upload" : "asset";
      const answered = (status: number): void => log({ event: "runner_bytes", route, status: String(status) });
      const json = (status: number, body: string): void => { answered(status); reply.head(status, { "content-type": "application/json" }); reply.body(Buffer.from(body), () => undefined); reply.end(); };
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(asked)) if (bytesAsked.has(name.toLowerCase()) && typeof value === "string") headers[name.toLowerCase()] = value;
      const length = Object.entries(asked).find(([name]) => name.toLowerCase() === "content-length")?.[1];
      const declared = posting && typeof length === "string" && /^\d{1,12}$/.test(length) ? Number(length) : posting ? undefined : 0;
      const ignored: BytesRequest = { write: () => undefined, end: () => undefined, destroy: () => undefined };
      // Refused before the runner is reached, so not one byte of a body too large is passed on.
      if (declared === undefined) { json(411, lengthRequired); return ignored; }
      if (declared > runnerBytesCap) { json(413, tooLarge); return ignored; }
      if (posting) headers["content-length"] = String(declared);
      Object.assign(headers, memberHeaders(who));
      let done = false;
      let headed = false;
      let out: ClientRequest | undefined;
      // Body chunks that come while the runner is looked up; at most the declared size, so never past the cap.
      const early: Buffer[] = [];
      let received = 0;
      let ended = false;
      const stop = (): void => { done = true; out?.destroy(); };
      const refuse = (status: number, body: string): void => { if (done) return; stop(); if (headed) reply.reset(body); else json(status, body); };
      void (async () => {
        const place = off() ? undefined : await findRunner();
        const at = place === undefined ? undefined : await running(place);
        if (done) return;
        if (at === undefined || off()) { refuse(502, notRunning); return; }
        let search = target.search;
        if (preview) {
          const pass = await ticket(place!, at.port);
          if (done) return;
          if (pass === undefined || mine !== generation || off()) { refuse(502, notRunning); return; }
          // As for a WebSocket, the ticket is Connect's own and replaces any the device sent.
          const query = new URLSearchParams(target.search);
          query.set("wsTicket", pass);
          search = `?${query}`;
        }
        const forwarded = out = httpRequest({ host: "127.0.0.1", port: at.port, method, path: `${target.pathname}${search}`, headers }, (response) => {
          const size = Number(response.headers["content-length"] ?? 0);
          if (done) { response.destroy(); return; }
          if (size > runnerBytesCap) { refuse(502, tooLarge); return; }
          headed = true;
          const said: Record<string, string> = {};
          for (const name of bytesAnswered) { const value = response.headers[name]; if (typeof value === "string") said[name] = value; }
          answered(response.statusCode ?? 502);
          reply.head(response.statusCode ?? 502, said);
          let sent = 0;
          response.on("data", (chunk: Buffer) => {
            sent += chunk.length;
            if (sent > runnerBytesCap) { refuse(502, tooLarge); return; }
            response.pause();
            reply.body(chunk, () => response.resume());
          });
          response.on("end", () => { if (!done) { done = true; reply.end(); } });
          response.on("error", () => refuse(502, runnerFailed));
        });
        forwarded.on("error", () => refuse(502, runnerFailed));
        for (const chunk of early.splice(0)) forwarded.write(chunk);
        if (ended) forwarded.end();
      })();
      return {
        write: (chunk) => {
          if (done) return;
          received += chunk.length;
          if (received > declared) { refuse(400, lengthWrong); return; }
          if (out === undefined) early.push(chunk); else out.write(chunk);
        },
        end: () => {
          if (done || ended) return;
          ended = true;
          if (received !== declared) { refuse(400, lengthWrong); return; }
          out?.end();
        },
        destroy: stop,
      };
    },
    end: () => void end(),
    activity: () => ({ open: sockets.size }),
    state,
    shown: async () => trying !== undefined ? "installing" : await state(),
    installOnce: async (again = false) => {
      const now = await state();
      // Only a Connect that finds the runner where it is installed puts one there, or moves its own to a new pin.
      const own = connectEnvironment.runner() === undefined;
      const puts = own && (now === "missing" || await runnerBehind());
      const note = puts ? await runnerNote(log) : undefined;
      if (note !== undefined) return { state: now, note };
      if (now !== "not_ready" && !puts && !(again && own && now === "ready")) return { state: now };
      // A press while the one try still runs waits for it, so a slow download is not cut short.
      if (installTried || trying !== undefined) return { state: await trying ?? now };
      installTried = true;
      trying = (async () => {
        const put = puts ? await installRunner(log) : undefined;
        const place = await findRunner();
        // An older runner's service install cannot stop a newer one's service on macOS 15, so the newer command stops it first.
        if (place !== undefined && put?.newer !== undefined) {
          const stopped = await runner({ ...place, command: put.newer.command }, ["service", "uninstall"]) !== undefined;
          log({ event: "runner_setup", outcome: stopped ? "stopped_newer" : "stop_newer_failed", version: put.newer.version });
        }
        if (place !== undefined && put !== undefined) await setAsideOther(place.baseDir, put, () => runner(place, ["service", "uninstall"]), log).catch(() => log({ event: "runner_setup", outcome: "set_aside_failed" }));
        // The pin is the authority over a runner Connect put, so a pin moved back replaces the newer service.
        let why: Record<string, string> = {};
        const started = place !== undefined && await runner(place, ["service", "install", ...(put !== undefined ? ["--allow-downgrade"] : [])], (said) => { why = said; }, options.environment?.()) !== undefined;
        if (place !== undefined) log({ event: "runner_install", outcome: started ? "ok" : "failed", ...why });
        // The service starts the runner just after its install returns, so the setup ends when the runner answers.
        for (let wait = 0; started && wait < 60 && await state() !== "ready"; wait += 1) await sleep(250);
        return state();
      })();
      // A linked web waits on product changes: the shown state wakes it when the setup starts and ends.
      options.changed?.();
      try { return { state: await trying }; } finally { trying = undefined; options.changed?.(); }
    },
    close: async () => {
      closed = true;
      let timer: NodeJS.Timeout | undefined;
      // The runner command revokes with the runner stopped too, so only a command that hangs meets this bound.
      const late = new Promise<boolean>((resolve) => { timer = setTimeout(resolve, closeMs, false); });
      if (!await Promise.race([end(), late])) log({ event: "runner_revoke_late" });
      clearTimeout(timer);
    },
  };
};
