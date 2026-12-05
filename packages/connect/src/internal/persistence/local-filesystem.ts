import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { windowsDriveType } from "../lifecycle/windows-host.js";

const refused = new Set(["nfs", "nfs4", "smbfs", "smb3", "cifs", "afpfs", "webdav", "osxfuse", "fusefs", "fuse", "sshfs", "9p"]);
const maximumDfOutputBytes = 64 * 1024;
const couldNotVerify = (): Error => new Error("Connect could not verify that its data directory uses a local filesystem");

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

const df = (args: readonly string[]): SpawnSyncReturns<string> => spawnSync("/bin/df", args, {
  encoding: "utf8",
  env: { BLOCKSIZE: "512", LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  maxBuffer: maximumDfOutputBytes,
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 2_000,
});

const completedWithoutDiagnostics = (result: SpawnSyncReturns<string>): boolean =>
  result.error === undefined && result.signal === null && result.stderr === "" && typeof result.stdout === "string";

const isRefused = (filesystem: string): boolean =>
  refused.has(filesystem) || filesystem.includes("fuse") || filesystem.includes("nfs") || filesystem.includes("smb") || filesystem.includes("webdav") || filesystem.includes("afp");

const refuse = (filesystem: string): never => {
  throw new Error(`Connect refused remote filesystem type ${filesystem} before opening SQLite`);
};

/** On Windows a share path is remote, and a drive letter is local only when Windows calls the drive Fixed, Removable or Ram. */
const assertLocalWindowsFilesystem = (ancestor: string): void => {
  const drive = /^(?:\\\\\?\\)?([A-Za-z]):\\/.exec(ancestor)?.[1];
  if (drive === undefined) { if (ancestor.startsWith("\\\\")) refuse("smb"); throw couldNotVerify(); }
  let type: string;
  try { type = windowsDriveType(drive); } catch { throw couldNotVerify(); }
  if (type === "Network") refuse("smb");
  if (!["Fixed", "Removable", "Ram"].includes(type)) throw couldNotVerify();
};

// GNU df names the type of the mount that holds the folder, under a "Type" header line.
const linuxFilesystem = (ancestor: string): string => {
  const result = df(["--output=fstype", ancestor]);
  const lines = completedWithoutDiagnostics(result) && result.status === 0 ? result.stdout.trim().split("\n") : [];
  const type = lines.length === 2 ? lines[1]?.trim().toLowerCase() : undefined;
  if (type === undefined || type.length === 0) throw couldNotVerify();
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
  if (!completedWithoutDiagnostics(local)) throw couldNotVerify();
  const localRecords = parseFilesystemRecords(local.stdout);
  if (local.status === 0 && localRecords.state === "one") {
    if (isRefused(localRecords.filesystem)) refuse(localRecords.filesystem);
    return;
  }
  if (local.status === null || local.status === 0 || localRecords.state !== "none") throw couldNotVerify();

  // macOS reports a non-local mount to `df -l` as a clean nonzero result with
  // an empty structured record set. The unfiltered probe is diagnostic only:
  // it may name the rejected filesystem, but can never admit the directory.
  const diagnostic = df(["--libxo=json", "-P", "-Y", ancestor]);
  if (!completedWithoutDiagnostics(diagnostic) || diagnostic.status !== 0) throw couldNotVerify();
  const diagnosticRecords = parseFilesystemRecords(diagnostic.stdout);
  if (diagnosticRecords.state !== "one") throw couldNotVerify();
  refuse(diagnosticRecords.filesystem);
};
