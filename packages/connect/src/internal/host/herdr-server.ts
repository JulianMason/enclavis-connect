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
type ProcessRow = { readonly parent: number; readonly command: string };
type UnixSocket = { readonly device: string; readonly name: string };

const processTable = async (): Promise<ReadonlyMap<number, ProcessRow>> => {
  const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,ppid=,comm="], { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" });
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
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout !== "string") throw error;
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

/**
 * The pane window already open for this server, if there is one. Herdr lists
 * no clients, so the client is the Herdr process connected to the server's
 * client socket (any socket of the server other than its API socket, which
 * command calls use). The app that hosts it is its ancestor that launchd
 * started, for the pane window that is the Terminal instance.
 */
export const openHerdrClient = async (binaryPath: string): Promise<{ readonly terminalPid?: number } | undefined> => {
  try {
    const table = await processTable();
    const name = basename(binaryPath);
    const herdrs = [...table].filter(([, row]) => basename(row.command) === name).map(([pid]) => pid);
    if (herdrs.length < 2) return undefined;
    const sockets = await unixSockets(herdrs);
    const api = herdrSocketPath();
    const server = [...sockets].find(([, held]) => held.some((socket) => socket.name === api));
    if (server === undefined) return undefined;
    const clientEnds = new Set(server[1].filter((socket) => !socket.name.startsWith("->") && socket.name !== api).map((socket) => socket.device));
    const client = [...sockets].find(([pid, held]) => pid !== server[0] && held.some((socket) => socket.name.startsWith("->") && clientEnds.has(socket.name.slice(2))));
    if (client === undefined) return undefined;
    let app = client[0];
    for (let depth = 0; depth < 64; depth += 1) {
      const parent = table.get(app)?.parent;
      if (parent === undefined) return {};
      if (parent === 1) return app === client[0] ? {} : { terminalPid: app };
      app = parent;
    }
    return {};
  } catch {
    return undefined;
  }
};

/**
 * Shows the pane window. A client already open for this server shows the tab
 * the server just focused, so no second Terminal starts; the app hosting it is
 * returned so the window can bring it forward. Otherwise a fresh Terminal
 * instance carries the Herdr environment. It skips window restore, so it does
 * not reopen every window an earlier instance had. Undefined when Terminal
 * could not open.
 */
export const showVisibleHerdr = async (binaryPath: string, additional: Readonly<Record<string, string>>): Promise<{ readonly terminalPid?: number } | undefined> => {
  const open = await openHerdrClient(binaryPath);
  if (open !== undefined) return open;
  try {
    const environment = commandEnvironment(additional);
    const args = ["-n", "-b", "com.apple.Terminal", ...Object.entries(environment).flatMap(([key, value]) => value === undefined ? [] : ["--env", `${key}=${value}`]), binaryPath, "--args", "-ApplePersistenceIgnoreState", "YES"];
    await execFileAsync("/usr/bin/open", args, { cwd: homedir(), env: environment, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
    return {};
  } catch {
    return undefined;
  }
};
