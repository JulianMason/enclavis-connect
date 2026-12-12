import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { LoginsSourceV1 } from "../../contracts/logins.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { findSources, readSource, type BrowserLogin, type BrowserSource, type SourceRead } from "./browser-sources.js";
import { loginsRoot, runDeadbolt, type DeadboltOutcome } from "./deadbolt-run.js";

/**
 * Logins kept in step with the browsers on this computer. Find lists each
 * browser profile with how many logins it keeps; Import reads the chosen
 * ones in memory and hands them to Deadbolt on standard input, so no file is
 * written. After an import Connect watches the profile and applies each
 * change: a new login, a changed password, a removed login. Sync runs one
 * way: Connect never writes to a browser. The state file keeps, for each
 * login, a hash of its site and user name, when its password last changed
 * and its item in the vault: never a password.
 */
export interface BrowserLogins {
  find(): Promise<readonly LoginsSourceV1[]>;
  known(): Promise<readonly LoginsSourceV1[]>;
  importSources(ids: readonly string[], primaryPassword?: string): Promise<ImportOutcome>;
  setSync(id: string, on: boolean): Promise<void>;
  start(): Promise<void>;
  close(): void;
}
export interface ImportOutcome { readonly imported: number; readonly duplicates: number; readonly problems: readonly { readonly label: string; readonly reason: string; readonly primaryPassword?: true }[] }
type Open = <T>(run: () => Promise<T>, refuse: (reason: string) => T) => Promise<T>;
interface Kept { readonly source: BrowserSource; sync: boolean; items: Record<string, { readonly at: number; readonly title: string; readonly id?: string }>; problem?: string; syncedAt?: string }
interface State { sources: Record<string, Kept> }

const keyOf = (login: { readonly url: string; readonly username: string }): string => createHash("sha256").update(`${login.url}\u0000${login.username}`).digest("hex");
const titleOf = (url: string): string => { try { return new URL(url).hostname.replace(/^www\./, "") || url; } catch { return url; } };
const quoted = (value: string): string => `"${value.replace(/"/g, "\"\"")}"`;
const csvOf = (logins: readonly BrowserLogin[]): string => ["name,url,username,password,note", ...logins.map((login) => [titleOf(login.url), login.url, login.username, login.password, ""].map(quoted).join(","))].join("\n") + "\n";
const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;
const counted = (ran: DeadboltOutcome, pattern: RegExp): number => Number(pattern.exec(ran.stdout)?.[1] ?? 0);

/** One Activity row, under Logins. It names counts and sites, never a value. */
export const loginsActivity = (database: DatabaseSync, by: "owner" | "connect", label: string, refused = false): void => {
  database.prepare("INSERT INTO session_reads(at, attachment, agent, action, label, refused) VALUES (?, ?, ?, 'logins', ?, ?)").run(new Date().toISOString(), by, by, label, refused ? 1 : 0);
  projectionChanged(database);
};

/** The vault's logins by title and user name, to find the item each browser login became. */
const itemsByLogin = async (): Promise<Map<string, string>> => {
  const listed = await runDeadbolt(["ls", "--vault", "logins", "--type", "login"], undefined, { outputBytes: 16 * 1024 * 1024 });
  const found = new Map<string, string>();
  for (const line of listed.stdout.split("\n")) {
    const [short, title, detail] = line.split("\t");
    if (short !== undefined && title !== undefined && /^[0-9a-f]+$/.test(short)) found.set(`${title}\u0000${detail ?? ""}`, short);
  }
  return found;
};

/**
 * Puts one login in the open vault: a new password on the item with the same
 * title and user name, or a new item. The password goes on standard input.
 */
const upsert = async (items: Map<string, string>, login: { readonly url: string; readonly title: string; readonly username: string; readonly password: string }): Promise<{ readonly id: string; readonly saved: "added" | "updated" } | undefined> => {
  const name = `${login.title}\u0000${login.username}`;
  const held = items.get(name);
  if (held !== undefined && (await runDeadbolt(["set", "--vault", "logins", held, "password=-"], login.password)).code === 0) return { id: held, saved: "updated" };
  const made = await runDeadbolt(["new", "--vault", "logins", "login", `url=${login.url}`, `username=${login.username}`, "password=-", "--name", login.title], login.password);
  const id = /^([0-9a-f]+)\s*$/m.exec(made.stdout)?.[1];
  if (made.code !== 0 || id === undefined) return undefined;
  items.set(name, id);
  return { id, saved: "added" };
};

/** Saves a login the browser tool made. Runs with the vault open. */
export const saveLogin = async (login: { readonly url: string; readonly title: string; readonly username: string; readonly password: string }): Promise<"added" | "updated" | undefined> =>
  (await upsert(await itemsByLogin(), login))?.saved;

export const createBrowserLogins = (database: DatabaseSync, credentials: CredentialStore, open: Open): BrowserLogins => {
  const file = () => join(loginsRoot(), "sources.json");
  const watchers = new Map<string, FSWatcher>();
  // What the last Find saw, so a page that reads again still lists the profiles not yet imported.
  let found: readonly BrowserSource[] = [];
  const timers = new Map<string, NodeJS.Timeout>();
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => { const next = queue.then(run, run); queue = next.catch(() => undefined); return next; };

  const load = async (): Promise<State> => readFile(file(), "utf8").then((text) => JSON.parse(text) as State, () => ({ sources: {} }));
  const save = async (state: State): Promise<void> => {
    await mkdir(loginsRoot(), { recursive: true, mode: 0o700 });
    const temporary = `${file()}.new`;
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await rename(temporary, file());
  };
  const shown = (source: BrowserSource, kept?: Kept): LoginsSourceV1 => ({
    // An imported profile counts the logins Connect keeps from it, which a sync moves.
    id: source.id, label: source.label, browser: source.browser, count: kept === undefined ? source.count : Object.keys(kept.items).length, imported: kept !== undefined, sync: kept?.sync ?? false,
    ...(kept?.problem === undefined ? {} : { problem: kept.problem }), ...(kept?.syncedAt === undefined ? {} : { syncedAt: kept.syncedAt }),
  });

  /** Applies what changed in one source since the last read. Runs with the vault open. */
  const apply = async (kept: Kept, logins: readonly BrowserLogin[]): Promise<void> => {
    const browser = kept.source.browser;
    const now = new Map(logins.map((login) => [keyOf(login), login] as const));
    let items: Map<string, string> | undefined;
    for (const [key, login] of now) {
      const held = kept.items[key];
      const title = titleOf(login.url);
      if (held !== undefined && login.changedAt <= held.at) continue;
      items ??= await itemsByLogin();
      // An item this source made keeps its place even if it was renamed in Logins.
      if (held?.id !== undefined && !items.has(`${title}\u0000${login.username}`)) items.set(`${title}\u0000${login.username}`, held.id);
      const put = await upsert(items, { url: login.url, title, username: login.username, password: login.password });
      if (put === undefined) { loginsActivity(database, "connect", `Could not add 1 login from ${browser}: ${title}`, true); continue; }
      kept.items[key] = { at: login.changedAt, title, id: put.id };
      loginsActivity(database, "connect", `${put.saved === "added" ? "Added" : "Updated"} 1 login from ${browser}: ${title}`);
    }
    for (const [key, held] of Object.entries(kept.items)) {
      if (now.has(key)) continue;
      delete kept.items[key];
      if (held.id === undefined) continue;
      // Activity shows the removal first. The item goes to Deadbolt's deleted items, where Restore brings it back.
      loginsActivity(database, "connect", `${browser} no longer has the login for ${held.title}. Connect moved it to deleted items in Logins.`);
      await runDeadbolt(["rm", "--vault", "logins", held.id]);
    }
  };

  const syncOne = (id: string): Promise<void> => serial(async () => {
    const state = await load();
    const kept = state.sources[id];
    if (kept === undefined || !kept.sync) return;
    const read = await readSource(kept.source, credentials, { ask: false });
    if ("refused" in read) { kept.problem = read.refused; await save(state); return; }
    await open(async () => {
      await apply(kept, read.logins);
      delete kept.problem;
      kept.syncedAt = new Date().toISOString();
    }, (reason) => { kept.problem = reason; });
    await save(state);
    projectionChanged(database);
  });

  const watchOne = (kept: Kept): void => {
    if (watchers.has(kept.source.id) || !kept.sync) return;
    const name = basename(kept.source.watch);
    try {
      const watcher = watch(dirname(kept.source.watch), (_event, changed) => {
        if (changed !== null && !String(changed).startsWith(name)) return;
        clearTimeout(timers.get(kept.source.id));
        // A browser writes a change in several steps; one read after it settles sees them all.
        timers.set(kept.source.id, setTimeout(() => { void syncOne(kept.source.id).catch(() => undefined); }, 1_500));
      });
      watcher.on("error", () => { watcher.close(); watchers.delete(kept.source.id); });
      watchers.set(kept.source.id, watcher);
    } catch { kept.problem = "Connect could not watch this profile for changes"; }
  };
  const unwatch = (id: string): void => { watchers.get(id)?.close(); watchers.delete(id); clearTimeout(timers.get(id)); timers.delete(id); };

  return {
    find: async () => {
      const state = await load();
      found = await findSources();
      for (const source of found) if (state.sources[source.id] !== undefined) state.sources[source.id] = { ...state.sources[source.id]!, source };
      await save(state);
      return found.map((source) => shown(source, state.sources[source.id]));
    },
    known: async () => {
      const state = await load();
      const seen = new Set(found.map((source) => source.id));
      return [...found.map((source) => shown(source, state.sources[source.id])), ...Object.values(state.sources).filter((kept) => !seen.has(kept.source.id)).map((kept) => shown(kept.source, kept))];
    },
    importSources: (ids, primaryPassword) => serial(async () => {
      const state = await load();
      const present = await findSources();
      let imported = 0; let duplicates = 0;
      const problems: { label: string; reason: string; primaryPassword?: true }[] = [];
      for (const source of present.filter((candidate) => ids.includes(candidate.id))) {
        // A profile Connect cannot parse is one problem on its row, not a failed import of every profile.
        const read = await readSource(source, credentials, { ask: true, ...(source.kind === "firefox" && primaryPassword !== undefined ? { primaryPassword } : {}) })
          .catch((): SourceRead => ({ refused: `Connect could not read the ${source.browser} logins file` }));
        if ("refused" in read) {
          problems.push({ label: source.label, reason: read.refused, ...(read.primaryPassword === true ? { primaryPassword: true as const } : {}) });
          loginsActivity(database, "owner", `Could not read ${source.label}. ${read.refused}.`, true);
          continue;
        }
        loginsActivity(database, "owner", `Read ${plural(read.logins.length, "login")} from ${source.label}.`);
        const ran = await open(async () => {
          const result = await runDeadbolt(["import", "-", "--vault", "logins"], csvOf(read.logins), { timeoutMs: 300_000 });
          return { result, items: result.code === 0 ? await itemsByLogin() : new Map<string, string>() };
        }, (reason) => ({ result: { code: -1, stdout: "", stderr: reason }, items: new Map<string, string>() }));
        if (ran.result.code !== 0) { problems.push({ label: source.label, reason: "Logins did not take the import" }); continue; }
        const added = counted(ran.result, /^imported (\d+)/m);
        const skipped = counted(ran.result, /^skipped (\d+) duplicate/m);
        imported += added; duplicates += skipped;
        const items: Kept["items"] = {};
        for (const login of read.logins) {
          const id = ran.items.get(`${titleOf(login.url)}\u0000${login.username}`);
          items[keyOf(login)] = { at: login.changedAt, title: titleOf(login.url), ...(id === undefined ? {} : { id }) };
        }
        // Keep in sync is on from the first import, and each profile has its own switch.
        state.sources[source.id] = { source, sync: state.sources[source.id]?.sync ?? true, items, syncedAt: new Date().toISOString() };
        loginsActivity(database, "owner", `Imported ${plural(added, "login")} from ${source.label}. Skipped ${plural(skipped, "duplicate")}.`);
        watchOne(state.sources[source.id]!);
      }
      await save(state);
      return { imported, duplicates, problems };
    }),
    setSync: async (id, on) => {
      await serial(async () => {
        const state = await load();
        const kept = state.sources[id];
        if (kept === undefined) return;
        kept.sync = on;
        await save(state);
        if (on) watchOne(kept); else unwatch(id);
      });
      if (on) await syncOne(id);
    },
    start: async () => {
      const state = await load();
      for (const kept of Object.values(state.sources)) if (kept.sync) { watchOne(kept); void syncOne(kept.source.id).catch(() => undefined); }
    },
    close: () => { for (const id of [...watchers.keys()]) unwatch(id); },
  };
};
