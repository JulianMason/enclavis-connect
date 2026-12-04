import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/**
 * The repository a git remote address names: host in lower case, then path, with no scheme,
 * user, password, port, query or trailing .git. A token kept in the address never gets past this.
 * Undefined for a remote on this Mac's own disk.
 */
export const remoteKey = (address: string): string | undefined => {
  const trimmed = address.trim();
  let host: string, path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed: URL;
    try { parsed = new URL(trimmed); } catch { return undefined; }
    if (parsed.protocol === "file:") return undefined;
    host = parsed.hostname;
    try { path = decodeURIComponent(parsed.pathname); } catch { path = parsed.pathname; }
  } else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(trimmed);
    if (scp === null) return undefined;
    host = scp[1]!;
    path = scp[2]!;
  }
  const cleaned = path.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/^\/+/, "");
  return host.length === 0 || cleaned.length === 0 ? undefined : `${host.toLowerCase()}/${cleaned}`;
};

/** The top folder of the worktree holding this folder: the nearest one with a .git. */
export const worktreeRootOf = (folder: string): string | undefined => {
  for (let at = folder; ; at = dirname(at)) {
    try { statSync(join(at, ".git")); return at; } catch { /* no .git here */ }
    if (dirname(at) === at) return undefined;
  }
};

/** The git folder of the repository holding this folder, read from .git as git itself finds it. */
const gitDirOf = (folder: string): string | undefined => {
  for (let at = folder; ; at = dirname(at)) {
    const dotGit = join(at, ".git");
    try {
      if (statSync(dotGit).isDirectory()) return dotGit;
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
      if (pointer !== undefined) return resolve(at, pointer);
    } catch { /* no .git here */ }
    if (dirname(at) === at) return undefined;
  }
};

/** The git folder every worktree of one repository shares. */
const commonDirOf = (gitDir: string): string => {
  try { return realpathSync(resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim())); } catch { return realpathSync(gitDir); }
};

const originOf = (commonDir: string): string | undefined => {
  let inOrigin = false;
  for (const line of readFileSync(join(commonDir, "config"), "utf8").split("\n")) {
    const section = /^\s*\[\s*([^\]]+?)\s*\]/.exec(line);
    if (section !== null) { inOrigin = /^remote\s+"origin"$/i.test(section[1]!); continue; }
    const address = inOrigin ? /^\s*url\s*=\s*(.+?)\s*$/i.exec(line)?.[1] : undefined;
    if (address !== undefined) return address.replace(/^"(.*)"$/, "$1");
  }
  return undefined;
};

const resolveKey = (folder: string): string | null => {
  let real: string;
  try { real = realpathSync(folder); } catch { return null; }
  // The home folder and the root hold every project, so work started there belongs to none.
  if (real === dirname(real) || real === realpathSync(homedir())) return null;
  const gitDir = gitDirOf(real);
  if (gitDir === undefined) return real;
  let common: string;
  try { common = commonDirOf(gitDir); } catch { return real; }
  let remote: string | undefined;
  try { remote = originOf(common); } catch { remote = undefined; }
  return (remote === undefined ? undefined : remoteKey(remote)) ?? common;
};

const keys = new Map<string, string>();
/**
 * One project however a harness reaches it: the origin remote's repository, else the git
 * folder all its worktrees share, else the real folder. Null for the home folder, the root
 * and a folder that does not exist, so only general notes apply there. Read from a few small
 * git files once per folder, then from memory. No command runs and nothing goes over the network.
 */
export const projectKeyOf = (folder: string): string | null => {
  let key: string | null | undefined = keys.get(folder);
  if (key === undefined) { key = resolveKey(folder); if (key !== null) keys.set(folder, key); }
  return key;
};

/** The name the owner knows a project by: the repository's or the folder's. */
export const projectLabelOf = (key: string): string => basename(key.replace(/\/\.git$/i, "")).replace(/\.git$/i, "") || key;
