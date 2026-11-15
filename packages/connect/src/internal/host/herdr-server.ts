/* The Herdr server: whether it runs, and starting it or the visible client. */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, isAbsolute } from "node:path";
import { realpath } from "node:fs/promises";
import { COMMAND_TIMEOUT_MS, commandEnvironment, configuredIsolatedHerdrPath, execFileAsync, herdrSocketPath, isRecord, launchEnvironment, runHerdrApi, text } from "./herdr-command.js";

const MINIMUM_ENDPOINT_GENERATION = 1;
export const SERVER_START_TIMEOUT_MS = 5_000;

const startIsolatedServer = (binaryPath: string, environment: Readonly<Record<string, string>>): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn(binaryPath, ["server"], {
    cwd: homedir(),
    env: commandEnvironment(environment),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  child.once("spawn", resolve);
  child.once("error", reject);
});

export type ServerState = "running" | "absent" | "stale" | "incompatible" | "unknown";
export const serverState = async (binaryPath: string, expectedVersion: string, timeout: number = COMMAND_TIMEOUT_MS, environment: Readonly<Record<string, string>> = {}): Promise<ServerState> => {
  try {
    const status = await execFileAsync(binaryPath, ["status", "server", "--json"], { cwd: homedir(), env: commandEnvironment(environment), timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    const parsed = JSON.parse(status.stdout) as unknown;
    if (isRecord(parsed) && parsed.running === true) {
      const capabilities = isRecord(parsed.capabilities) ? parsed.capabilities : undefined;
      const generation = capabilities?.endpoint_protocol_generation;
      if (!text(parsed.version) || typeof parsed.server_binary_stale !== "boolean") return "unknown";
      if (parsed.server_binary_stale || parsed.version !== expectedVersion) return "stale";
      const capable = Number.isSafeInteger(generation) && Number(generation) >= MINIMUM_ENDPOINT_GENERATION && capabilities?.health_check === true && capabilities?.live_handoff === true && capabilities?.surface_interest === true;
      return parsed.compatible === true && parsed.endpoint_compatible === true && capable ? "running" : "incompatible";
    }
    if (isRecord(parsed) && parsed.running === false) return "absent";
    return "unknown";
  } catch {
    return "unknown";
  }
};

export type ServerReadiness = "already_running" | "started" | "incompatible" | "unknown";
export const ensureServer = async (binaryPath: string, expectedVersion: string, environment: Readonly<Record<string, string>>): Promise<ServerReadiness> => {
  const state = await serverState(binaryPath, expectedVersion, COMMAND_TIMEOUT_MS, environment);
  if (state === "running") return "already_running";
  if (state === "incompatible") return "incompatible";
  if (state === "unknown") return "unknown";
  if (state === "stale") {
    const configured = configuredIsolatedHerdrPath();
    const socket = process.env.HERDR_SOCKET_PATH;
    if (launchEnvironment() !== "isolated" || configured === undefined || socket === undefined || !isAbsolute(socket)) return "incompatible";
    try {
      if (await realpath(configured) !== binaryPath) return "incompatible";
    } catch { return "unknown"; }
    try { await runHerdrApi("server.stop", {}); } catch { /* A successful stop may close the socket before replying. */ }
    const stopDeadline = Date.now() + SERVER_START_TIMEOUT_MS;
    while (Date.now() < stopDeadline && await serverState(binaryPath, expectedVersion, 500, environment) !== "absent") await new Promise((resolve) => setTimeout(resolve, 100));
    if (await serverState(binaryPath, expectedVersion, 500, environment) !== "absent") return "unknown";
  }
  try { await startIsolatedServer(binaryPath, environment); } catch { return "unknown"; }
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await serverState(binaryPath, expectedVersion, 500, environment) === "running") return "started";
  }
  return "unknown";
};

const LOOKUP_TIMEOUT_MS = 5_000;
/* How long an open waits for the pane window it started to connect. */
const CLIENT_WAIT_MS = 10_000;
const CLIENT_POLL_MS = 250;
/* The only app whose window Connect brings forward; the host checks the bundle again. */
const TERMINAL_EXECUTABLE = "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal";
type ProcessRow = { readonly parent: number; readonly command: string };
type UnixSocket = { readonly device: string; readonly name: string };
type LookupStep = "ps" | "lsof" | "parse";

/** A lookup step that failed, named by the step and its exit code; never a path. */
class LookupError extends Error {
  constructor(readonly step: LookupStep, readonly code: string) { super(step); }
}
const failureCode = (error: unknown): string => {
  const failure = error as { code?: unknown; killed?: unknown };
  return failure.killed === true ? "timeout" : typeof failure.code === "number" || typeof failure.code === "string" ? String(failure.code) : "error";
};

/* Both lookups run a fixed program with a fixed argument vector and no shell;
   the only variable argument is a list of process ids. Output is bounded. */
const processTable = async (): Promise<ReadonlyMap<number, ProcessRow>> => {
  let stdout: string;
  try { stdout = (await execFileAsync("/bin/ps", ["-axo", "pid=,ppid=,comm="], { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" })).stdout; }
  catch (error) { throw new LookupError("ps", failureCode(error)); }
  const table = new Map<number, ProcessRow>();
  for (const line of stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (row !== null) table.set(Number(row[1]), { parent: Number(row[2]), command: row[3].trim() });
  }
  return table;
};

/** The Unix sockets each process holds: its own end and, when connected, the peer it points at. */
const unixSockets = async (pids: readonly number[]): Promise<ReadonlyMap<number, readonly UnixSocket[]>> => {
  let listing: string;
  try {
    listing = (await execFileAsync("/usr/sbin/lsof", ["-n", "-a", "-U", "-p", pids.join(","), "-F", "pdn"], { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" })).stdout;
  } catch (error) {
    /* lsof exits 1 when one of the processes holds no socket; what it found is still on stdout. */
    const stdout = (error as { stdout?: unknown; killed?: unknown }).stdout;
    if (typeof stdout !== "string" || (error as { killed?: unknown }).killed === true) throw new LookupError("lsof", failureCode(error));
    listing = stdout;
  }
  const sockets = new Map<number, UnixSocket[]>();
  let owner: UnixSocket[] | undefined;
  let device: string | undefined;
  for (const line of listing.split("\n")) {
    const value = line.slice(1);
    if (line.startsWith("p")) { owner = []; sockets.set(Number(value), owner); device = undefined; }
    else if (line.startsWith("f")) device = undefined;
    else if (line.startsWith("d")) device = value;
    else if (line.startsWith("n") && owner !== undefined && device !== undefined) owner.push({ device, name: value });
  }
  return sockets;
};

export type PaneClient = { readonly status: "open"; readonly terminalPid?: number } | { readonly status: "none" } | { readonly status: "failed"; readonly step: LookupStep; readonly code: string };

/**
 * The pane window already open for this server, if there is one. Herdr lists
 * no clients, so the client is the Herdr process connected to the server's
 * client socket (any socket of the server other than its API socket, which
 * command calls use). The app that hosts it is its ancestor that launchd
 * started; it is named only when that app is Apple Terminal. The lookup
 * fails when `ps` or `lsof` fails or times out.
 */
export const openHerdrClient = async (binaryPath: string): Promise<PaneClient> => {
  try {
    const table = await processTable();
    const name = basename(binaryPath);
    const herdrs = [...table].filter(([, row]) => basename(row.command) === name).map(([pid]) => pid);
    if (herdrs.length < 2) return { status: "none" };
    const sockets = await unixSockets(herdrs);
    const api = herdrSocketPath();
    const server = [...sockets].find(([, held]) => held.some((socket) => socket.name === api));
    if (server === undefined) return { status: "none" };
    const clientEnds = new Set(server[1].filter((socket) => !socket.name.startsWith("->") && socket.name !== api).map((socket) => socket.device));
    const client = [...sockets].find(([pid, held]) => pid !== server[0] && held.some((socket) => socket.name.startsWith("->") && clientEnds.has(socket.name.slice(2))));
    if (client === undefined) return { status: "none" };
    let app = client[0];
    for (let depth = 0; depth < 64; depth += 1) {
      const parent = table.get(app)?.parent;
      if (parent === undefined) break;
      if (parent === 1) return app !== client[0] && table.get(app)?.command === TERMINAL_EXECUTABLE ? { status: "open", terminalPid: app } : { status: "open" };
      app = parent;
    }
    return { status: "open" };
  } catch (error) {
    return error instanceof LookupError ? { status: "failed", step: error.step, code: error.code } : { status: "failed", step: "parse", code: "error" };
  }
};

/**
 * "shown": the pane window is open, in the app named when known. "launched":
 * a Terminal was started but its window had not connected within the wait.
 * "opening": another open is starting the window and it had not connected
 * within the wait, so this open started none. "failed": Terminal did not open.
 */
export type PaneWindow = { readonly status: "shown"; readonly terminalPid?: number } | { readonly status: "launched" | "opening" | "failed" };

const lookupFailed = (client: PaneClient): void => {
  if (client.status === "failed") console.error(JSON.stringify({ event: "pane_window_lookup_failed", step: client.step, code: client.code }));
};

const launch = async (binaryPath: string, additional: Readonly<Record<string, string>>): Promise<PaneWindow> => {
  const found = await openHerdrClient(binaryPath);
  if (found.status === "open") return { status: "shown", ...(found.terminalPid === undefined ? {} : { terminalPid: found.terminalPid }) };
  /* A failed lookup still opens a window, so the owner sees the panes; the log says which step failed. */
  lookupFailed(found);
  try {
    const environment = commandEnvironment(additional);
    const args = ["-n", "-b", "com.apple.Terminal", ...Object.entries(environment).flatMap(([key, value]) => value === undefined ? [] : ["--env", `${key}=${value}`]), binaryPath, "--args", "-ApplePersistenceIgnoreState", "YES"];
    await execFileAsync("/usr/bin/open", args, { cwd: homedir(), env: environment, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
  } catch {
    return { status: "failed" };
  }
  let last: PaneClient = found;
  for (const deadline = Date.now() + CLIENT_WAIT_MS; Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, CLIENT_POLL_MS));
    last = await openHerdrClient(binaryPath);
    if (last.status === "open") return { status: "shown", ...(last.terminalPid === undefined ? {} : { terminalPid: last.terminalPid }) };
  }
  lookupFailed(last);
  return { status: "launched" };
};

/* One window launch at a time for each Herdr server, keyed by its API socket. */
const launches = new Map<string, Promise<PaneWindow>>();

/**
 * Shows the pane window. A client already open for this server shows the tab
 * the server just focused, so no second Terminal starts; the app hosting it is
 * returned so the window can bring it forward. Otherwise a fresh Terminal
 * instance carries the Herdr environment and skips window restore, and the
 * open waits until its window connects. An open that arrives while another is
 * starting the window waits for that one and never starts a second Terminal.
 */
export const showVisibleHerdr = (binaryPath: string, additional: Readonly<Record<string, string>>): Promise<PaneWindow> => {
  const server = herdrSocketPath();
  const first = launches.get(server);
  if (first !== undefined) return first.then((window): PaneWindow => window.status === "launched" ? { status: "opening" } : window);
  const started = launch(binaryPath, additional);
  launches.set(server, started);
  void started.finally(() => { if (launches.get(server) === started) launches.delete(server); });
  return started;
};
