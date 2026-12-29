import { closeSync, linkSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, parse, relative, sep } from "node:path";
import { checkDatabaseFiles, dataDirectory, databasePath } from "../persistence/owner-database.js";
import { assertLocalFilesystem } from "../persistence/local-filesystem.js";
import { defaultSocketPath, serviceLogDirectory } from "./connect-environment.js";
import { controlPipeOf, restrictToCurrentUser } from "./windows-host.js";

export const ownershipMarkerName = ".connect-owner";
export const ownershipMarker = "Enclavis Connect owned data directory v1\n";

const ownershipClaimPattern = /^\.connect-owner\.tmp-\d+$/;
const runtimeRoot = (data = dataDirectory()): string => join(data, "runtime");
const lifecycleLockPath = (data = dataDirectory()): string => join(data, "connectd-lifecycle.sqlite");
const markerPath = (data = dataDirectory()): string => join(data, ownershipMarkerName);
const socketPath = (data = dataDirectory()): string => defaultSocketPath(data);

/** A configured socket name is not permission to remove an ordinary file. */
export const checkControlSocket = (path = socketPath()): boolean => {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return false;
  const valid = process.platform === "win32"
    ? file.isFile() && file.size <= 128 && file.nlink === 1 && controlPipeOf(path) !== path
    : file.isSocket() && file.uid === process.getuid?.();
  if (!valid) throw new Error("The Connect socket path is occupied by another file. Check the path before starting.");
  return true;
};

export const removeStaleControlSocket = (path = socketPath()): void => {
  if (checkControlSocket(path)) unlinkSync(path);
};

const exactOwnedNames = new Set([
  ownershipMarkerName,
  "connect.sqlite",
  "connect.sqlite-wal",
  "connect.sqlite-shm",
  "connect.sqlite-journal",
  "connectd-owner.sqlite",
  "connectd-owner.sqlite-wal",
  "connectd-owner.sqlite-shm",
  "connectd-owner.sqlite-journal",
  "connectd-lifecycle.sqlite",
  "connectd-lifecycle.sqlite-wal",
  "connectd-lifecycle.sqlite-shm",
  "connectd-lifecycle.sqlite-journal",
  "connectd.log",
  "connectd.error.log",
  "c0-lifecycle-handoff.json",
  "network.json",
  // The desktop app writes these, often before connectd first claims the folder.
  "companion",
  "companion.log",
  "notify.log",
  "press-gate.log",
  "touch-id-on",
  // Only a presence-stub desktop build writes these.
  "companion-stub-press",
  "notify-stub.log",
  "notify-stub-press",
  "presence-stub.log",
]);

const relativePath = (base: string, candidate: string): string | undefined => {
  const value = relative(normalize(base), normalize(candidate));
  return value === "" || value === ".." || value.startsWith(`..${sep}`) || isAbsolute(value) ? undefined : value;
};

/**
 * The policy is expressed as owned roots and exact top-level outputs. This is
 * deliberately shared by the marker scan and the remove sweep: a writer
 * cannot create a path that the other consumer interprets differently.
 */
export const isConnectOwnedDataPath = (candidate: string, data = dataDirectory()): boolean => {
  const value = relativePath(data, candidate);
  if (!value) return false;
  if (exactOwnedNames.has(value) || ownershipClaimPattern.test(value)) return true;
  if (value === "runtime" || value.startsWith(`runtime${sep}`)) return true;
  // Agent outputs and acquired-agent state are Connect-owned, so uninstall
  // must remove them bottom-up rather than leave an empty tree that makes the
  // next clean install look foreign.
  if (value === "artifacts" || value.startsWith(`artifacts${sep}`)) return true;
  if (value === "agents" || value.startsWith(`agents${sep}`)) return true;
  if (value === "room-wake" || value.startsWith(`room-wake${sep}`)) return true;
  if (value === "updates" || value.startsWith(`updates${sep}`)) return true;
  // Each built tool's own data.
  if (value === "tool-data" || value.startsWith(`tool-data${sep}`)) return true;
  // The runner's models only pass and the door's origin.
  if (value === "model-door" || value.startsWith(`model-door${sep}`)) return true;
  // What a reset moved aside.
  if (value === "backups" || value.startsWith(`backups${sep}`)) return true;
  const socket = relativePath(data, socketPath(data));
  return socket !== undefined && value === socket;
};

export const isConnectOwnedDataEntry = (entry: string, data = dataDirectory()): boolean => isConnectOwnedDataPath(join(data, entry), data);

export type DataDirectoryOwnership = "owned" | "claimable" | "foreign" | "invalid";

const assertNarrowDataDirectory = (data = dataDirectory()): string => {
  const normal = normalize(data);
  if (normal === parse(normal).root) throw new Error(`refusing broad Connect data directory ${normal}`);
  const path = normal.endsWith(sep) ? normal.slice(0, -1) : normal;
  if (!isAbsolute(path)) throw new Error("Connect data directory must be absolute");
  const broad = new Set([
    normalize("/"),
    normalize(homedir()),
    normalize(join(homedir(), "Library")),
    normalize(join(homedir(), "Library", "Application Support")),
    normalize(join(homedir(), ".local", "share")),
    normalize("/tmp"),
    ...(process.platform === "win32" ? [normalize(join(homedir(), "AppData")), normalize(join(homedir(), "AppData", "Local")), normalize(join(homedir(), "AppData", "Roaming"))] : []),
  ]);
  if (broad.has(path) || process.platform === "win32" && [...broad].some(entry => entry.toLowerCase() === path.toLowerCase())) throw new Error(`refusing broad Connect data directory ${path}`);
  return path;
};

/** Must run before mkdir or SQLite open, so a rejected remote mount is never mutated. */
export const assertLocalDataDirectoryFilesystem = (data = dataDirectory()): void => assertLocalFilesystem(assertNarrowDataDirectory(data));

export const inspectConnectDataDirectory = (): DataDirectoryOwnership => {
  const path = assertNarrowDataDirectory();
  const folder = lstatSync(path, { throwIfNoEntry: false });
  if (!folder) return "claimable";
  if (!folder.isDirectory() || process.platform !== "win32" && folder.uid !== process.getuid?.()) return "foreign";
  const runtime = runtimeRoot(path);
  const runtimeEntry = lstatSync(runtime, { throwIfNoEntry: false });
  if (runtimeEntry && !runtimeEntry.isDirectory()) return "foreign";
  const marker = markerPath(path);
  const claim = lstatSync(marker, { throwIfNoEntry: false });
  if (claim) {
    if (!claim.isFile() || claim.size !== Buffer.byteLength(ownershipMarker) || process.platform !== "win32" && claim.uid !== process.getuid?.()) return "invalid";
    return (() => {
      try { return readMarker(marker) === ownershipMarker ? "owned" : "invalid"; }
      catch { return "invalid"; }
    })();
  }
  const foreignEntries = readdirSync(path).filter((entry) => entry !== ".DS_Store" && !isConnectOwnedDataEntry(entry, path));
  return foreignEntries.length === 0 ? "claimable" : "foreign";
};

const readMarker = (path: string): string => readFileSync(path, "utf8");

export const ensureOwnedDataDirectory = (): void => {
  const path = assertNarrowDataDirectory();
  assertLocalDataDirectoryFilesystem(path);
  if (existsSync(path) && !lstatSync(path).isDirectory()) throw new Error(`Connect data path is not a directory: ${path}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const state = inspectConnectDataDirectory();
  if (state === "invalid") throw new Error(`Connect data directory marker is invalid: ${markerPath(path)}`);
  if (state === "foreign") throw new Error(`refusing unowned non-empty Connect data directory: ${path}`);
  checkPendingReset();
  checkControlSocket();
  checkServiceLogs(path);
  checkDatabaseFiles(databasePath());
  checkDatabaseFiles(lifecycleLockPath(path));
  checkDatabaseFiles(join(path, "connectd-owner.sqlite"));
  // Windows ignores mkdir's mode. Do not rewrite a rejected folder's access list.
  if (process.platform === "win32") restrictToCurrentUser(path);
  if (state === "owned") return;
  const temporary = join(path, `${ownershipMarkerName}.tmp-${process.pid}`);
  writeFileSync(temporary, ownershipMarker, { mode: 0o600, flag: "wx" });
  try {
    try { linkSync(temporary, markerPath(path)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally {
    try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  assertOwnedDataDirectory();
};

export const assertOwnedDataDirectory = (): void => {
  const path = assertNarrowDataDirectory();
  const state = inspectConnectDataDirectory();
  if (state === "owned") return;
  if (state === "invalid") throw new Error(`Connect data directory marker is invalid: ${markerPath(path)}`);
  if (state === "foreign") throw new Error(`refusing unowned non-empty Connect data directory: ${path}`);
  throw new Error(`Connect data directory ownership marker is required: ${path}`);
};

const existingOwnedPaths = (data: string): string[] => {
  if (!existsSync(data) || !lstatSync(data).isDirectory()) return [];
  const device = lstatSync(data).dev;
  const paths: string[] = [];
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.dev !== device) throw new Error("Connect data contains a mounted volume. Eject it before removing data.");
    if (path === socketPath(data) && !stat.isSocket() && process.platform !== "win32") throw new Error("Connect cannot remove a non-socket at the socket path.");
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      for (const entry of readdirSync(path)) visit(join(path, entry));
    }
    paths.push(path);
  };
  for (const entry of readdirSync(data)) {
    if (entry === ".DS_Store") continue;
    const path = join(data, entry);
    if (isConnectOwnedDataPath(path, data)) visit(path);
  }
  return paths;
};

export const listExistingConnectOwnedDataPaths = (data = dataDirectory()): readonly string[] => existingOwnedPaths(data);

export const connectDataMarkerPath = (data = dataDirectory()): string => markerPath(data);
export const connectDataLifecycleLockPath = (data = dataDirectory()): string => lifecycleLockPath(data);
export const connectDataRuntimeRoot = (data = dataDirectory()): string => runtimeRoot(data);
/** Neither activation nor a data reset can safely assume which app survived a crash. */
export const checkAppExchange = (): void => {
  if (process.platform !== "darwin") return;
  const root = join(dataDirectory(), "updates");
  const folder = lstatSync(root, { throwIfNoEntry: false });
  if (!folder) return;
  if (!folder.isDirectory() || readdirSync(root, { withFileTypes: true }).some(entry => /^[a-f0-9-]{36}$/.test(entry.name) && (!entry.isDirectory() || lstatSync(join(root, entry.name, "swap-pending"), { throwIfNoEntry: false })))) throw new Error("Check the interrupted Connect app exchange and saved copies before continuing.");
};
export const pendingResetPath = (): string => join(dataDirectory(), "reset-pending");
export const checkPendingReset = (): void => {
  if (lstatSync(pendingResetPath(), { throwIfNoEntry: false })) throw new Error("Connect found an interrupted reset. Check the backup and data folder before continuing.");
};
export const checkReset = (): void => {
  checkPendingReset();
  checkAppExchange();
  if (lstatSync(join(runtimeRoot(), "switching.json"), { throwIfNoEntry: false })) throw new Error("Finish the Connect runtime switch before resetting data.");
  checkDatabaseFiles(databasePath());
};
export const connectDataSocketPath = (data = dataDirectory()): string => socketPath(data);
/** The port harnesses reach Connect at, as the last start served it or as the owner set it for the next start. */
export const connectAgentAddressFile = (data = dataDirectory()): string => join(runtimeRoot(data), "agent-endpoint.json");
/** Refuse redirected log files before a service manager opens them or Windows changes access. */
export const checkServiceLogs = (data: string): void => {
  const directory = lstatSync(serviceLogDirectory(data), { throwIfNoEntry: false });
  if (directory && (!directory.isDirectory() || process.platform !== "win32" && directory.uid !== process.getuid?.())) throw new Error("Check the Connect service log directory before starting.");
  for (const name of ["connectd.log", "connectd.error.log"]) {
    const log = lstatSync(join(serviceLogDirectory(data), name), { throwIfNoEntry: false });
    if (log && (!log.isFile() || log.nlink !== 1 || process.platform !== "win32" && log.uid !== process.getuid?.())) throw new Error("Check the existing Connect service logs before starting.");
  }
};
/**
 * Keeps the service logs launchd or systemd appends to bounded: past 4 MiB a log keeps only its newest whole lines, about 1 MiB, in the same
 * file, so the service's open file goes on appending to it. A line written during the trim can be lost.
 */
export const boundServiceLogs = (data = dataDirectory()): void => {
  const capBytes = 4 * 1024 * 1024; const keepBytes = 1024 * 1024;
  for (const name of ["connectd.log", "connectd.error.log"]) {
    const path = join(serviceLogDirectory(data), name);
    try {
      const before = lstatSync(path); if (!before.isFile() || before.nlink !== 1 || before.size <= capBytes) continue;
      const kept = Buffer.alloc(keepBytes); const file = openSync(path, "r");
      try { readSync(file, kept, 0, keepBytes, before.size - keepBytes); } finally { closeSync(file); }
      writeFileSync(path, kept.subarray(kept.indexOf(10) + 1));
      // The service diagnosis orders the two logs by their time, so a trim keeps it.
      utimesSync(path, before.atime, before.mtime);
    } catch { /* a log Connect cannot trim stays as it is */ }
  }
};
/** The port the control API served on last, kept while it is off so scripts find it at the same place again. */
export const connectControlApiAddressFile = (data = dataDirectory()): string => join(runtimeRoot(data), "control-api-endpoint.json");
/** The port the sign in callback served on last, since apps the owner registers name it. */
export const connectOAuthCallbackAddressFile = (data = dataDirectory()): string => join(runtimeRoot(data), "oauth-callback-endpoint.json");
