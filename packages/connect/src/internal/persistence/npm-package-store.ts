import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolPackageV1, BuiltToolV1 } from "../../contracts/built-tool-types.js";

/*
 * npm packages a built tool loads. The tool's folder holds package-lock.json, npm's own lockfile
 * (docs.npmjs.com/cli/configuring-npm/package-lock-json), with an exact version and a sha512
 * integrity digest for every package. Connect resolves nothing: semver ranges and hoisting are
 * the package manager's job, and a resolver Connect wrote would pick versions the owner never saw.
 * So the proposing agent sends the whole resolved tree, flat, and Connect checks each entry.
 */
export const LOCKFILE = "package-lock.json";
export interface LockedPackageV1 { readonly name: string; readonly version: string; readonly integrity: string }
export interface StoredPackageV1 extends LockedPackageV1 { readonly tarballBytes: number; readonly description: string; readonly files: Readonly<Record<string, string>>; readonly installScript: boolean }

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const exactVersion = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(-[0-9A-Za-z.-]{1,40})?(\+[0-9A-Za-z.-]{1,40})?$/;
const packageName = /^(@[a-z0-9][a-z0-9._~-]{0,100}\/)?[a-z0-9][a-z0-9._~-]{0,100}$/;
const sha512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
/** Where the public npm registry keeps one version's tarball. */
export const tarballUrl = (name: string, version: string): string => `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`;

/** The packages package-lock.json pins, or why it is not one Connect loads; undefined when the folder has none. */
export const lockedPackages = (files: Readonly<Record<string, string>>): readonly LockedPackageV1[] | string | undefined => {
  const text = files[LOCKFILE];
  if (text === undefined) {
    let manifest: unknown;
    try { manifest = files["package.json"] === undefined ? undefined : JSON.parse(files["package.json"]); } catch { return "package.json is not valid JSON."; }
    return isObject(manifest) && isObject(manifest.dependencies) && Object.keys(manifest.dependencies).length > 0
      ? "package.json names dependencies, so the folder needs package-lock.json too: run npm install --package-lock-only and send the whole file. Connect installs only what a lockfile pins." : undefined;
  }
  let lock: unknown;
  try { lock = JSON.parse(text); } catch { return "package-lock.json is not valid JSON."; }
  if (!isObject(lock) || (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) || !isObject(lock.packages)) return "package-lock.json must be npm's lockfile version 2 or 3, with a packages list.";
  const root = lock.packages[""];
  const wanted = isObject(root) && isObject(root.dependencies) ? root.dependencies : {};
  const locked: LockedPackageV1[] = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === "") continue;
    const name = key.startsWith("node_modules/") ? key.slice(13) : "";
    if (name.includes("/node_modules/")) return `${key}: Connect loads a flat tree, one version of each package. Pin one version of ${name.split("/node_modules/").pop()} for every package that needs it.`;
    if (!packageName.test(name)) return `${key} is not an npm package Connect loads. Workspaces and linked folders are not supported.`;
    if (!isObject(entry) || entry.link === true) return `${name}: a linked folder is not a package Connect loads.`;
    if (entry.dev === true || entry.optional === true) continue;
    if (typeof entry.version !== "string" || !exactVersion.test(entry.version)) return `${name}: the lockfile must give one exact version, such as 1.2.3.`;
    if (typeof entry.integrity !== "string" || !sha512.test(entry.integrity)) return `${name}: the lockfile must give its sha512 integrity digest.`;
    if (entry.resolved !== undefined && entry.resolved !== tarballUrl(name, entry.version)) return `${name}: Connect fetches packages from the npm registry only, and this one resolves elsewhere.`;
    locked.push({ name, version: entry.version, integrity: entry.integrity });
  }
  for (const [name, version] of Object.entries(wanted)) {
    if (typeof version !== "string" || !exactVersion.test(version)) return `${name}: name one exact version in package.json, such as "${name}": "1.2.3", not a range.`;
    if (!locked.some((item) => item.name === name && item.version === version)) return `${name}@${version} is named but package-lock.json does not pin it.`;
  }
  return locked;
};

const parsedLock = (tool: Pick<BuiltToolV1, "files">): readonly LockedPackageV1[] => { const locked = lockedPackages(tool.files); return typeof locked === "object" ? locked : []; };

type Raw = { integrity: string; name: string; version: string; tarball_bytes: number; description: string; files_json: string; install_script: number };
export const findPackage = (db: DatabaseSync, integrity: string): StoredPackageV1 | undefined => {
  const raw = db.prepare("SELECT integrity, name, version, tarball_bytes, description, files_json, install_script FROM npm_packages WHERE integrity = ?").get(integrity) as Raw | undefined;
  return raw === undefined ? undefined : { integrity: raw.integrity, name: raw.name, version: raw.version, tarballBytes: Number(raw.tarball_bytes), description: raw.description, files: JSON.parse(raw.files_json) as Record<string, string>, installScript: raw.install_script === 1 };
};

export const savePackage = (db: DatabaseSync, item: StoredPackageV1, at: string): void => {
  db.prepare("INSERT OR IGNORE INTO npm_packages (integrity, name, version, tarball_bytes, description, files_json, install_script, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(item.integrity, item.name, item.version, item.tarballBytes, item.description, JSON.stringify(item.files), item.installScript ? 1 : 0, at);
};

/** The packages a version loads, from the store, each marked new when the live version of the tool does not load it. */
export const packagesOf = (db: DatabaseSync, tool: Pick<BuiltToolV1, "name" | "files" | "status">): readonly BuiltToolPackageV1[] => {
  const live = tool.status === "live" ? undefined : (db.prepare("SELECT files_json FROM built_tool_versions WHERE name = ? AND status = 'live'").get(tool.name) as { files_json: string } | undefined);
  const before = new Set(live === undefined ? [] : parsedLock({ files: JSON.parse(live.files_json) as Record<string, string> }).map((item) => item.integrity));
  return parsedLock(tool).map((item) => {
    const stored = findPackage(db, item.integrity);
    return { name: item.name, version: item.version, bytes: stored?.tarballBytes ?? 0, description: stored?.description ?? "", installScript: stored?.installScript ?? false, isNew: tool.status !== "live" && !before.has(item.integrity) };
  });
};

/** Why a version cannot go live with these approvals: each new package must be named as name@version. */
export const unapprovedPackages = (db: DatabaseSync, tool: Pick<BuiltToolV1, "name" | "files" | "status">, approved: readonly string[]): string | undefined => {
  const missing = packagesOf(db, tool).filter((item) => item.isNew && !approved.includes(`${item.name}@${item.version}`));
  return missing.length === 0 ? undefined : `This version loads new npm packages. Look at each, then approve them with Make live: ${missing.map((item) => `${item.name}@${item.version}`).join(", ")}.`;
};
