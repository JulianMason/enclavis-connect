import { spawn, execFile, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { Connections } from "../../connections/index.js";
import type { BrowserStateV1, BrowserStatusV1 } from "../../contracts/browser-setup.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { listToolConnections, replaceToolConnectionSource } from "../persistence/tool-connection-store.js";
import { BROWSE_PIN } from "../upstream/browse-pin.js";
import { sendLoopback } from "../upstream/http-request.js";
import { fetchPinnedProgram } from "../upstream/pinned-program.js";
import { previousPrograms } from "../upstream/previous-pins.js";
import { fileSha256, stdioSource } from "../upstream/stdio-source.js";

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
  status(): Promise<BrowserStatusV1>;
  setup(browser: string, confirmationContext: string): Promise<BrowserStatusV1>;
  openStore(): Promise<BrowserStatusV1>;
  remove(confirmationContext: string): Promise<BrowserStatusV1>;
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

type Shown = Omit<BrowserStatusV1, "setUp" | "paired" | "connectionId">;
interface Pairing { readonly child: ChildProcess; code?: string; opened?: string }
interface SetupRecord { readonly browser: string; readonly files: string[]; readonly folders: string[]; readonly paired?: boolean }

export const createBrowserSetup = (connections: Connections, database: DatabaseSync): BrowserSetup => {
  const root = () => join(dataDirectory(), "browser");
  const program = () => join(root(), "browse");
  const recordPath = () => join(root(), "setup.json");
  const env = () => ({ PATH: "/usr/bin:/bin", HOME: homedir(), OPENCODE_BROWSER_HOME: join(root(), "home"), OPENCODE_BROWSER_FILE_ROOTS: join(root(), "files"), OPENCODE_BROWSER_TOOLS: "plain", OPENCODE_BROWSER_AUTO_UPDATE: "off" });
  const sourceOf = (sha256: string) => stdioSource({ command: program(), args: ["mcp"], sha256 });
  const source = () => sourceOf(pin().binarySha256);
  const earlier = () => listToolConnections(database).find((item) => previousPrograms("OpenCode Browse").some((sha256) => item.source === sourceOf(sha256)));
  let busy = false;
  let failure: Shown | undefined;
  let pair: Pairing | undefined;
  let since: number | undefined;

  const readRecord = async (): Promise<SetupRecord | undefined> => JSON.parse(await readFile(recordPath(), "utf8").catch(() => "null")) as SetupRecord | undefined ?? undefined;
  // A degraded snapshot may leave sources out, so it never counts as removed.
  const connection = async () => { const snapshot = await connections.snapshot({ authorityId: "local" }); return { known: snapshot.status !== "degraded", id: snapshot.toolSources.find((item) => item.detail?.source === source())?.connectionId }; };
  const connectionId = async () => (await connection()).id;
  const confirm = (plan: { readonly planId: string; readonly planDigest: string }, context: string) => createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: context, confirmedAt: new Date().toISOString() });
  const relay = async (): Promise<{ pairingState?: string; relay?: { endpoint?: string; pid?: number; running?: boolean } }> => {
    const { stdout } = await promisify(execFile)(program(), ["status", "--json"], { env: env(), timeout: 10_000 });
    return JSON.parse(stdout) as { pairingState?: string };
  };
  const open = (browser: string, url: string): void => {
    const entry = known.find(([name]) => name === browser);
    const exe = entry && programOf(entry[1]);
    if (entry === undefined || exe === undefined) return;
    spawn(exe, [`--user-data-dir=${userData(entry[2])}`, url], { detached: true, stdio: "ignore" }).unref();
  };
  // One `browse pair` at a time: it starts the relay, mints a code and waits for the browser.
  const pairing = (): Pairing => {
    if (pair !== undefined) return pair;
    const child = spawn(program(), ["pair", "--wait-seconds", "600"], { env: env(), stdio: ["ignore", "pipe", "ignore"] });
    const held: Pairing = { child };
    child.stdout?.on("data", (bytes: Buffer) => { const found = /Pairing code: ([A-Z0-9]{4})-([A-Z0-9]{4})/.exec(bytes.toString()); if (found) held.code = `${found[1]}${found[2]}`; });
    child.on("exit", () => { if (pair === held) pair = undefined; });
    child.on("error", () => { if (pair === held) pair = undefined; });
    return (pair = held);
  };
  const stopPairing = () => { pair?.child.kill(); pair = undefined; since = undefined; };
  const unavailable = (browsers: string[], browser: string | undefined, reason: string, cause: string, fix: string, state: BrowserStateV1 = "unavailable"): Shown => ({ schema: "BrowserSetupStatusV1", state, browsers, ...(browser === undefined ? {} : { browser }), problem: { reason, cause, fix } });

  const fetchProgram = (): Promise<void> => fetchPinnedProgram(pin(), BROWSE_PIN.binary, root(), program());
  const undoFiles = async (record: SetupRecord | undefined) => {
    for (const file of record?.files ?? []) await rm(file, { force: true });
    // Folders Connect made, deepest first, only while nothing else is in them.
    for (const folder of record?.folders ?? []) await rmdir(folder).catch(() => undefined);
    await rm(root(), { recursive: true, force: true });
  };
  const stopRelay = async () => {
    stopPairing();
    const token = await readFile(join(root(), "home", "relay-token"), "utf8").catch(() => undefined);
    const running = token === undefined ? undefined : (await relay().catch(() => undefined))?.relay;
    const endpoint = running?.endpoint;
    if (token !== undefined && endpoint !== undefined && /^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)) await sendLoopback(`${endpoint}/shutdown`, { authorization: `Bearer ${token.trim()}` }, "").catch(() => undefined);
    // The relay writes its last log line and tabs file on the way out, so wait for it to exit before removing its folder.
    for (let tries = 0; running?.pid !== undefined && tries < 50 && alive(running.pid); tries += 1) await new Promise((done) => setTimeout(done, 100));
  };
  const teardown = async (record: SetupRecord | undefined) => { await stopRelay(); await undoFiles(record); };
  /*
   * A connection made with an earlier pin moves to this one in place, so its id,
   * pairing and files stay. Only a program on disk that is that earlier pin, or
   * this one, moves. Its relay stops first; the new program starts its own at
   * the next call. True when the connection moved.
   */
  const upgrade = async (): Promise<boolean> => {
    const old = earlier();
    const onDisk = await fileSha256(program()).catch(() => undefined);
    if (old === undefined || busy || (onDisk !== pin().binarySha256 && old.source !== sourceOf(onDisk ?? ""))) return false;
    busy = true;
    try {
      await stopRelay();
      await fetchProgram();
      const moved = replaceToolConnectionSource(database, old.connectionId, old.source, source(), new Date().toISOString());
      if (moved) await connections.recheck?.(old.connectionId).catch(() => undefined);
      return moved;
    } finally { busy = false; }
  };

  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const status = async (): Promise<BrowserStatusV1> => {
    const shown = await check();
    const record = await readRecord();
    const id = record === undefined ? undefined : await connectionId().catch(() => undefined);
    return { ...shown, setUp: record !== undefined, paired: record?.paired === true, ...(id === undefined ? {} : { connectionId: id }) };
  };
  const check = async (): Promise<Shown> => {
    // ponytail: setup finds browsers, their data folders and the extension file the macOS way; Windows needs registry entries instead.
    if (process.platform === "win32") return unavailable([], undefined, "Browser is not on Windows yet", "Connect sets up Browser on macOS for now", "Use Browser from Connect on a Mac");
    const browsers = names();
    if (busy) return { schema: "BrowserSetupStatusV1", state: "setting_up", browsers };
    const record = await readRecord();
    if (record === undefined && failure !== undefined) return failure;
    if (record === undefined && (process.platform !== "darwin" || BROWSE_PIN.file === undefined)) return unavailable(browsers, undefined, "Browser needs a Mac for now", "Connect sets up Browser in Google Chrome on an Apple silicon Mac", "Use Browser from Connect on a Mac");
    if (record === undefined) return browsers.length === 0
      ? unavailable(browsers, undefined, "No browser to set up", "Connect sets up Browser in Google Chrome", "Install Google Chrome, then choose Set up")
      : { schema: "BrowserSetupStatusV1", state: "not_set_up", browsers };
    const { browser } = record;
    const held = await connection();
    // Made with an earlier pin: moved in place. Removed from its own sheet: undo what setup wrote.
    if (held.known && held.id === undefined && earlier() !== undefined) {
      const moved = await upgrade().catch(() => undefined);
      if (moved === undefined) return unavailable(browsers, browser, "Browser did not update", "The release server did not answer", "Open this page again later");
      if (moved) return check();
    } else if (held.known && held.id === undefined) { await teardown(record); return check(); }
    if (await fileSha256(program()).catch(() => undefined) !== pin().binarySha256) return unavailable(browsers, browser, "The browser program changed", "Its checksum does not match the pinned release", "Remove, then Set up again");
    if (!browsers.includes(browser)) return unavailable(browsers, browser, `${browser} is not on this Mac`, "Its app was moved or deleted", `Install ${browser} again`);
    const seen = await relay().catch(() => undefined);
    const state = seen?.pairingState;
    const shown = (next: BrowserStateV1): Shown => ({ schema: "BrowserSetupStatusV1", state: next, browsers, browser });
    if (state === "connected") {
      stopPairing();
      if (record.paired !== true) await writeFile(recordPath(), JSON.stringify({ ...record, paired: true }));
      return shown("connected");
    }
    // Once paired, a sleeping relay starts again at the next call, and a new relay
    // is dialled back within the grace, so neither reads as a step to take.
    if (record.paired === true) {
      since ??= Date.now();
      if (seen?.relay?.running === false || Date.now() - since < graceMs) return shown("connected");
    }
    if (state === "paired-offline") return unavailable(browsers, browser, `${browser} is closed`, "The extension connects while the browser is open", `Open ${browser}`, "offline");
    if (state === "incompatible") return unavailable(browsers, browser, "The extension does not match", "The extension and the program are different versions", `Update extensions in ${browser}, then wait`);
    const waiting = pairing();
    if ((state === "unpaired" || state === "refused") && waiting.code !== undefined && waiting.opened !== waiting.code) {
      const port = /:(\d+)$/.exec(seen?.relay?.endpoint ?? "")?.[1];
      open(browser, `chrome-extension://${BROWSE_PIN.extensionId}/welcome.html#code=${waiting.code}${port === undefined || port === "19988" ? "" : `&port=${port}`}`);
      waiting.opened = waiting.code;
    }
    return shown(state === "unpaired" || state === "refused" ? "pairing" : state === "not-seen" ? "enable" : "setting_up");
  };

  void upgrade().catch(() => undefined);

  return {
    status,
    setup: async (browser, context) => {
      const entry = installed().find(([name]) => name === browser);
      if (entry === undefined || busy) return status();
      busy = true;
      failure = undefined;
      const record: SetupRecord = (await readRecord()) ?? { browser, files: [], folders: [] };
      try {
        await fetchProgram();
        await mkdir(env().OPENCODE_BROWSER_FILE_ROOTS, { recursive: true, mode: 0o700 });
        if (await connectionId() === undefined) {
          const credential = JSON.stringify({ OPENCODE_BROWSER_HOME: env().OPENCODE_BROWSER_HOME, OPENCODE_BROWSER_FILE_ROOTS: env().OPENCODE_BROWSER_FILE_ROOTS, OPENCODE_BROWSER_TOOLS: "plain", OPENCODE_BROWSER_AUTO_UPDATE: "off" });
          const plan = await connections.prepare({ kind: "add_tool_source", authorityId: "local", protocol: "mcp", source: source(), label, credential: { kind: "api_key", value: credential } }, undefined);
          if (plan.status !== "ready") throw new Error(plan.reason);
          const applied = await connections.apply(plan.planId, confirm(plan, context));
          if (applied.status !== "applied") throw new Error(applied.status);
        }
        // Ask the browser to install the store extension at its next start. It arrives turned off until the person enables it.
        const folder = join(userData(entry[2]), "External Extensions");
        const file = join(folder, `${BROWSE_PIN.extensionId}.json`);
        if (!existsSync(file)) {
          const made = await mkdir(folder, { recursive: true });
          for (let at = folder; made !== undefined && at.length >= made.length; at = dirname(at)) record.folders.push(at);
          await writeFile(file, JSON.stringify({ external_update_url: "https://clients2.google.com/service/update2/crx" }));
          record.files.push(file);
        }
        await writeFile(recordPath(), JSON.stringify({ ...record, browser }));
      } catch (error) {
        if (await connectionId().catch(() => undefined) === undefined) await rm(root(), { recursive: true, force: true });
        busy = false;
        const cause = error instanceof Error && error.message === "checksum_mismatch" ? "The download does not match the pinned release" : "The release server or the connection did not answer";
        failure = unavailable(names(), browser, "Set up did not finish", cause, "Choose Set up again later");
        return status();
      }
      busy = false;
      return status();
    },
    openStore: async () => {
      const record = await readRecord();
      if (record !== undefined) open(record.browser, `https://chromewebstore.google.com/detail/${BROWSE_PIN.extensionId}`);
      return status();
    },
    remove: async (context) => {
      busy = true;
      failure = undefined;
      try {
        const id = await connectionId();
        if (id !== undefined) {
          const plan = await connections.prepare({ kind: "disconnect", authorityId: "local", connectionId: id }, undefined);
          if (plan.status === "ready") await connections.apply(plan.planId, confirm(plan, context));
        }
        await teardown(await readRecord());
      } finally { busy = false; }
      return status();
    },
  };
};
