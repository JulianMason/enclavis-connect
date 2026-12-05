import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { OutboundTransportError, sendOutbound } from "../internal/upstream/http-request.js";
import { findPackage, lockedPackages, savePackage, tarballUrl, type LockedPackageV1, type StoredPackageV1 } from "../internal/persistence/npm-package-store.js";

/*
 * Fetches the npm packages a tool's package-lock.json pins, through Connect's own outbound path,
 * and keeps each once by its integrity digest. Connect never runs an install script, builds
 * nothing and writes nothing to disk but the store. It keeps only CommonJS and JSON files: the
 * tool runtime is an interpreter, so ES modules, native addons and WebAssembly cannot run in it.
 */
const TARBALL_MOST = 16 * 1024 * 1024;
const UNPACKED_MOST = 64 * 1024 * 1024;
const KEPT_MOST = 4 * 1024 * 1024;
/** All the package code one tool loads, which goes into its program on every run. */
export const TOOL_PACKAGES_MOST = 8 * 1024 * 1024;
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const loadable = /\.(js|cjs|json)$/;

/** The files of a tar archive, regular files only, with ustar, pax and GNU long names. */
const tarFiles = (tar: Buffer): { readonly path: string; readonly bytes: Buffer }[] => {
  const field = (header: Buffer, start: number, length: number): string => header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
  const files: { path: string; bytes: Buffer }[] = [];
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) throw new Error("The package archive is damaged.");
    const type = String.fromCharCode(header[156]!);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") { longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1]; continue; }
    if (type === "L") { longName = body.toString("utf8").replace(/\0[\s\S]*$/, ""); continue; }
    const prefix = field(header, 345, 155);
    const path = longName ?? (prefix === "" ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`);
    longName = undefined;
    if (type === "0" || type === "\0" || type === "7") files.push({ path, bytes: body });
  }
  return files;
};

/** The file a package loads first: main, else a CommonJS export of ".", else index.js; with Node's own extension tries. */
export const packageEntry = (manifest: Readonly<Record<string, unknown>>, has: (path: string) => boolean): string | undefined => {
  const dot = isObject(manifest.exports) ? (isObject(manifest.exports["."]) ? manifest.exports["."] : manifest.exports) : undefined;
  const asked = typeof manifest.main === "string" ? manifest.main : typeof manifest.exports === "string" ? manifest.exports
    : dot !== undefined && typeof dot.require === "string" ? dot.require : dot !== undefined && typeof dot.default === "string" ? dot.default : "index.js";
  const base = asked.split("/").filter((part) => part !== "" && part !== ".").join("/");
  return [base, `${base}.js`, `${base}.cjs`, `${base}.json`, `${base}/index.js`, `${base}/index.cjs`].find(has);
};

/** One fetched tarball as Connect keeps it, or why it is not a package a built tool can load. */
const unpacked = (item: LockedPackageV1, tarball: Buffer): StoredPackageV1 | string => {
  const digest = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  if (digest !== item.integrity) return `${item.name}@${item.version} did not match the integrity digest in package-lock.json, so nothing was saved.`;
  let tar: Buffer;
  try { tar = gunzipSync(tarball, { maxOutputLength: UNPACKED_MOST }); } catch { return `${item.name}@${item.version} could not be unpacked, or unpacks to more than ${UNPACKED_MOST / 1024 / 1024} MiB.`; }
  let all: ReturnType<typeof tarFiles>;
  try { all = tarFiles(tar).map((file) => ({ path: file.path.split("/").slice(1).join("/"), bytes: file.bytes })); } catch (error) { return `${item.name}@${item.version}: ${(error as Error).message}`; }
  let manifest: unknown;
  try { manifest = JSON.parse(all.find((file) => file.path === "package.json")?.bytes.toString("utf8") ?? ""); } catch { manifest = undefined; }
  if (!isObject(manifest) || manifest.name !== item.name || manifest.version !== item.version) return `${item.name}@${item.version}: the archive holds a different package.`;
  if (manifest.gypfile === true || all.some((file) => file.path.endsWith(".node") || file.path.split("/").pop() === "binding.gyp")) return `${item.name}@${item.version} is a native addon. Built tools run in an interpreter and cannot load compiled code.`;
  if (all.some((file) => file.path.endsWith(".wasm"))) return `${item.name}@${item.version} needs WebAssembly, which Connect's tool runtime does not have.`;
  if (manifest.type === "module") return `${item.name}@${item.version} is an ES module package. Built tools load CommonJS packages only.`;
  const kept = all.filter((file) => loadable.test(file.path) && !file.path.split("/").some((part) => part === "" || part === "." || part === ".." || part === "node_modules"));
  const size = kept.reduce((sum, file) => sum + file.bytes.length, 0);
  if (size > KEPT_MOST) return `${item.name}@${item.version} holds ${Math.ceil(size / 1024)} KiB of code and data, and one package may hold ${KEPT_MOST / 1024} KiB.`;
  const paths = new Set(kept.map((file) => file.path));
  if (packageEntry(manifest, (path) => paths.has(path)) === undefined) return `${item.name}@${item.version} has no CommonJS file to load first.`;
  const scripts = isObject(manifest.scripts) ? manifest.scripts : {};
  return {
    ...item, tarballBytes: tarball.length,
    description: typeof manifest.description === "string" ? manifest.description.replace(/\s+/g, " ").trim().slice(0, 300) : "",
    files: Object.fromEntries(kept.map((file) => [file.path, file.bytes.toString("utf8")])),
    installScript: ["preinstall", "install", "postinstall"].some((name) => typeof scripts[name] === "string"),
  };
};

const fetchTarball = async (item: LockedPackageV1): Promise<Buffer | string> => {
  try {
    const answer = await sendOutbound({ url: tarballUrl(item.name, item.version), method: "GET", headers: { accept: "application/octet-stream", "user-agent": "enclavis-connect" }, timeoutMs: 15_000, overallTimeoutMs: 120_000, maximumBytes: TARBALL_MOST, requireCheckedAddress: "when_direct" });
    if (answer.status === 404) return `The npm registry has no ${item.name}@${item.version}.`;
    if (answer.status !== 200 || answer.media === undefined) return `The npm registry answered ${item.name}@${item.version} with an error (${answer.status}). Try again later.`;
    return answer.media;
  } catch (error) {
    if (!(error instanceof OutboundTransportError)) throw error;
    return error.message.includes("larger than") ? `${item.name}@${item.version} is larger than ${TARBALL_MOST / 1024 / 1024} MiB.` : "Connect could not reach the npm registry. Check the network, then try again.";
  }
};

/**
 * Every package the folder's lockfile pins, from the store or fetched and checked now; or why not.
 * Each package's own dependencies must be pinned in the same lockfile, so nothing loads unseen.
 */
export const packagesFor = async (database: DatabaseSync, files: Readonly<Record<string, string>>): Promise<readonly StoredPackageV1[] | string> => {
  const locked = lockedPackages(files);
  if (locked === undefined) return [];
  if (typeof locked === "string") return locked;
  const found: StoredPackageV1[] = [];
  for (const item of locked) {
    const stored = findPackage(database, item.integrity);
    if (stored !== undefined) { found.push(stored); continue; }
    const tarball = await fetchTarball(item);
    if (typeof tarball === "string") return tarball;
    const fresh = unpacked(item, tarball);
    if (typeof fresh === "string") return fresh;
    savePackage(database, fresh, new Date().toISOString());
    found.push(fresh);
  }
  for (const item of found) {
    const manifest = JSON.parse(item.files["package.json"]!) as Record<string, unknown>;
    const needs = isObject(manifest.dependencies) ? Object.keys(manifest.dependencies) : [];
    const missing = needs.find((name) => !found.some((other) => other.name === name));
    if (missing !== undefined) return `${item.name} needs ${missing}, which package-lock.json does not pin.`;
  }
  const size = found.reduce((sum, item) => sum + Object.values(item.files).reduce((total, text) => total + Buffer.byteLength(text), 0), 0);
  return size > TOOL_PACKAGES_MOST ? `The packages hold ${Math.ceil(size / 1024)} KiB of code and data, and one tool may load ${TOOL_PACKAGES_MOST / 1024} KiB.` : found;
};

/** The packages a saved version loads, all from the store. A version is never saved before its packages are. */
export const storedPackages = (database: DatabaseSync, files: Readonly<Record<string, string>>): readonly StoredPackageV1[] | string => {
  const locked = lockedPackages(files);
  if (locked === undefined) return [];
  if (typeof locked === "string") return locked;
  const found = locked.map((item) => findPackage(database, item.integrity));
  return found.every((item) => item !== undefined) ? found as StoredPackageV1[] : "This version's npm packages are not in Connect's store. Save the tool again to fetch them.";
};
