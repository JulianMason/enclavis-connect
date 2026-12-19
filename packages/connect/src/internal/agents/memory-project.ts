import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { insideProject, projectById, projectContaining, type ProjectV1 } from "../persistence/project-store.js";

/** A registration is narrower than a repository. Two folders can share a Git
 * origin, and removing and re-registering a folder must not revive its grants. */
export const registeredMemoryKey = ({ projectId, folder }: ProjectV1): string => `registered:${projectId}:${folder}`;
export const registeredMemoryFolder = (key: string): string | undefined => {
  const folder = /^registered:[^:]+:(.+)$/s.exec(key)?.[1];
  return folder && isAbsolute(folder) ? folder : undefined;
};

/** Work can wait in the queue longer than a registration lives. Never rebind
 * it to a replacement registration, even at the very same path. */
export const currentMemoryProject = (db: DatabaseSync, key: string | null): boolean => {
  if (!key?.startsWith("registered:")) return true;
  const folder = registeredMemoryFolder(key);
  const project = folder && projectContaining(db, folder);
  return !!project && registeredMemoryKey(project) === key;
};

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

/** One key per repository, otherwise the real folder. Recheck on each lookup: a symlink,
 * worktree or origin may have changed since the previous call. */
export const projectKeyOf = (folder: string): string | null => {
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

/** The name the owner knows a project by: the repository's or the folder's. */
export const projectLabelOf = (key: string): string => basename(key.replace(/\/\.git$/i, "")).replace(/\.git$/i, "") || key;
/** A Brain project's name for the screen: a registered project's own name, else its repository's or folder's. */
export const projectNameOf = (db: DatabaseSync, key: string): string => {
  const projectId = /^registered:([^:]+):/.exec(key)?.[1];
  return (projectId === undefined ? undefined : projectById(db, projectId)?.name) ?? projectLabelOf(key);
};

// Old rows can contain either repository names or inert Brain keys. Neither
// proves consent to this registration. Keep the old repository boundary too.
export const sessionScope = (key: string): string | undefined => /^sessions:2:[a-f0-9]{64}:(.+)$/s.exec(key)?.[1];
export const sessionKeyOf = (folder: string, registration?: ProjectV1): string | undefined => {
  try {
    if (realpathSync(folder) !== folder || !statSync(folder).isDirectory()) return undefined;
    const repository = projectKeyOf(folder);
    if (!repository) return undefined;
    if (registration && registration.folder !== folder) {
      // Only a canonical descendant in the original repository can share the root grant.
      if (!insideProject(folder, registration.folder) || realpathSync(registration.folder) !== registration.folder || projectKeyOf(registration.folder) !== repository) return undefined;
    }
    const scope = registration ? registeredMemoryKey(registration) : folder;
    const key = `sessions:2:${createHash("sha256").update(repository).digest("hex")}:${scope}`;
    return key.length <= 1024 ? key : undefined;
  } catch { return undefined; }
};
