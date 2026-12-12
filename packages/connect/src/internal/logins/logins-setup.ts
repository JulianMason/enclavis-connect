import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Connections } from "../../connections/index.js";
import type { LoginsStatusV1 } from "../../contracts/logins.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { loginGranted, loginVault, recordLoginVault } from "../persistence/login-store.js";
import { TRUST, trustOn } from "../trust/trust-settings.js";
import { DEADBOLT_PIN } from "../upstream/deadbolt-pin.js";
import { fetchPinnedProgram } from "../upstream/pinned-program.js";
import { stdioSource } from "../upstream/stdio-source.js";
import { CHANGED_PROGRAM, deadboltEnvironment, deadboltProgram, loginsRoot, runDeadbolt, type DeadboltOutcome } from "./deadbolt-run.js";
import { createExportWatcher, type ExportApp } from "./export-watch.js";
import { createBrowserLogins, loginsActivity } from "./logins-browsers.js";
import { refreshLoginItems, shownTitle } from "./login-gate.js";

/**
 * Logins: saved passwords kept by Deadbolt (anomalyco/deadbolt), which
 * Connect fetches, pins and runs. Connect makes the vault, holds its random
 * passphrase in its own credential store and adds Deadbolt's MCP server as a
 * connection, so every attached harness can list logins and ask to use one.
 */
export interface Logins {
  status(): Promise<LoginsStatusV1>;
  /** Makes the vault. The answer carries the recovery kit this once. */
  create(confirmationContext: string): Promise<LoginsStatusV1>;
  unlock(): Promise<LoginsStatusV1>;
  lock(): Promise<LoginsStatusV1>;
  /** Adds the logins in a file the person chose: a CSV, a Bitwarden JSON or a 1Password 1PUX. */
  importFile(path: string): Promise<LoginsStatusV1>;
  /** Lists each browser profile that keeps logins, with how many. Opens no secret. */
  find(): Promise<LoginsStatusV1>;
  /** Imports the chosen profiles and keeps them in sync. A primary password is used once and never kept. */
  importSources(ids: readonly string[], primaryPassword?: string): Promise<LoginsStatusV1>;
  setSync(id: string, on: boolean): Promise<LoginsStatusV1>;
  /** Opens the app at its export step and imports the file the person saves. */
  beginExport(app: ExportApp): Promise<LoginsStatusV1>;
  cancelExport(): Promise<LoginsStatusV1>;
  /** Stops Deadbolt's daemon, which locks the vault. */
  close(): Promise<void>;
}

const VAULT = "logins";
const NETWORK = "While unlocked, Logins syncs with your other devices over the internet.";
const UNLOCK = "Connect unlocks Logins for each use and locks it right after. Unlock opens it for you until it has been unused for 10 minutes. While unlocked, programs that run as you can read it.";
const importable = new Set([".csv", ".json", ".1pux"]);
const APPLE_NOTE = "Apple Passwords and Safari let no other app read their logins, so Connect opens Passwords at its export step and imports the file you save, then deletes it. Apple passkeys cannot move to Connect on a Mac today. Passkeys come in from a Bitwarden JSON export.";
const importCounts = (ran: DeadboltOutcome): { logins: number; cards: number; total: number; duplicates: number; passkeys: number } => {
  const count = (pattern: RegExp): number => Number(pattern.exec(ran.stdout)?.[1] ?? 0);
  return { logins: count(/logins (\d+)/), cards: count(/cards (\d+)/), total: count(/^imported (\d+)/m), duplicates: count(/^skipped (\d+) duplicate/m), passkeys: count(/passkeys (\d+)/) };
};

/*
 * Connect's own unlock for an allowed use. It opens a locked vault only after
 * the person's answer, and locks it when the last use it covers ends. A vault
 * that was already open, or that the person unlocked meanwhile, stays open.
 */
let held: { readonly passphrase: () => Promise<string | undefined>; readonly database: DatabaseSync } | undefined;
let covering = 0;
let opening: Promise<Opened> | undefined;
let settled: Promise<unknown> = Promise.resolve();
let personUnlocked = false;
type Opened = { readonly ours: boolean; readonly listed?: Promise<unknown> } | { readonly refused: string };
const NOT_PINNED = "the Logins program on this computer is not the pinned build, so Connect did not unlock it";

const openForUse = async (): Promise<Opened> => {
  const now = await runDeadbolt(["status", "--json"]);
  if (now.stderr === CHANGED_PROGRAM) return { refused: NOT_PINNED };
  const open = (() => { try { return (JSON.parse(now.stdout) as { status?: { unlocked?: unknown } }).status?.unlocked === true; } catch { return false; } })();
  if (open) return { ours: false };
  const secret = await held?.passphrase();
  if (held === undefined || secret === undefined) return { refused: "Connect does not hold the Logins passphrase, so it did not unlock Logins" };
  const ran = await runDeadbolt(["unlock", "--passphrase-stdin"], secret);
  if (ran.stderr === CHANGED_PROGRAM) return { refused: NOT_PINNED };
  if (ran.code !== 0) return { refused: "Logins did not accept the passphrase Connect keeps, so Connect did not unlock it" };
  personUnlocked = false;
  return { ours: true, listed: refreshLoginItems(held.database).catch(() => undefined) };
};

const lockOurs = async (opened: Opened): Promise<void> => {
  if (!("ours" in opened) || !opened.ours) return;
  await opened.listed;
  for (const attempt of [1, 2]) {
    if (personUnlocked) return;
    const ran = await runDeadbolt(["lock"]);
    if (ran.code === 0) return;
    console.error(JSON.stringify({ event: "logins_lock_failed", attempt, cause: ran.stderr === CHANGED_PROGRAM ? "changed_program" : `exit_${ran.code}` }));
  }
};

/**
 * Runs one allowed use with the vault open, or answers why Connect could not
 * open it. The use answers as soon as its call ends; the lock runs just after,
 * and a use that arrives meanwhile waits for it, then unlocks again.
 */
export const withLoginsOpen = async <T>(run: () => Promise<T>, refuse: (reason: string) => T): Promise<T> => {
  covering += 1;
  const session = opening ??= settled.then(openForUse);
  try {
    const opened = await session;
    return "refused" in opened ? refuse(opened.refused) : await run();
  } finally {
    covering -= 1;
    if (covering === 0) {
      opening = undefined;
      settled = session.then(lockOurs).catch(() => undefined);
    }
  }
};

export const createLogins = (connections: Connections, credentials: CredentialStore, database: DatabaseSync): Logins => {
  const locator = credentialLocator(VAULT, "logins_passphrase", 0);
  const source = (sha256: string) => stdioSource({ command: deadboltProgram(), args: ["mcp"], sha256 });
  let busy = false;
  let failure: LoginsStatusV1["problem"] | undefined;
  held = { passphrase: async () => credentials.read(locator).then((secret) => secret === undefined ? undefined : `${secret}\n`), database };
  // A Deadbolt daemon left from a crash would keep the vault open, so Connect starts with it stopped.
  if (loginVault(database) !== undefined && DEADBOLT_PIN.file !== undefined) settled = runDeadbolt(["debug", "daemon", "stop"]).catch(() => undefined);

  const browsers = createBrowserLogins(database, credentials, withLoginsOpen);
  let exported: LoginsStatusV1["exported"];
  const exports = createExportWatcher(async (path, app) => {
    const ran = await withLoginsOpen(() => deadbolt(["import", path]), (reason) => ({ code: -1, stdout: "", stderr: reason }));
    const counts = importCounts(ran);
    const from = app === "passwords" ? "the Passwords export" : "the Chrome export";
    if (ran.code === 0) exported = { app, logins: counts.logins, duplicates: counts.duplicates, at: new Date().toISOString() };
    loginsActivity(database, "owner", ran.code === 0 ? `Imported ${counts.logins} logins from ${from}. Skipped ${counts.duplicates} duplicates. Deleted the export file.` : `Could not import ${from}. Deleted the export file.`, ran.code !== 0);
  });
  if (loginVault(database) !== undefined && DEADBOLT_PIN.file !== undefined) void settled.then(() => browsers.start()).catch(() => undefined);
  const shown = (state: LoginsStatusV1["state"], more: Partial<LoginsStatusV1> = {}): LoginsStatusV1 => {
    const wait = exports.current();
    return { schema: "LoginsStatusV1", state, allowAll: trustOn(database, "logins_allow_all"), allowAllHelp: TRUST.logins_allow_all.help, network: NETWORK, unlock: UNLOCK, appleNote: APPLE_NOTE, ...(wait === undefined ? {} : { exportWait: wait }), ...(exported === undefined ? {} : { exported }), ...more };
  };
  const problem = (reason: string, cause: string, fix: string): Pick<LoginsStatusV1, "problem"> => ({ problem: { reason, cause, fix } });
  const passphrase = held.passphrase;
  const deadbolt = (args: readonly string[], input?: string) => runDeadbolt(args, input);

  /** Where Logins stands. `sources` from a Find wins over the profiles already imported. */
  const status = async (sources?: Partial<LoginsStatusV1>): Promise<LoginsStatusV1> => {
    if (process.platform === "win32" || DEADBOLT_PIN.file === undefined) return shown("unavailable", problem("Logins needs a Mac or Linux for now", "Deadbolt, which keeps Logins, has no build for this computer", "Use Logins from Connect on a Mac or on Linux"));
    if (busy) return shown("setting_up");
    if (loginVault(database) === undefined) return shown("not_set_up", failure === undefined ? {} : { problem: failure });
    const known = sources?.sources === undefined ? await browsers.known() : [];
    const listed = { ...sources, ...(known.length > 0 ? { sources: known } : {}) };
    const ran = await deadbolt(["status", "--json"]);
    let read: { status?: { unlocked?: unknown; locks_in_secs?: unknown } } | undefined;
    try { read = JSON.parse(ran.stdout) as typeof read; } catch { read = undefined; }
    if (ran.stderr === CHANGED_PROGRAM) return shown("locked", { ...listed, ...problem("Logins did not run", "The Logins program on this computer is not the pinned build", "Remove Logins in Connections, then set it up again") });
    if (ran.code !== 0 || read?.status === undefined) return shown("locked", { ...listed, ...problem("Logins did not answer", "Deadbolt did not report its state", "Choose Unlock, or restart Connect") });
    const seconds = read.status.locks_in_secs;
    if (read.status.unlocked !== true) return shown("locked", listed);
    const saved = await refreshLoginItems(database) ?? [];
    const logins = saved.map((login) => ({ id: login.itemId, title: shownTitle(login.title), ...(login.site === undefined ? {} : { site: login.site.origin }), always: login.site !== undefined && loginGranted(database, { vaultId: login.vaultId, itemId: login.itemId, title: login.title, site: login.site.origin }) }));
    return shown("unlocked", { ...listed, logins, ...(typeof seconds === "number" ? { locksInSeconds: seconds } : {}) });
  };

  return {
    status,
    create: async (context) => {
      if (busy || loginVault(database) !== undefined) return status();
      const pin = DEADBOLT_PIN.file;
      if (process.platform === "win32" || pin === undefined) return status();
      busy = true;
      failure = undefined;
      let recoveryKit: string | undefined;
      try {
        await fetchPinnedProgram(pin, DEADBOLT_PIN.binary, loginsRoot(), deadboltProgram());
        await credentials.put(locator, randomBytes(32).toString("base64url"));
        const made = await deadbolt(["init", VAULT, "--device-name", "Connect", "--json", "--passphrase-stdin"], await passphrase());
        const kit = (() => { try { return (JSON.parse(made.stdout) as { recovery_kit?: unknown }).recovery_kit; } catch { return undefined; } })();
        if (made.code !== 0 || typeof kit !== "string") throw new Error("init_failed");
        recordLoginVault(database, VAULT, locator.account, new Date().toISOString());
        const credential = JSON.stringify(deadboltEnvironment());
        const plan = await connections.prepare({ kind: "add_tool_source", authorityId: "local", protocol: "mcp", source: source(pin.binarySha256), label: "Logins", credential: { kind: "api_key", value: credential } }, undefined);
        if (plan.status !== "ready") throw new Error(plan.reason);
        const applied = await connections.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: context, confirmedAt: new Date().toISOString() }));
        if (applied.status !== "applied") throw new Error(applied.status);
        recoveryKit = kit;
      } catch (error) {
        const cause = error instanceof Error && error.message === "checksum_mismatch" ? "The download does not match the pinned release" : error instanceof Error && error.message === "init_failed" ? "Deadbolt did not make the vault" : "The release server or the connection did not answer";
        failure = problem("Set up did not finish", cause, "Choose Set up again later").problem;
      } finally { busy = false; }
      const now = await status();
      return recoveryKit === undefined ? now : { ...now, recoveryKit };
    },
    unlock: async () => {
      await settled;
      const secret = await passphrase();
      if (loginVault(database) === undefined || secret === undefined) return status();
      const ran = await deadbolt(["unlock", "--passphrase-stdin"], secret);
      personUnlocked = ran.code === 0;
      const now = await status();
      return ran.code === 0 || ran.stderr === CHANGED_PROGRAM ? now : { ...now, ...problem("Logins did not unlock", "Deadbolt did not accept the passphrase Connect keeps", "Restart Connect, then choose Unlock again") };
    },
    lock: async () => {
      personUnlocked = false;
      if (loginVault(database) !== undefined) await deadbolt(["lock"]);
      return status();
    },
    importFile: async (path) => {
      const secret = await passphrase();
      if (loginVault(database) === undefined || secret === undefined) return status();
      const file = isAbsolute(path) && importable.has(extname(path).toLowerCase()) ? await stat(path).then((found) => found.isFile(), () => false) : false;
      if (!file) return { ...await status(), ...problem("That file cannot be imported", "Logins imports a CSV, a Bitwarden JSON or a 1Password 1PUX file you exported", "Choose an exported file") };
      const ran = await deadbolt(["import", path, "--passphrase-stdin"], secret);
      const now = await status();
      return ran.stderr === CHANGED_PROGRAM ? now : ran.code === 0 ? { ...now, imported: importCounts(ran) } : { ...now, ...problem("The import did not finish", "Deadbolt could not read that file", "Export the file again, then import it") };
    },
    find: async () => {
      if (loginVault(database) === undefined) return status();
      return status({ sources: await browsers.find() });
    },
    importSources: async (ids, primaryPassword) => {
      if (loginVault(database) === undefined) return status();
      const done = await browsers.importSources(ids, primaryPassword);
      const now = await status({ sources: await browsers.find() });
      return { ...now, imported: { logins: done.imported, cards: 0, total: done.imported, duplicates: done.duplicates }, ...(done.problems.length === 0 ? {} : { sourceProblems: done.problems }) };
    },
    setSync: async (id, on) => {
      await browsers.setSync(id, on);
      return status();
    },
    beginExport: async (app) => {
      if (loginVault(database) === undefined) return status();
      exported = undefined;
      await exports.begin(app);
      return status();
    },
    cancelExport: async () => { exports.cancel(); return status(); },
    close: async () => {
      if (loginVault(database) === undefined || DEADBOLT_PIN.file === undefined) return;
      // Stopping the daemon drops every key it held, so the vault is locked and its network link closed.
      browsers.close();
      exports.cancel();
      await settled;
      personUnlocked = false;
      await deadbolt(["debug", "daemon", "stop"]);
    },
  };
};
