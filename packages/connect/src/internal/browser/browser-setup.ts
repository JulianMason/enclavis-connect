import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Connections } from "../../connections/index.js";
import type { BrowserStateV1, BrowserStatusV1 } from "../../contracts/browser-setup.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { BROWSE_PIN } from "../upstream/browse-pin.js";
import { sendLoopback } from "../upstream/http-request.js";
import { fetchPinnedProgram } from "../upstream/pinned-program.js";
import { fileSha256, parseStdioSource, stdioSource } from "../upstream/stdio-source.js";

/**
 * The Browser connection: OpenCode Browse run as a local MCP server.
 *
 * Connect does every step the browser allows: it fetches the pinned program,
 * adds it as a connection, asks the browser to install the extension at its
 * next start and pairs it by opening the pairing link. The person enables the
 * extension; no app can do that for them. Connect never opens a browser
 * profile, cookie store or preference file. It reads only which browser apps
 * exist and what the relay says.
 */
export interface BrowserSetup {
  close(): Promise<void>;
  status(): Promise<BrowserStatusV1>;
  setup(browser: string, confirmationContext: string): Promise<BrowserStatusV1>;
  openStore(): Promise<BrowserStatusV1>;
  remove(confirmationContext: string, expected?: string | null): Promise<BrowserStatusV1>;
}

// Name, app bundle, user data folder under ~/Library/Application Support (browse/src/browsers.rs:38-58).
// Only the browsers whose whole route was proved: Browse supports more, Connect offers them once proved.
const known = [["Google Chrome", "Google Chrome", "Google/Chrome"]] as const;
// A paired extension dials a new relay back within its 15 s backoff and 30 s alarm (browse wire.ts:61-65).
const graceMs = 30_000;
const programOf = (app: string): string | undefined => ["/Applications", join(homedir(), "Applications")]
  .map((folder) => join(folder, `${app}.app/Contents/MacOS/${app}`)).find((path) => existsSync(path));
// Browse ships for Linux too, but the Chrome extension route there needs root owned folders, so it is not offered yet.
const installed = () => process.platform !== "darwin" || BROWSE_PIN.file === undefined ? [] : known.filter(([, app]) => programOf(app) !== undefined);
const pin = () => { if (BROWSE_PIN.file === undefined) throw new Error("unsupported_platform"); return BROWSE_PIN.file; };
const names = (): string[] => installed().map(([name]) => name);
const userData = (folder: string) => join(homedir(), "Library/Application Support", folder);
const label = "Browser";
// The pairing link and shutdown must target the same loopback relay Browse reported.
const relayPort = (endpoint: unknown) => {
  if (typeof endpoint !== "string") return undefined;
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(endpoint)?.[1];
  return port !== undefined && Number(port) <= 65535 ? port : undefined;
};

type Shown = Omit<BrowserStatusV1, "setUp" | "paired" | "connectionId">;
interface Pairing { readonly child: ChildProcess; readonly id: string; readonly generation: number; code?: string; opened?: string }
interface SetupRecord { readonly browser: string; readonly files: string[]; readonly folders: string[]; readonly paired?: boolean; readonly refused?: boolean; readonly removing?: boolean; registrationId?: string; planId?: string; owner?: { id: string; generation: number } }
const registration = JSON.stringify({ external_update_url: "https://clients2.google.com/service/update2/crx" });
const fileId = async (path: string) => {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile()) return undefined;
  return `${info.dev}:${info.ino}`;
};

interface BrowserRecovery {
  live(): readonly { connectionId: string; source: string; generation: number; revision: number; enabled: boolean; lifecycleState: string }[];
  byPlan(planId: string): { connectionId: string; generation: number } | undefined;
  predates(id: string, created: number): boolean;
  held(id: string): boolean;
  pending(): readonly { connectionId: string; source: string }[];
}

export const createBrowserSetup = (connections: Connections, recovery: BrowserRecovery): BrowserSetup => {
  const root = () => join(dataDirectory(), "browser");
  const program = () => join(root(), "browse");
  const recordPath = () => join(root(), "setup.json");
  // After relay shutdown the program itself can disappear part way through rm.
  // Keep the last step's retry record outside the directory being deleted.
  const cleanupPath = () => join(dataDirectory(), "browser-cleanup.json");
  const env = () => ({ PATH: "/usr/bin:/bin", HOME: homedir(), OPENCODE_BROWSER_HOME: join(root(), "home"), OPENCODE_BROWSER_FILE_ROOTS: join(root(), "files"), OPENCODE_BROWSER_TOOLS: "plain", OPENCODE_BROWSER_AUTO_UPDATE: "off" });
  const source = () => stdioSource({ command: program(), args: ["mcp"], sha256: pin().binarySha256 });
  // A status read can start pairing or write the setup record. Never let it race removal.
  let queue: Promise<unknown> = Promise.resolve();
  let closing = false;
  const serial = (work: () => Promise<BrowserStatusV1>) => {
    const next = queue.then(() => { if (closing) throw new Error("browser_stopping"); return work(); });
    queue = next.catch(() => undefined);
    return next;
  };
  let failure: Shown | undefined;
  let pair: Pairing | undefined;
  let reconnecting: { running: boolean; since: number } | undefined;

  const readAt = async (path: string): Promise<SetupRecord | undefined> => {
    try {
      const record = JSON.parse(await readFile(path, "utf8")) as SetupRecord;
      if (record?.browser !== known[0][0] || !Array.isArray(record.files) || !Array.isArray(record.folders) ||
          ![...record.files, ...record.folders].every(path => typeof path === "string") ||
          [record.paired, record.refused, record.removing].some(value => value !== undefined && typeof value !== "boolean") ||
          (record.planId !== undefined && (typeof record.planId !== "string" || !record.planId)) ||
          (record.owner !== undefined && (!record.owner?.id || typeof record.owner.id !== "string" || !Number.isSafeInteger(record.owner.generation) || record.owner.generation < 1)) ||
          (record.registrationId !== undefined && (typeof record.registrationId !== "string" || !/^\d+:\d+$/.test(record.registrationId))) ||
          (path === cleanupPath() && record.removing !== true)) throw new Error("browser_setup_unknown");
      return record;
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  };
  const readRecord = async () => (await readAt(cleanupPath())) ?? readAt(recordPath());
  const save = async (record: SetupRecord) => {
    const temp = `${recordPath()}.new`;
    await rm(temp, { force: true });
    await writeFile(temp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    await rename(temp, recordPath());
  };
  // A degraded snapshot may leave sources out, so it never counts as removed.
  const connection = async (record?: SetupRecord) => {
    const legacy = record && !record.removing && !record.planId && !record.owner ? (await lstat(recordPath())).birthtimeMs : undefined;
    const snapshot = await connections.snapshot({ authorityId: "local" });
    const matches = snapshot.toolSources.filter((item) => item.detail && parseStdioSource(item.detail.source)?.command === program());
    const held = matches[0];
    // A snapshot can wait for other sources' saved clients after projecting Browser.
    // Compare it with the current local rows synchronously, including absence.
    const live = recovery.live().filter(row => row.connectionId === record?.owner?.id || parseStdioSource(row.source)?.command === program());
    const row = live[0];
    if (live.length !== matches.length || (row && (row.connectionId !== held?.connectionId || row.source !== held.detail?.source ||
        row.generation !== held.generation || row.revision !== held.detail.revision || row.enabled !== held.enabled ||
        row.lifecycleState !== held.detail.lifecycleState))) throw new Error("browser_connection_changed");
    // Neither an interrupted addition nor a disconnected row awaiting purge appears
    // in the live snapshot. Let Connections finish its recovery before cleanup.
    if (recovery.pending().some((row) => row.connectionId === record?.owner?.id || parseStdioSource(row.source)?.command === program())) throw new Error("browser_connection_pending");
    // A replacement at the same path is not ours to pair, disconnect or clean up.
    // The plan identifies a crash between applying the add and saving its new ID.
    if (matches.length > 1 || (held && (held.protocol !== "mcp" || held.detail?.source !== source() || recovery.held(held.connectionId)))) throw new Error("browser_connection_ambiguous");
    if (record?.owner && snapshot.toolSources.some((item) => item.connectionId === record.owner?.id && item !== held)) throw new Error("browser_connection_replaced");
    if (held && record) {
      const plan = record.planId && !record.owner ? recovery.byPlan(record.planId) : undefined;
      const owner = record.owner ?? (plan && { id: plan.connectionId, generation: plan.generation });
      if (owner ? held.connectionId !== owner.id || held.generation !== owner.generation : legacy === undefined || !recovery.predates(held.connectionId, legacy)) throw new Error("browser_connection_replaced");
    }
    return { known: snapshot.status !== "degraded", id: held?.connectionId, generation: held?.generation, revision: held?.detail?.revision, active: held?.enabled === true && held.detail?.lifecycleState === "connected", recheck: held?.enabled === true && held.detail?.lifecycleState === "verification_required" };
  };
  const confirm = (plan: { readonly planId: string; readonly planDigest: string }, context: string) => createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: context, confirmedAt: new Date().toISOString() });
  const pinned = async () => (await fileSha256(program()).catch(() => undefined)) === pin().binarySha256;
  const relay = async (): Promise<{ pairingState?: string | null; relay?: { endpoint?: string; pid?: number; running?: boolean } }> => {
    const { stdout } = await promisify(execFile)(program(), ["status", "--json"], { env: env(), timeout: 10_000, killSignal: "SIGKILL" });
    return JSON.parse(stdout) as { pairingState?: string };
  };
  const open = (browser: string, url: string): void => {
    const entry = known.find(([name]) => name === browser);
    const exe = entry && programOf(entry[1]);
    if (entry === undefined || exe === undefined) return;
    const held = pair;
    spawn(exe, [`--user-data-dir=${userData(entry[2])}`, url], { detached: true, stdio: "ignore" }).on("error", () => { if (held) delete held.opened; }).unref();
  };
  // One `browse pair` at a time: it starts the relay, mints a code and waits for the browser.
  const pairing = (id: string, generation: number): Pairing => {
    if (pair !== undefined) return pair;
    const child = spawn(program(), ["pair", "--wait-seconds", "600"], { env: env(), stdio: ["ignore", "pipe", "ignore"] });
    const held: Pairing = { child, id, generation };
    let tail = "";
    child.stdout?.on("data", (bytes: Buffer) => {
      const text = tail + bytes.toString();
      const found = /Pairing code: ([A-Z0-9]{4})-([A-Z0-9]{4})/.exec(text);
      if (found) held.code = `${found[1]}${found[2]}`;
      tail = text.slice(-32);
    });
    child.on("exit", () => { if (pair === held) pair = undefined; });
    child.on("error", () => { if (!child.pid && pair === held) pair = undefined; });
    return (pair = held);
  };
  const stopPairing = async () => {
    reconnecting = undefined;
    const child = pair?.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve, reject) => {
      const force = setTimeout(() => child.kill("SIGKILL"), 1_000);
      const limit = setTimeout(() => reject(new Error("browser_pair_still_running")), 3_000);
      child.once("close", () => { clearTimeout(force); clearTimeout(limit); resolve(); });
      child.kill();
    });
  };
  const unavailable = (browsers: string[], browser: string | undefined, reason: string, cause: string, fix: string, state: BrowserStateV1 = "unavailable"): Shown => ({ schema: "BrowserSetupStatusV1", state, browsers, ...(browser === undefined ? {} : { browser }), problem: { reason, cause, fix } });
  const removalFailed = (browser?: string) => unavailable(names(), browser, "Browser removal did not finish", "Connect could not confirm that Browser disconnected and stopped", "Choose Remove again");

  const fetchProgram = (): Promise<void> => fetchPinnedProgram(pin(), BROWSE_PIN.binary, root(), program());
  const undoRegistration = async (record: SetupRecord | undefined) => {
    const folder = join(userData(known[0][2]), "External Extensions");
    const file = join(folder, `${BROWSE_PIN.extensionId}.json`);
    for (const path of record?.files ?? []) {
      if (path !== file && !(path.startsWith(`${file}.`) && /^[0-9a-f-]{36}\.tmp$/.test(path.slice(file.length + 1)))) continue;
      try {
        const id = await fileId(path);
        if (id && (record?.registrationId === undefined ? path === file : record.registrationId === id) && await readFile(path, "utf8") === registration) await rm(path);
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    // Folders Connect made, deepest first, only while nothing else is in them.
    for (let at = folder; at !== homedir() && at !== dirname(at) && record?.folders.includes(at); at = dirname(at)) await rmdir(at).catch(() => undefined);
  };
  const finishCleanup = async (record: SetupRecord) => {
    if (await readAt(recordPath())) throw new Error("browser_connection_changed");
    const current = await connection(record);
    if (!current.known || current.id !== undefined) throw new Error("browser_connection_changed");
    await rm(root(), { recursive: true, force: true });
    await rm(cleanupPath());
  };
  const teardown = async (record: SetupRecord | undefined) => {
    await stopPairing();
    const before = await connection(record);
    if (!before.known || before.id !== undefined) throw new Error("browser_connection_changed");
    const token = await readFile(join(root(), "home", "relay-token"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (token !== undefined || record !== undefined) {
      if (!(await pinned())) throw new Error("browser_program_changed");
      const running = (await relay()).relay;
      if (running?.running !== false) {
        const { endpoint, pid } = running ?? {};
        if (!token?.trim() || running?.running !== true || relayPort(endpoint) === undefined || pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("browser_relay_unknown");
        await sendLoopback(`${endpoint}/shutdown`, { authorization: `Bearer ${token.trim()}` }, "", AbortSignal.timeout(5_000)).catch(() => undefined);
        // A shutdown reply can race the relay's exit. Keep the setup record until the process is gone.
        for (let tries = 0; tries < 50 && alive(pid); tries += 1) await new Promise((done) => setTimeout(done, 100));
        if (alive(pid) || !(await pinned()) || (await relay()).relay?.running !== false) throw new Error("browser_relay_still_running");
      }
    }
    const last = await connection(record);
    if (!last.known || last.id !== undefined) throw new Error("browser_connection_changed");
    await undoRegistration(record);
    if (!record) return rm(root(), { recursive: true, force: true });
    await rename(recordPath(), cleanupPath());
    await finishCleanup({ ...record, removing: true });
  };

  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; } };
  const status = async (problem?: Shown): Promise<BrowserStatusV1> => {
    const { checked, ...shown } = problem === undefined ? await check() : { ...problem, checked: undefined };
    const record = await readRecord();
    const current = record === undefined ? undefined : await connection(record).catch(() => undefined);
    const id = current?.id;
    const stale = checked && (closing || !current?.active || current.id !== checked.id || current.generation !== checked.generation || current.revision !== checked.revision);
    if (stale) await stopPairing();
    const display = stale ? unavailable(names(), record?.browser, "Browser is unavailable", "Connect could not confirm an active Browser connection", "Check the connection, then try again") : shown;
    const canRecheck = current?.recheck && !record?.removing && !record?.refused;
    return { ...display, setUp: record !== undefined, paired: record?.paired === true, ...(id === undefined ? {} : { connectionId: id }), ...(canRecheck ? { canRecheck: true as const } : {}), ...(record?.removing ? { removing: true as const } : {}) };
  };
  type Probed = Shown & { readonly checked?: Awaited<ReturnType<typeof connection>> };
  const check = async (): Promise<Probed> => {
    // ponytail: setup finds browsers, their data folders and the extension file the macOS way; Windows needs registry entries instead.
    if (process.platform === "win32") return unavailable([], undefined, "Browser is not on Windows yet", "Connect sets up Browser on macOS for now", "Use Browser from Connect on a Mac");
    const browsers = names();
    const record = await readRecord();
    if (record === undefined && failure !== undefined) return failure;
    if (record === undefined && (process.platform !== "darwin" || BROWSE_PIN.file === undefined)) return unavailable(browsers, undefined, "Browser needs a Mac for now", "Connect sets up Browser in Google Chrome on an Apple silicon Mac", "Use Browser from Connect on a Mac");
    if (record === undefined) return browsers.length === 0
      ? unavailable(browsers, undefined, "No browser to set up", "Connect sets up Browser in Google Chrome", "Install Google Chrome, then choose Set up")
      : { schema: "BrowserSetupStatusV1", state: "not_set_up", browsers };
    const { browser } = record;
    const inactive = async () => { await stopPairing(); return unavailable(browsers, browser, "Browser is unavailable", "Connect could not confirm an active Browser connection", "Check the connection, then try again"); };
    const held = await connection(record).catch(() => undefined);
    if (record.removing) { await stopPairing(); return removalFailed(browser); }
    // Removed from its own sheet: undo what setup wrote.
    if (held?.known && held.id === undefined) {
      const removing = { ...record, removing: true };
      try { await save(removing); await teardown(removing); } catch { return removalFailed(browser); }
      return check();
    }
    if (!held?.active || !held.id || held.generation === undefined) return inactive();
    if (!record.owner) {
      record.owner = { id: held.id, generation: held.generation };
      await save(record);
    }
    if (pair && (pair.id !== held.id || pair.generation !== held.generation)) return inactive();
    const refused = () => unavailable(browsers, browser, "Browser pairing stopped", "This setup no longer has permission to pair", "Remove, then Set up again");
    if (record.refused) { await stopPairing(); return refused(); }
    if (!(await pinned())) { await stopPairing(); return unavailable(browsers, browser, "The browser program changed", "Its checksum does not match the pinned release", "Restore the original Browse program, then check the connection"); }
    if (!browsers.includes(browser)) { await stopPairing(); return unavailable(browsers, browser, `${browser} is not on this Mac`, "Its app was moved or deleted", `Install ${browser} again`); }
    const seen = await relay().catch(() => undefined);
    const state = seen?.pairingState;
    const shown = (next: BrowserStateV1): Probed => ({ schema: "BrowserSetupStatusV1", state: next, browsers, browser, checked: held });
    // A refusal ends this setup, even if the next poll sees an unpaired or sleeping relay.
    if (state === "refused" || (record.paired && state === "unpaired")) {
      try { await save({ ...record, refused: true }); } finally { await stopPairing(); }
      return refused();
    }
    // The connection may have changed on its own sheet during the relay probe.
    if (!(await pinned())) return inactive();
    const current = await connection(record).catch(() => undefined);
    if (closing || !current?.active || current.id !== held.id || current.generation !== held.generation || current.revision !== held.revision) return inactive();
    if (state === "incompatible") {
      await stopPairing();
      return unavailable(browsers, browser, "The extension does not match", "The extension and the program are different versions", `Update extensions in ${browser}, then wait`);
    }
    const knownState = state === "unpaired" || state === "paired-offline" || state === "not-seen";
    if (typeof seen?.relay?.running !== "boolean" || (seen.relay.running
      ? relayPort(seen.relay.endpoint) === undefined || (!knownState && state !== "connected")
      : !knownState && state != null)) {
      await stopPairing();
      return unavailable(browsers, browser, "Browser is unavailable", "Connect could not verify the local relay", "Check the connection, then try again");
    }
    if (state === "connected" && seen.relay.running) {
      await stopPairing();
      if (record.paired !== true) await save({ ...record, paired: true });
      return shown("connected");
    }
    // A sleeping relay wakes on demand. Give a newly running relay its own reconnect
    // window, even if the extension spent longer than that asleep.
    if (record.paired === true) {
      if (reconnecting?.running !== seen.relay.running) reconnecting = { running: seen.relay.running, since: Date.now() };
      if (Date.now() - reconnecting.since < graceMs) return shown("connected");
      if (!seen.relay.running) return unavailable(browsers, browser, "Browser is asleep", "The local relay has stopped", "The next Browser call starts it again", "offline");
    }
    if (state === "paired-offline") {
      if (pair) await stopPairing();
      return unavailable(browsers, browser, `${browser} is closed`, "The extension connects while the browser is open", `Open ${browser}`, "offline");
    }
    if (record.paired) return unavailable(browsers, browser, "Browser is offline", "The extension has not reconnected", `Open ${browser}`, "offline");
    const readyToPair = state === "unpaired" && seen?.relay?.running === true;
    const port = readyToPair ? relayPort(seen?.relay?.endpoint) : undefined;
    const waiting = pairing(held.id, held.generation);
    if (port !== undefined && waiting.code !== undefined && waiting.opened !== waiting.code) {
      open(browser, `chrome-extension://${BROWSE_PIN.extensionId}/welcome.html#code=${waiting.code}${port === "19988" ? "" : `&port=${port}`}`);
      waiting.opened = waiting.code;
    }
    return shown(state === "unpaired" ? "pairing" : state === "not-seen" ? "enable" : "setting_up");
  };

  return {
    close: async () => { closing = true; await stopPairing(); await queue; },
    status: () => serial(() => status()),
    setup: (browser, context) => serial(async () => {
      const entry = installed().find(([name]) => name === browser);
      if (entry === undefined) return status();
      failure = undefined;
      const previous = await readRecord();
      if (previous) return status();
      const record: SetupRecord = { browser, files: [], folders: [] };
      let staged = false;
      try {
        const before = await connection();
        if (before.id !== undefined || !before.known) throw new Error("browser_connection_unknown");
        await fetchProgram();
        await mkdir(env().OPENCODE_BROWSER_FILE_ROOTS, { recursive: true, mode: 0o700 });
        const held = await connection();
        if (held.id !== undefined || !held.known) throw new Error("browser_connection_unknown");
        const credential = JSON.stringify({ OPENCODE_BROWSER_HOME: env().OPENCODE_BROWSER_HOME, OPENCODE_BROWSER_FILE_ROOTS: env().OPENCODE_BROWSER_FILE_ROOTS, OPENCODE_BROWSER_TOOLS: "plain", OPENCODE_BROWSER_AUTO_UPDATE: "off" });
        const plan = await connections.prepare({ kind: "add_tool_source", authorityId: "local", protocol: "mcp", source: source(), label, credential: { kind: "api_key", value: credential } }, undefined);
        if (plan.status !== "ready") throw new Error(plan.reason);
        // A crash or failed registration must leave a removable setup, never an orphan source.
        record.planId = plan.planId;
        await save({ ...record, removing: true });
        staged = true;
        const applied = await connections.apply(plan.planId, confirm(plan, context));
        if (applied.status !== "applied") throw new Error(applied.status);
        const added = await connection(record);
        if (!added.active || !added.id || added.generation === undefined) throw new Error("browser_connection_unknown");
        record.owner = { id: added.id, generation: added.generation };
        // Ask the browser to install the store extension at its next start. It arrives turned off until the person enables it.
        const folder = join(userData(entry[2]), "External Extensions");
        const file = join(folder, `${BROWSE_PIN.extensionId}.json`);
        if (!existsSync(file)) {
          const made = await mkdir(folder, { recursive: true });
          for (let at = folder; made !== undefined && at.length >= made.length; at = dirname(at)) record.folders.push(at);
          // Publish only a complete file, without replacing a concurrent install. Record
          // ownership before publication so a crash at link() is removable on restart.
          const temp = `${file}.${randomUUID()}.tmp`;
          await writeFile(temp, registration, { flag: "wx", mode: 0o600 });
          try {
            const id = await fileId(temp);
            if (!id) throw new Error("browser_registration_changed");
            record.registrationId = id;
            record.files.push(file, temp);
            await save({ ...record, removing: true });
            await link(temp, file);
          } finally { await rm(temp, { force: true }); }
          record.files.pop();
        }
        await save({ ...record, browser });
      } catch (error) {
        const held = await connection().catch(() => undefined);
        if (staged) {
          // A registration is ours only after an exclusive write. Preserve any pre-existing file.
          await save({ ...record, removing: true }).catch(() => undoRegistration(record));
          if (!held?.known || held.id !== undefined) return status(removalFailed(browser));
          try { await teardown(record); } catch { return status(removalFailed(browser)); }
        } else if (held?.known && held.id === undefined) await rm(root(), { recursive: true, force: true });
        const cause = error instanceof Error && error.message === "checksum_mismatch" ? "The download does not match the pinned release" : "The release server or the connection did not answer";
        failure = unavailable(names(), browser, "Set up did not finish", cause, "Choose Set up again later");
        return status(failure);
      }
      return status();
    }),
    openStore: () => serial(async () => {
      const record = await readRecord();
      if (record && !record.removing && !record.refused && !record.paired && (await connection(record).catch(() => undefined))?.active && !closing) open(record.browser, `https://chromewebstore.google.com/detail/${BROWSE_PIN.extensionId}`);
      return status();
    }),
    remove: (context, expected) => serial(async () => {
      failure = undefined;
      const record = await readRecord();
      try {
        // A stale sheet must not mark a later installation for removal. An empty
        // CLI input still means the current installation; null means cleanup only.
        if (expected !== undefined) {
          if (!record) return status();
          const owner = record.owner?.id ?? (record.planId ? recovery.byPlan(record.planId)?.connectionId : undefined);
          const current = await connection(record);
          if (expected === null ? !current.known || current.id !== undefined : (owner ?? current.id) !== expected) {
            return status(unavailable(names(), record.browser, "Browser changed", "This is a different connection", "Check Browser before removing it"));
          }
        }
        const cleanup = await readAt(cleanupPath());
        if (cleanup) {
          if (!cleanup.removing) throw new Error("browser_cleanup_unknown");
          await finishCleanup(cleanup);
          return status();
        }
        try {
          if (record) {
            if (!record.owner && !record.planId) {
              // Preserve the original creation boundary before replacing the legacy file.
              const current = await connection(record);
              if (current.id && current.generation !== undefined) record.owner = { id: current.id, generation: current.generation };
              else if (!current.known) throw new Error("browser_connection_unknown");
            }
            await save({ ...record, removing: true });
          }
        }
        finally { await stopPairing(); }
        const removing = record && { ...record, removing: true };
        const { id, known, revision, generation } = await connection(removing);
        if (expected !== undefined && id !== undefined && id !== expected) throw new Error("browser_connection_changed");
        if (id === undefined ? !known : !record) throw new Error("browser_connection_unknown");
        if (id !== undefined) {
          const plan = await connections.prepare({ kind: "disconnect", authorityId: "local", connectionId: id }, undefined);
          if (plan.status !== "ready") throw new Error(plan.reason);
          const latest = await connection(removing);
          if (latest.id !== id || latest.generation !== generation || latest.revision !== revision) throw new Error("browser_connection_changed");
          const applied = await connections.apply(plan.planId, confirm(plan, context));
          if (applied.status !== "applied") throw new Error(applied.status);
        }
        await teardown(removing);
      } catch {
        return status(removalFailed(record?.browser));
      }
      return status();
    }),
  };
};
