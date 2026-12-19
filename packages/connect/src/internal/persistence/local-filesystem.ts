import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { windowsDriveType } from "../lifecycle/windows-host.js";

const refused = new Set(["nfs", "nfs4", "smbfs", "smb3", "cifs", "afpfs", "webdav", "osxfuse", "fusefs", "fuse", "sshfs", "9p"]);
const maximumDfOutputBytes = 64 * 1024;
// The first launch on a clean Mac failed this check at a 2 s limit, while df takes 0.4 s by hand there.
// The check runs at startup only, before Connect serves, so a slow answer costs only start time. Two checks at
// this limit still fit inside the 30 s that a start waits for connectd to answer.
const dfTimeoutMs = 10_000;
const couldNotVerify = (why: string): Error => new Error(`Connect could not verify that its data directory uses a local filesystem: ${why}`);

type FilesystemRecords =
  | { readonly state: "invalid" }
  | { readonly state: "none" }
  | { readonly state: "one"; readonly filesystem: string };

const existingAncestor = (candidate: string): string => {
  let current = candidate;
  while (!existsSync(current)) { const parent = dirname(current); if (parent === current) throw new Error("Connect could not resolve the data-directory filesystem"); current = parent; }
  return realpathSync(current);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseFilesystemRecords = (stdout: string): FilesystemRecords => {
  if (Buffer.byteLength(stdout, "utf8") > maximumDfOutputBytes) return { state: "invalid" };
  let value: unknown;
  try { value = JSON.parse(stdout); }
  catch { return { state: "invalid" }; }
  if (!isRecord(value)) return { state: "invalid" };
  const storage = value["storage-system-information"];
  if (!isRecord(storage) || !Array.isArray(storage.filesystem)) return { state: "invalid" };
  if (storage.filesystem.length === 0) return { state: "none" };
  if (storage.filesystem.length !== 1 || !isRecord(storage.filesystem[0])) return { state: "invalid" };
  const type = storage.filesystem[0].type;
  if (typeof type !== "string" || type.trim().length === 0) return { state: "invalid" };
  return { state: "one", filesystem: type.trim().toLowerCase() };
};

// Journeys only: the real /bin/df after a pause, to stand in for a slow first run. It can slow the check, never change its answer.
const testDelay = (): string | undefined => /^\d{1,2}$/.exec(process.env.ENCLAVIS_CONNECT_TEST_DF_DELAY_SECONDS ?? "")?.[0];

const df = (args: readonly string[]): SpawnSyncReturns<string> => {
  const delay = testDelay();
  return spawnSync(delay === undefined ? "/bin/df" : "/bin/sh", delay === undefined ? args : ["-c", `/bin/sleep ${delay} </dev/null >/dev/null 2>&1; exec /bin/df "$@"`, "df", ...args], {
    encoding: "utf8",
    env: { BLOCKSIZE: "512", LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    maxBuffer: maximumDfOutputBytes,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: dfTimeoutMs,
  });
};

// df's own words, with the folder and any other path left out.
const plainStderr = (stderr: string, ancestor: string): string =>
  (stderr.split("\n").find((line) => line.trim() !== "") ?? "").split(ancestor).join("the folder")
    .replace(/^df: /, "").replace(/\/[^\s:]+/g, "a path").trim().slice(0, 160);

/** Why df did not finish cleanly, or undefined when it did. */
const unfinished = (result: SpawnSyncReturns<string>, ancestor: string): string | undefined => {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") return `the check took longer than ${dfTimeoutMs / 1000} seconds`;
  if (code === "ENOBUFS") return "the check printed more than Connect reads";
  if (result.error !== undefined) return `the check could not run (${code ?? result.error.message})`;
  if (result.signal !== null) return `the check was stopped by ${result.signal}`;
  if (result.stderr !== "") return `the check reported "${plainStderr(result.stderr, ancestor)}"`;
  if (typeof result.stdout !== "string") return "the check gave no answer";
  return undefined;
};

const unreadable = "the check gave an answer Connect could not read";

const isRefused = (filesystem: string): boolean =>
  refused.has(filesystem) || filesystem.includes("fuse") || filesystem.includes("nfs") || filesystem.includes("smb") || filesystem.includes("webdav") || filesystem.includes("afp");

const refuse = (filesystem: string): never => {
  throw new Error(`Connect refused remote filesystem type ${filesystem} before opening SQLite`);
};

/** On Windows a share path is remote, and a drive letter is local only when Windows calls the drive Fixed, Removable or Ram. */
const assertLocalWindowsFilesystem = (ancestor: string): void => {
  const drive = /^(?:\\\\\?\\)?([A-Za-z]):\\/.exec(ancestor)?.[1];
  if (drive === undefined) { if (ancestor.startsWith("\\\\")) refuse("smb"); throw couldNotVerify("the folder is not on a drive letter"); }
  let type: string;
  try { type = windowsDriveType(drive); } catch { throw couldNotVerify("Windows did not say what kind of drive it is"); }
  if (type === "Network") refuse("smb");
  if (!["Fixed", "Removable", "Ram"].includes(type)) throw couldNotVerify(`Windows calls the drive ${type}`);
};

// GNU df names the type of the mount that holds the folder, under a "Type" header line.
const linuxFilesystem = (ancestor: string): string => {
  const result = df(["--output=fstype", ancestor]);
  const why = unfinished(result, ancestor);
  if (why !== undefined) throw couldNotVerify(why);
  if (result.status !== 0) throw couldNotVerify(`the check ended with status ${result.status}`);
  const lines = result.stdout.trim().split("\n");
  const type = lines.length === 2 ? lines[1]?.trim().toLowerCase() : undefined;
  if (type === undefined || type.length === 0) throw couldNotVerify(unreadable);
  return type;
};

/** Synchronous because it guards the first filesystem mutation and SQLite open. */
export const assertLocalFilesystem = (candidate: string): void => {
  const ancestor = existingAncestor(candidate);
  if (process.platform === "win32") { assertLocalWindowsFilesystem(ancestor); return; }
  if (process.platform === "linux") {
    const filesystem = linuxFilesystem(ancestor);
    if (isRefused(filesystem)) refuse(filesystem);
    return;
  }
  const local = df(["--libxo=json", "-P", "-l", "-Y", ancestor]);
  const localWhy = unfinished(local, ancestor);
  if (localWhy !== undefined) throw couldNotVerify(localWhy);
  const localRecords = parseFilesystemRecords(local.stdout);
  if (local.status === 0 && localRecords.state === "one") {
    if (isRefused(localRecords.filesystem)) refuse(localRecords.filesystem);
    return;
  }
  if (localRecords.state === "invalid") throw couldNotVerify(unreadable);
  if (local.status === 0) throw couldNotVerify("the check named no filesystem");
  if (local.status === null || localRecords.state !== "none") throw couldNotVerify(`the check ended with status ${local.status}`);

  // macOS reports a non-local mount to `df -l` as a clean nonzero result with
  // an empty structured record set. The unfiltered probe is diagnostic only:
  // it may name the rejected filesystem, but can never admit the directory.
  const diagnostic = df(["--libxo=json", "-P", "-Y", ancestor]);
  const diagnosticWhy = unfinished(diagnostic, ancestor);
  if (diagnosticWhy !== undefined) throw couldNotVerify(diagnosticWhy.replace(/^the check/, "a second check"));
  if (diagnostic.status !== 0) throw couldNotVerify(`a second check ended with status ${diagnostic.status}`);
  const diagnosticRecords = parseFilesystemRecords(diagnostic.stdout);
  if (diagnosticRecords.state !== "one") throw couldNotVerify("a second check gave an answer Connect could not read");
  refuse(diagnosticRecords.filesystem);
};
