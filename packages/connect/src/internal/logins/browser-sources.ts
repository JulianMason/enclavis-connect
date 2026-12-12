import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { CHROMIUM, chromiumPassword, forgetChromiumPassword, openChromiumValue, type ChromiumBrand } from "./browser-keys.js";
import { openForeignReadOnly } from "../persistence/foreign-database.js";
import { loginsRoot } from "./deadbolt-run.js";
import { firefoxKey, openFirefoxValue } from "./firefox-logins.js";

/** A browser profile that keeps saved logins, and the file Connect watches for changes. */
export interface BrowserSource {
  readonly id: string;
  readonly kind: "chromium" | "firefox";
  readonly browser: string;
  readonly label: string;
  readonly folder: string;
  readonly watch: string;
  readonly count: number;
}
export interface BrowserLogin { readonly url: string; readonly username: string; readonly password: string; readonly changedAt: number }
export type SourceRead = { readonly logins: readonly BrowserLogin[]; readonly unread: number } | { readonly refused: string; readonly primaryPassword?: true };

const CHROMIUM_FILES = ["Login Data", "Login Data For Account"];
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const appSupport = (): string => join(homedir(), "Library", "Application Support");
const rootOf = (brand: ChromiumBrand): string | undefined => process.platform === "darwin" && brand.mac !== undefined ? join(appSupport(), brand.mac)
  : process.platform === "linux" && brand.linux !== undefined ? join(homedir(), ".config", brand.linux) : undefined;
const firefoxRoot = (): string | undefined => process.platform === "darwin" ? join(appSupport(), "Firefox") : process.platform === "linux" ? join(homedir(), ".mozilla", "firefox") : undefined;

/**
 * Copies a browser's database and its journal files into a private folder,
 * since the browser holds the file while it runs, then removes the copy.
 */
const withCopy = async <T>(files: readonly string[], use: (copies: readonly string[]) => T): Promise<T> => {
  const folder = join(loginsRoot(), "scan", randomBytes(8).toString("hex"));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    const copies: string[] = [];
    for (const [index, file] of files.entries()) {
      const copy = join(folder, String(index));
      for (const suffix of ["", "-wal", "-shm", "-journal"]) if (await exists(file + suffix)) await copyFile(file + suffix, copy + suffix);
      copies.push(copy);
    }
    return use(copies);
  } finally { await rm(folder, { recursive: true, force: true }); }
};
const opened = <T>(path: string, use: (database: DatabaseSync) => T): T => {
  const database = openForeignReadOnly(path);
  try { return use(database); } finally { database.close(); }
};

const chromiumProfiles = async (brand: ChromiumBrand): Promise<{ folder: string; name: string }[]> => {
  const root = rootOf(brand);
  if (root === undefined || !await exists(root)) return [];
  const names = await readFile(join(root, "Local State"), "utf8").then((text) => (JSON.parse(text) as { profile?: { info_cache?: Record<string, { name?: unknown }> } }).profile?.info_cache ?? {}, () => ({} as Record<string, { name?: unknown }>));
  const folders = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory() && (entry.name === "Default" || /^Profile \d+$/.test(entry.name) || Object.hasOwn(names, entry.name))).map((entry) => entry.name);
  const found = [];
  for (const folder of folders.sort()) if (await exists(join(root, folder, "Login Data"))) {
    const name = names[folder]?.name;
    found.push({ folder: join(root, folder), name: typeof name === "string" && name.trim().length > 0 ? name.trim() : folder });
  }
  return found;
};

const firefoxProfiles = async (): Promise<{ folder: string; name: string }[]> => {
  const root = firefoxRoot();
  if (root === undefined) return [];
  const ini = await readFile(join(root, "profiles.ini"), "utf8").catch(() => "");
  const found = [];
  for (const section of ini.split(/^\[/m).filter((part) => part.startsWith("Profile"))) {
    const field = (name: string): string | undefined => new RegExp(`^${name}=(.*)$`, "m").exec(section)?.[1]?.trim();
    const path = field("Path");
    if (path === undefined) continue;
    const folder = field("IsRelative") === "0" ? path : join(root, path);
    if (await exists(join(folder, "logins.json")) && await exists(join(folder, "key4.db"))) found.push({ folder, name: field("Name") ?? path });
  }
  return found;
};

const chromiumCount = (databases: readonly string[]): number => databases.reduce((sum, path) => sum + opened(path, (database) => Number((database.prepare("SELECT count(*) AS n FROM logins WHERE blacklisted_by_user = 0").get() as { n: number }).n)), 0);
const firefoxEntries = async (folder: string): Promise<{ hostname?: unknown; encryptedUsername?: unknown; encryptedPassword?: unknown; timePasswordChanged?: unknown }[]> =>
  readFile(join(folder, "logins.json"), "utf8").then((text) => (JSON.parse(text) as { logins?: [] }).logins ?? [], () => []);

/** Every browser profile on this computer that keeps saved logins, with how many. It opens no secret and asks nothing. */
export const findSources = async (): Promise<BrowserSource[]> => {
  const sources: BrowserSource[] = [];
  for (const brand of CHROMIUM) for (const profile of await chromiumProfiles(brand)) {
    const files = CHROMIUM_FILES.map((name) => join(profile.folder, name));
    const present = [];
    for (const file of files) if (await exists(file)) present.push(file);
    const count = await withCopy(present, chromiumCount).catch(() => 0);
    sources.push({ id: `${brand.name.toLowerCase()}:${profile.folder}`, kind: "chromium", browser: brand.name, label: `${brand.name}, ${profile.name} profile`, folder: profile.folder, watch: files[0]!, count });
  }
  for (const profile of await firefoxProfiles()) {
    const count = (await firefoxEntries(profile.folder)).length;
    sources.push({ id: `firefox:${profile.folder}`, kind: "firefox", browser: "Firefox", label: `Firefox, ${profile.name} profile`, folder: profile.folder, watch: join(profile.folder, "logins.json"), count });
  }
  return sources;
};

const readChromium = async (source: BrowserSource, credentials: CredentialStore, ask: boolean): Promise<SourceRead> => {
  const brand = CHROMIUM.find((found) => found.name === source.browser);
  if (brand === undefined) return { refused: "Connect does not know this browser" };
  const key = await chromiumPassword(brand, credentials, ask);
  if ("refused" in key) return key;
  const files = [];
  for (const name of CHROMIUM_FILES) if (await exists(join(source.folder, name))) files.push(join(source.folder, name));
  const open = openChromiumValue(key.password);
  const rows = await withCopy(files, (copies) => copies.flatMap((path) => opened(path, (database) => {
    const columns = new Set((database.prepare("PRAGMA table_info(logins)").all() as { name: string }[]).map((column) => column.name));
    // Chromium counts microseconds since 1601, past what a JavaScript number holds, so SQLite gives milliseconds.
    const changed = columns.has("date_password_modified") ? "max(date_password_modified, date_created)" : "date_created";
    return database.prepare(`SELECT origin_url AS url, username_value AS username, password_value AS sealed, ${changed} / 1000 AS changed FROM logins WHERE blacklisted_by_user = 0`).all() as { url: string; username: string; sealed: Uint8Array; changed: number }[];
  })));
  const logins: BrowserLogin[] = [];
  let unread = 0;
  for (const row of rows) {
    const password = open(row.sealed);
    if (password === undefined) unread += 1;
    else logins.push({ url: row.url, username: row.username, password, changedAt: Number(row.changed) });
  }
  // A kept key that opens none of them is stale: the browser made a new one. Drop it so the next Find asks again.
  if (rows.length > 0 && logins.length === 0 && key.cached) {
    await forgetChromiumPassword(brand, credentials);
    return ask ? readChromium(source, credentials, ask) : { refused: `Choose Find my logins to let Connect read ${brand.name} again` };
  }
  return { logins, unread };
};

const readFirefox = async (source: BrowserSource, primaryPassword: string | undefined): Promise<SourceRead> => {
  const key = await withCopy([join(source.folder, "key4.db")], ([copy]) => opened(copy!, (database) => firefoxKey(database, primaryPassword ?? "")));
  if ("refused" in key) return key.refused === "primary_password"
    ? { refused: primaryPassword === undefined ? "Firefox has a primary password. Enter it to import" : "That is not the Firefox primary password", primaryPassword: true }
    : { refused: "Connect could not read the Firefox key file" };
  const open = openFirefoxValue(key.key);
  const logins: BrowserLogin[] = [];
  let unread = 0;
  for (const entry of await firefoxEntries(source.folder)) {
    const username = typeof entry.encryptedUsername === "string" ? open(entry.encryptedUsername) : undefined;
    const password = typeof entry.encryptedPassword === "string" ? open(entry.encryptedPassword) : undefined;
    if (username === undefined || password === undefined || typeof entry.hostname !== "string") unread += 1;
    else logins.push({ url: entry.hostname, username, password, changedAt: Number(entry.timePasswordChanged ?? 0) });
  }
  return { logins, unread };
};

/**
 * Opens one source's logins in memory. `ask` lets a Mac show its keychain
 * prompt; a background sync never does. A primary password is used for this
 * read alone and never kept.
 */
export const readSource = async (source: BrowserSource, credentials: CredentialStore, { ask, primaryPassword }: { readonly ask: boolean; readonly primaryPassword?: string }): Promise<SourceRead> => {
  const read = source.kind === "chromium" ? await readChromium(source, credentials, ask) : await readFirefox(source, primaryPassword);
  if ("refused" in read) return read;
  // One login per site and user name: the newest wins, as a browser with two stores shows it.
  const newest = new Map<string, BrowserLogin>();
  for (const login of read.logins) {
    const key = `${login.url}\u0000${login.username}`;
    const held = newest.get(key);
    if (held === undefined || login.changedAt > held.changedAt) newest.set(key, login);
  }
  return { logins: [...newest.values()], unread: read.unread };
};
