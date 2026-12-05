import { closeSync, linkSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { dataDirectory } from "../persistence/owner-database.js";
import { assertLocalFilesystem } from "../persistence/local-filesystem.js";
import { defaultSocketPath, serviceLogDirectory } from "./connect-environment.js";
import { restrictToCurrentUser } from "./windows-host.js";

export const ownershipMarkerName = ".connect-owner";
export const ownershipMarker = "Enclavis Connect owned data directory v1\n";

const ownershipClaimPattern = /^\.connect-owner\.tmp-\d+$/;
const runtimeRoot = (data = dataDirectory()): string => join(data, "runtime");
const lifecycleLockPath = (data = dataDirectory()): string => join(data, "connectd-lifecycle.sqlite");
const markerPath = (data = dataDirectory()): string => join(data, ownershipMarkerName);
const socketPath = (data = dataDirectory()): string => defaultSocketPath(data);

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
  // What a reset moved aside.
  if (value === "backups" || value.startsWith(`backups${sep}`)) return true;
  const socket = relativePath(data, socketPath(data));
  return socket !== undefined && value === socket;
};

export const isConnectOwnedDataEntry = (entry: string, data = dataDirectory()): boolean => isConnectOwnedDataPath(join(data, entry), data);

export type DataDirectoryOwnership = "owned" | "claimable" | "foreign" | "invalid";

const assertNarrowDataDirectory = (data = dataDirectory()): string => {
  const path = normalize(data);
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
  if (broad.has(path)) throw new Error(`refusing broad Connect data directory ${path}`);
  return path;
};

/** Must run before mkdir or SQLite open, so a rejected remote mount is never mutated. */
export const assertLocalDataDirectoryFilesystem = (data = dataDirectory()): void => assertLocalFilesystem(assertNarrowDataDirectory(data));

export const inspectConnectDataDirectory = (): DataDirectoryOwnership => {
  const path = assertNarrowDataDirectory();
  if (!existsSync(path)) return "claimable";
  if (!lstatSync(path).isDirectory()) return "foreign";
  const runtime = runtimeRoot(path);
  if (existsSync(runtime) && (!lstatSync(runtime).isDirectory() || lstatSync(runtime).isSymbolicLink())) return "foreign";
  const marker = markerPath(path);
  if (existsSync(marker)) {
    if (!lstatSync(marker).isFile()) return "invalid";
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
  // Windows ignores the mode above, so the folder gets an access list for this user alone.
  if (process.platform === "win32") restrictToCurrentUser(path);
  const state = inspectConnectDataDirectory();
  if (state === "owned") return;
  if (state === "invalid") throw new Error(`Connect data directory marker is invalid: ${markerPath(path)}`);
  if (state === "foreign") throw new Error(`refusing unowned non-empty Connect data directory: ${path}`);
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
  const paths: string[] = [];
  const visit = (path: string): void => {
    const stat = lstatSync(path);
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
export const connectDataSocketPath = (data = dataDirectory()): string => socketPath(data);
/** The port harnesses reach Connect at, as the last start served it or as the owner set it for the next start. */
export const connectAgentAddressFile = (data = dataDirectory()): string => join(runtimeRoot(data), "agent-endpoint.json");
/**
 * Keeps the service logs launchd or systemd appends to bounded: past 4 MiB a log keeps only its newest whole lines, about 1 MiB, in the same
 * file, so the service's open file goes on appending to it. A line written during the trim can be lost.
 */
export const boundServiceLogs = (data = dataDirectory()): void => {
  const capBytes = 4 * 1024 * 1024; const keepBytes = 1024 * 1024;
  for (const name of ["connectd.log", "connectd.error.log"]) {
    const path = join(serviceLogDirectory(data), name);
    try {
      const before = statSync(path); if (before.size <= capBytes) continue;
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
