/* The Herdr server: whether it runs, and starting it or the visible client. */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, isAbsolute } from "node:path";
import { realpath } from "node:fs/promises";
import { connectClientConfig } from "./herdr-client-config.js";
import { sizeWindow, type WindowSize } from "./herdr-window-bound.js";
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
export type ProcessRow = { readonly parent: number; readonly tty: string; readonly command: string };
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
export const processTable = async (): Promise<ReadonlyMap<number, ProcessRow>> => {
  let stdout: string;
  try { stdout = (await execFileAsync("/bin/ps", ["-axo", "pid=,ppid=,tty=,comm="], { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" })).stdout; }
  catch (error) { throw new LookupError("ps", failureCode(error)); }
  const table = new Map<number, ProcessRow>();
  for (const line of stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (row !== null) table.set(Number(row[1]), { parent: Number(row[2]), tty: row[3], command: row[4].trim() });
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

export type PaneClient = { readonly status: "open"; readonly terminalPid?: number; readonly tty?: string } | { readonly status: "none" } | { readonly status: "failed"; readonly step: LookupStep; readonly code: string };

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
    const tty = table.get(client[0])?.tty;
    const named = tty !== undefined && /^ttys\d+$/.test(tty) ? { tty } : {};
    let app = client[0];
    for (let depth = 0; depth < 64; depth += 1) {
      const parent = table.get(app)?.parent;
      if (parent === undefined) break;
      if (parent === 1) return app !== client[0] && table.get(app)?.command === TERMINAL_EXECUTABLE ? { status: "open", terminalPid: app, ...named } : { status: "open", ...named };
      app = parent;
    }
    return { status: "open", ...named };
  } catch (error) {
    return error instanceof LookupError ? { status: "failed", step: error.step, code: error.code } : { status: "failed", step: "parse", code: "error" };
  }
};

/**
 * "shown": the pane window is open, in the app named when known. "launched":
 * a Terminal this open started still runs but its window had not connected
 * within the wait.
 * "opening": another open is starting the window and it had not connected
 * within the wait, so this open started none. "failed": Terminal did not open.
 */
export type PaneWindow = { readonly status: "shown"; readonly terminalPid?: number } | { readonly status: "launched" | "opening" | "failed" };

const lookupFailed = (client: PaneClient): void => {
  if (client.status === "failed") console.error(JSON.stringify({ event: "pane_window_lookup_failed", step: client.step, code: client.code }));
};

const windowSize = async (tty: string): Promise<WindowSize | undefined> => {
  try {
    const { stdout } = await execFileAsync("/bin/stty", ["-f", `/dev/${tty}`, "size"], { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 1024, encoding: "utf8" });
    const size = /^(\d+) (\d+)\s*$/.exec(stdout);
    return size === null ? undefined : { rows: Number(size[1]), columns: Number(size[2]) };
  } catch { return undefined; }
};

/**
 * Grows the pane window already open, before Connect adds panes to it, so the
 * new grid fits; a window larger than the grid keeps its size. Only a window
 * Apple Terminal hosts is sized. Returns once Terminal took the new size, or
 * after a short wait when it did not, so the panes are added at the size they
 * keep. True when Connect asked for a new size.
 */
export const growOpenWindow = async (binaryPath: string, size: WindowSize): Promise<boolean> => {
  const client = await openHerdrClient(binaryPath);
  if (client.status !== "open" || client.tty === undefined || client.terminalPid === undefined) return false;
  const current = await windowSize(client.tty);
  if (current === undefined || (current.rows >= size.rows && current.columns >= size.columns)) return false;
  await sizeWindow(client.tty, client.terminalPid, { rows: Math.max(current.rows, size.rows), columns: Math.max(current.columns, size.columns) });
  for (const deadline = Date.now() + 2_000; Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, CLIENT_POLL_MS));
    const now = await windowSize(client.tty);
    if (now === undefined || now.rows !== current.rows || now.columns !== current.columns) break;
  }
  /* Herdr lays its panes out again after the client reports the new size. */
  await new Promise((resolve) => setTimeout(resolve, 500));
  return true;
};

/* A launch, and the Terminals it started whose window has not connected yet. */
type Launch = { readonly window: PaneWindow; readonly pending?: readonly number[] };

const terminalPids = (table: ReadonlyMap<number, ProcessRow>): ReadonlySet<number> => new Set([...table].flatMap(([pid, row]) => row.parent === 1 && row.command === TERMINAL_EXECUTABLE ? [pid] : []));

const launch = async (binaryPath: string, additional: Readonly<Record<string, string>>, size: WindowSize | undefined): Promise<Launch> => {
  /* The pane window is a Terminal.app window, so only a Mac shows one. The panes still run. */
  if (process.platform !== "darwin") return { window: { status: "failed" } };
  const found = await openHerdrClient(binaryPath);
  if (found.status === "open") return { window: { status: "shown", ...(found.terminalPid === undefined ? {} : { terminalPid: found.terminalPid }) } };
  /* A failed lookup still opens a window, so the owner sees the panes; the log says which step failed. */
  lookupFailed(found);
  const before = await processTable().then(terminalPids, () => undefined);
  try {
    const environment = commandEnvironment(additional);
    const config = await connectClientConfig(environment);
    if (config !== undefined) environment.HERDR_CONFIG_PATH = config;
    const args = ["-n", "-b", "com.apple.Terminal", ...Object.entries(environment).flatMap(([key, value]) => value === undefined ? [] : ["--env", `${key}=${value}`]), binaryPath, "--args", "-ApplePersistenceIgnoreState", "YES"];
    await execFileAsync("/usr/bin/open", args, { cwd: homedir(), env: environment, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
  } catch {
    return { window: { status: "failed" } };
  }
  let last: PaneClient = found;
  for (const deadline = Date.now() + CLIENT_WAIT_MS; Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, CLIENT_POLL_MS));
    last = await openHerdrClient(binaryPath);
    if (last.status === "open" && size !== undefined && last.tty !== undefined && last.terminalPid !== undefined) await sizeWindow(last.tty, last.terminalPid, size);
    if (last.status === "open") return { window: { status: "shown", ...(last.terminalPid === undefined ? {} : { terminalPid: last.terminalPid }) } };
  }
  lookupFailed(last);
  /* An open that exits cleanly proves nothing: a window counts only when its
     client connected or a Terminal this open started still runs. Without a
     Terminal list from before the launch, the new one cannot be told apart
     from the owner's, so the open counts as failed. */
  const started = before === undefined ? [] : await processTable().then((table) => [...terminalPids(table)].filter((pid) => !before.has(pid)), () => []);
  if (started.length === 0) {
    console.error(JSON.stringify({ event: "pane_window_unproved" }));
    return { window: { status: "failed" } };
  }
  if (size !== undefined) void sizeWhenConnected(binaryPath, started, size);
  return { window: { status: "launched" }, pending: started };
};

/* A window that connects after the wait is still sized, once, when it connects.
   The watch ends when the client connects, when no Terminal this open started
   runs a session any more, or after five minutes. Only a client hosted by one
   of those Terminals is sized. */
const LATE_SIZE_LIMIT_MS = 5 * 60_000;
const LATE_POLL_MS = 1_000;
const sizeWhenConnected = async (binaryPath: string, terminals: readonly number[], size: WindowSize): Promise<void> => {
  for (const deadline = Date.now() + LATE_SIZE_LIMIT_MS; Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, LATE_POLL_MS));
    const client = await openHerdrClient(binaryPath);
    if (client.status === "open") {
      if (client.tty !== undefined && client.terminalPid !== undefined && terminals.includes(client.terminalPid)) await sizeWindow(client.tty, client.terminalPid, size);
      return;
    }
    const running = await processTable().then((table) => [...table.values()].some((row) => terminals.includes(row.parent)), () => true);
    if (!running) return;
  }
};

/* The window is still opening while its client has not connected and a
   Terminal this open started still runs a session (a closed window leaves the
   Terminal with no child). A process list that cannot be read proves
   nothing, so the earlier open no longer counts and this open tries again. */
const stillOpening = async (binaryPath: string, terminals: readonly number[]): Promise<boolean> => {
  const client = await openHerdrClient(binaryPath);
  if (client.status === "open") return false;
  try {
    const table = await processTable();
    return [...table.values()].some((row) => terminals.includes(row.parent));
  } catch { return false; }
};

/* The last launch for each Herdr server, keyed by its API socket. It stays
   while its window is still opening, so no open starts a second Terminal. */
const launches = new Map<string, Promise<Launch>>();

/**
 * Shows the pane window. A client already open for this server shows the tab
 * the server just focused, so no second Terminal starts; the app hosting it is
 * returned so the window can bring it forward. Otherwise a fresh Terminal
 * instance carries the Herdr environment and skips window restore, and the
 * open waits until its window connects. Opens for one server run one after
 * another; while a Terminal an earlier open started has not connected and
 * still runs, a later open reports "opening" and starts none.
 * Only a Terminal this open started is sized here; a window already open grows
 * only through growOpenWindow, when panes are added to it.
 */
export const showVisibleHerdr = (binaryPath: string, additional: Readonly<Record<string, string>>, size?: WindowSize): Promise<PaneWindow> => {
  const server = herdrSocketPath();
  const previous = launches.get(server);
  const current = (async (): Promise<Launch> => {
    const earlier = await previous;
    if (earlier?.pending !== undefined && await stillOpening(binaryPath, earlier.pending)) return { window: { status: "opening" }, pending: earlier.pending };
    return await launch(binaryPath, additional, size);
  })().catch((): Launch => ({ window: { status: "failed" } }));
  launches.set(server, current);
  void current.then((settled) => { if (settled.pending === undefined && launches.get(server) === current) launches.delete(server); });
  return current.then((settled) => settled.window);
};

/**
 * Opens a new Terminal window running one executable file, the way the pane
 * window opens. It counts as opened only when a new Terminal shows in the
 * process table within two seconds, and names it when exactly one does.
 * Once open takes the launch it never answers not opened: the launch may still
 * be starting, so it answers unconfirmed and a retry must look for it first.
 */
export const openTerminalRunning = async (executable: string): Promise<{ readonly opened: true; readonly terminalPid?: number } | { readonly opened: false } | { readonly opened: "unconfirmed" }> => {
  if (process.platform !== "darwin") return { opened: false };
  const before = await processTable().then(terminalPids, () => undefined);
  if (before === undefined) return { opened: false };
  try { await execFileAsync("/usr/bin/open", ["-n", "-b", "com.apple.Terminal", executable, "--args", "-ApplePersistenceIgnoreState", "YES"], { cwd: homedir(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" }); }
  catch (error) { return (error as { killed?: boolean }).killed === true ? { opened: "unconfirmed" } : { opened: false }; }
  for (const deadline = Date.now() + 2_000; Date.now() < deadline;) {
    const started = await processTable().then((table) => [...terminalPids(table)].filter((pid) => !before.has(pid)), () => []);
    if (started.length === 1) return { opened: true, terminalPid: started[0] };
    if (started.length > 1) return { opened: true };
    await new Promise((resolve) => setTimeout(resolve, CLIENT_POLL_MS));
  }
  return { opened: "unconfirmed" };
};
