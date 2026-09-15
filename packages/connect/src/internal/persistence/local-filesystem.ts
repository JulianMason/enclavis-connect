import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

const refused = new Set(["nfs", "nfs4", "smbfs", "cifs", "afpfs", "webdav", "osxfuse", "fusefs", "fuse", "sshfs"]);
const existingAncestor = (candidate: string): string => {
  let current = candidate;
  while (!existsSync(current)) { const parent = dirname(current); if (parent === current) throw new Error("Connect could not resolve the data-directory filesystem"); current = parent; }
  return realpathSync(current);
};

/** Synchronous because it guards the first filesystem mutation and SQLite open. */
export const assertLocalFilesystem = (candidate: string): void => {
  const ancestor = existingAncestor(candidate);
  let filesystem: string;
  try { filesystem = execFileSync("/usr/bin/stat", ["-f", "%T", ancestor], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim().toLowerCase(); }
  catch { throw new Error("Connect could not verify that its data directory uses a local filesystem"); }
  if (filesystem.length === 0 || refused.has(filesystem) || filesystem.includes("fuse") || filesystem.includes("nfs") || filesystem.includes("smb") || filesystem.includes("webdav") || filesystem.includes("afp")) throw new Error(`Connect refused remote filesystem type ${filesystem || "unknown"} before opening SQLite`);
};

