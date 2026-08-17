import { isSea } from "node:sea";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { isConnectDatabase } from "../../../packages/connect/src/internal/persistence/owner-database.js";
import { ownerLockIsHeld, ownerLockPath } from "../../../packages/connect/src/internal/lifecycle/owner-lock.js";
import { requestBrowserTicket, requestStatus, controlSocketPath } from "../../../packages/connect/src/internal/control/control-client.js";
import { runOwnedCommand } from "../../../scripts/bounded-io.mjs";

const productionLaunchAgentLabel = "com.enclavis.connect.connectd";
const launchAgentLabel = (() => {
  const candidate = process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL;
  if (!candidate) return productionLaunchAgentLabel;
  if (!/^com\.enclavis\.connect\.test\.[a-z0-9-]+$/.test(candidate)) throw new Error("test launch label must be com.enclavis.connect.test.<suffix>");
  return candidate;
})();
const ownershipMarkerName = ".connect-owner";
const ownershipMarker = "Enclavis Connect owned data directory v1\n";
const dataDirectory = (): string => process.env.ENCLAVIS_CONNECT_DATA_DIR ?? join(homedir(), "Library", "Application Support", "Enclavis Connect");
const socketPath = (): string => process.env.ENCLAVIS_CONNECT_SOCKET ?? join(dataDirectory(), "connectd.sock");
const launchAgentPath = (): string => join(homedir(), "Library", "LaunchAgents", `${launchAgentLabel}.plist`);
const launchDomain = (): string => `gui/${process.getuid?.() ?? ""}`;
const sidecarPath = (): string => {
  if (process.env.ENCLAVIS_CONNECT_SIDECAR) return process.env.ENCLAVIS_CONNECT_SIDECAR;
  if (isSea()) return process.execPath;
  throw new Error("packaged connectd lifecycle requires ENCLAVIS_CONNECT_SIDECAR outside a Node SEA");
};
const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const lockPath = () => ownerLockPath(dataDirectory());
const markerPath = () => join(dataDirectory(), ownershipMarkerName);
const runtimeVersion = (): string => process.env.ENCLAVIS_CONNECT_RUNTIME_VERSION ?? "0.1.0-c0.0";
const runtimeDirectory = () => join(dataDirectory(), "runtime", runtimeVersion());
const installedSidecarPath = () => join(runtimeDirectory(), "connectd-macos-arm64");
const runtimeManifestPath = () => join(runtimeDirectory(), "runtime-manifest.json");
// Short-lived installer serialization only; daemon ownership remains the
// lifetime BEGIN EXCLUSIVE lease in connectd-owner.sqlite.
const lifecycleLockPath = () => join(dataDirectory(), "connectd-lifecycle.sqlite");
const ownershipClaimName = (pid: number): string => `${ownershipMarkerName}.tmp-${pid}`;
const isOwnershipClaimName = (name: string): boolean => /^\.connect-owner\.tmp-\d+$/.test(name);
const ownedStatePaths = (directoryEntries: readonly string[] = []): readonly string[] => {
  const data = dataDirectory();
  return [
    markerPath(),
    ...directoryEntries.filter(isOwnershipClaimName).map((entry) => join(data, entry)),
    join(data, "connect.sqlite"),
    join(data, "connect.sqlite-wal"),
    join(data, "connect.sqlite-shm"),
    join(data, "connect.sqlite-journal"),
    socketPath(),
    lockPath(),
    lifecycleLockPath(),
    join(data, "connectd-lifecycle.sqlite-wal"),
    join(data, "connectd-lifecycle.sqlite-shm"),
    join(data, "connectd-lifecycle.sqlite-journal"),
    join(data, "connectd-owner.sqlite-wal"),
    join(data, "connectd-owner.sqlite-shm"),
    join(data, "connectd-owner.sqlite-journal"),
    installedSidecarPath(),
    runtimeManifestPath(),
    join(data, "connectd.log"),
    join(data, "connectd.error.log"),
  ];
};

const assertNarrowDataDirectory = (): string => {
  const path = normalize(dataDirectory());
  if (!isAbsolute(path)) throw new Error("Connect data directory must be absolute");
  const broad = new Set([normalize("/"), normalize(homedir()), normalize(join(homedir(), "Library")), normalize(join(homedir(), "Library", "Application Support")), normalize("/tmp")]);
  if (broad.has(path)) throw new Error(`refusing broad Connect data directory ${path}`);
  return path;
};

const ensureOwnedDataDirectory = (): void => {
  const path = assertNarrowDataDirectory();
  if (existsSync(path) && !lstatSync(path).isDirectory()) throw new Error(`Connect data path is not a directory: ${path}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const marker = markerPath();
  if (existsSync(marker)) {
    if (readFileSync(marker, "utf8") !== ownershipMarker) throw new Error(`Connect data directory marker is invalid: ${marker}`);
    return;
  }
  const entries = readdirSync(path);
  const ownedPaths = new Set(ownedStatePaths(entries));
  // Finder metadata is harmless but not Connect-owned, so tolerate only this exact entry.
  const foreignEntries = entries.filter((entry) => entry !== ".DS_Store" && !ownedPaths.has(join(path, entry)));
  if (foreignEntries.length !== 0) throw new Error(`refusing unowned non-empty Connect data directory: ${path}`);
  const temporary = join(path, ownershipClaimName(process.pid));
  writeFileSync(temporary, ownershipMarker, { mode: 0o600, flag: "wx" });
  try {
    try { linkSync(temporary, marker); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally {
    try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (!existsSync(marker) || readFileSync(marker, "utf8") !== ownershipMarker) throw new Error(`Connect data directory marker is invalid: ${marker}`);
};

const launchctl = async (args: readonly string[], allowFailure = false): Promise<string> => {
  try { return await runOwnedCommand("launchctl", [...args], { encoding: "utf8", timeoutMs: 5_000, gracefulMs: 500, hardMs: 500, stdio: ["ignore", "pipe", allowFailure ? "pipe" : "inherit"], label: `daemon lifecycle launchctl ${args.join(" ")}` }); }
  catch (error) { if (allowFailure) return ""; throw error; }
};
const loaded = async (): Promise<boolean> => (await launchctl(["print", `${launchDomain()}/${launchAgentLabel}`], true)).length > 0;
export const launchAgentPlist = (): string => {
  const data = dataDirectory();
  const installed = installedSidecarPath();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${launchAgentLabel}</string>
<key>ProgramArguments</key><array><string>${xml(installed)}</string></array>
<key>EnvironmentVariables</key><dict><key>ENCLAVIS_CONNECT_SIDECAR</key><string>${xml(installed)}</string><key>ENCLAVIS_CONNECT_RUNTIME_VERSION</key><string>${xml(runtimeVersion())}</string><key>ENCLAVIS_CONNECT_DATA_DIR</key><string>${xml(data)}</string><key>ENCLAVIS_CONNECT_SOCKET</key><string>${xml(socketPath())}</string><key>HOME</key><string>${xml(homedir())}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>1</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${xml(join(data, "connectd.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(data, "connectd.error.log"))}</string>
</dict></plist>
`;
};

const fileSha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const installStableSidecar = async (source: string): Promise<boolean> => {
  const destination = installedSidecarPath();
  mkdirSync(runtimeDirectory(), { recursive: true, mode: 0o700 });
  if (existsSync(destination) && lstatSync(destination).isFile() && fileSha(destination) === fileSha(source)) {
    if (!existsSync(runtimeManifestPath())) writeFileSync(runtimeManifestPath(), `${JSON.stringify({ schema: "ConnectRuntimeIdentityV1", version: runtimeVersion(), sha256: fileSha(destination) })}\n`, { mode: 0o600 });
    return false;
  }
  const temporary = `${destination}.tmp-${process.pid}`;
  // Preserve the signed source mode byte-for-byte; never chmod a signed
  // resource during lifecycle installation.
  await runOwnedCommand("cp", ["-p", source, temporary], { timeoutMs: 30_000, label: "daemon lifecycle sidecar copy", stdio: "ignore" });
  renameSync(temporary, destination);
  writeFileSync(runtimeManifestPath(), `${JSON.stringify({ schema: "ConnectRuntimeIdentityV1", version: runtimeVersion(), sha256: fileSha(destination) })}\n`, { mode: 0o600 });
  return true;
};

const writeValidatedPlist = async (path: string, content: string): Promise<void> => {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  try {
    await runOwnedCommand("plutil", ["-lint", temporary], { timeoutMs: 5_000, label: "daemon lifecycle plist validation", stdio: "ignore" });
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
};

const waitForSettlement = async (timeout = 5_000, requireUnloaded = true): Promise<void> => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if ((!requireUnloaded || !(await loaded())) && !existsSync(socketPath()) && !ownerLockIsHeld(dataDirectory())) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if ((!requireUnloaded || !(await loaded())) && existsSync(socketPath()) && !ownerLockIsHeld(dataDirectory())) {
    try { unlinkSync(socketPath()); } catch {}
  }
  if ((!requireUnloaded || !(await loaded())) && !existsSync(socketPath()) && !ownerLockIsHeld(dataDirectory())) return;
  throw new Error("timed out waiting for connectd launch, socket and owner lock settlement");
};
const waitForLoaded = async (timeout = 5_000): Promise<void> => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await loaded()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for connectd LaunchAgent bootstrap");
};
const waitForSocket = async (timeout = 5_000): Promise<void> => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      await requestStatus(socketPath(), Math.max(1, Math.min(2_000, deadline - Date.now())));
      return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for connectd control socket");
};

const withLifecycleLock = async <T>(operation: () => Promise<T>): Promise<T> => {
  assertNarrowDataDirectory();
  const path = lifecycleLockPath(); mkdirSync(dataDirectory(), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 5_000; let database: DatabaseSync | undefined;
  while (Date.now() < deadline) {
    try { database = new DatabaseSync(path); chmodSync(path, 0o600); database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); break; }
    catch (error) {
      database?.close(); database = undefined;
      if (!/SQLITE_BUSY|database is locked/i.test(error instanceof Error ? error.message : String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  if (!database) throw new Error("timed out acquiring the Connect lifecycle serialization lease");
  try { return await operation(); } finally { try { database.exec("ROLLBACK"); } finally { database.close(); } }
};

const install = async (): Promise<void> => {
  ensureOwnedDataDirectory();
  const sidecar = sidecarPath();
  if (!existsSync(sidecar)) throw new Error(`packaged connectd sidecar is missing at ${sidecar}`);
  if (!lstatSync(sidecar).isFile()) throw new Error(`packaged connectd sidecar is not a file at ${sidecar}`);
  const sidecarChanged = await installStableSidecar(sidecar);
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true, mode: 0o700 });
  const desired = launchAgentPlist();
  const current = existsSync(launchAgentPath()) ? readFileSync(launchAgentPath(), "utf8") : undefined;
  const changed = sidecarChanged || current !== desired;
  if (!changed) {
    if (!(await loaded())) {
      await launchctl(["bootstrap", launchDomain(), launchAgentPath()]);
      await waitForLoaded();
    }
    await waitForSocket();
    return;
  }
  if (changed && await loaded()) {
    // Remove KeepAlive's desired registration before unloading the old
    // sidecar. Otherwise launchd can re-adopt the old executable between
    // bootout and bootstrap of the replacement plist.
    if (existsSync(launchAgentPath())) unlinkSync(launchAgentPath());
    await launchctl(["kill", "SIGTERM", `${launchDomain()}/${launchAgentLabel}`], true);
    await launchctl(["bootout", `${launchDomain()}/${launchAgentLabel}`], true);
    await waitForSettlement(15_000);
  }
  await writeValidatedPlist(launchAgentPath(), desired);
  if (!(await loaded())) {
    await launchctl(["bootstrap", launchDomain(), launchAgentPath()]);
    await waitForLoaded();
  }
  await waitForSocket();
};

const start = async (): Promise<void> => {
  await install();
  try {
    await requestStatus(socketPath());
    return;
  } catch {}
  if (await loaded()) {
    await launchctl(["kickstart", "-k", `${launchDomain()}/${launchAgentLabel}`]);
    await waitForSocket();
    return;
  }
  await launchctl(["bootstrap", launchDomain(), launchAgentPath()]);
  await waitForLoaded();
  await waitForSocket();
};

const openBrowser = async (): Promise<void> => {
  await install();
  const { origin, ticket } = await requestBrowserTicket(controlSocketPath());
  const url = `${origin}/#ticket=${ticket}`;
  if (process.env.ENCLAVIS_CONNECT_NO_BROWSER !== "1") await runOwnedCommand("open", [url], { timeoutMs: 15_000, label: "daemon lifecycle open browser", stdio: "ignore" });
  process.stdout.write(`${url}\n`);
};

const stop = async (): Promise<void> => {
  if (await loaded()) {
    await launchctl(["kill", "SIGTERM", `${launchDomain()}/${launchAgentLabel}`], true);
    await launchctl(["bootout", `${launchDomain()}/${launchAgentLabel}`], true);
  }
  await waitForSettlement(15_000, true);
};

const uninstall = async (removeState: boolean): Promise<void> => {
  await stop();
  // Remove the desired KeepAlive registration before waiting; otherwise
  // launchd may immediately re-adopt the process while it is settling.
  if (existsSync(launchAgentPath())) unlinkSync(launchAgentPath());
  let settlementError: unknown;
  try { await waitForSettlement(15_000, true); } catch (error) { settlementError = error; }
  // Uninstall owns the registration independently of database validity. A
  // corrupt/missing DB must not strand a LaunchAgent even when the failed
  // process leaves a bounded stale owner record behind.
  if (settlementError) throw settlementError;
  if (removeState) {
    assertNarrowDataDirectory();
    const data = dataDirectory();
    if (!existsSync(data)) return;
    const database = join(data, "connect.sqlite");
    const owned = existsSync(markerPath()) && readFileSync(markerPath(), "utf8") === ownershipMarker;
    const validDatabase = !existsSync(database) || isConnectDatabase(database);
    if (!owned || !validDatabase) throw new Error("Connect service removed, but state removal refused: ownership marker and valid Connect database are required");
    // The marker is the authority for a retry, so it is deliberately deleted
    // last. A failed exact-path deletion leaves the marker and permits a safe
    // retry without ever broad-recursing through user data.
    for (const path of ownedStatePaths(readdirSync(data)).filter((path) => path !== markerPath() && path !== lifecycleLockPath())) {
      try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    try { unlinkSync(markerPath()); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { rmdirSync(runtimeDirectory()); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error; }
    try { rmdirSync(join(data, "runtime")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error; }
    if (existsSync(data) && readdirSync(data).length === 0) rmdirSync(data);
  }
};

/** The only host lifecycle interface. */
export const runLifecycleCommand = async (args: readonly string[]): Promise<boolean> => {
  if (args[0] !== "lifecycle") return false;
  const command = args[1] ?? "status";
  if (command === "install") { ensureOwnedDataDirectory(); await withLifecycleLock(install); }
  else if (command === "start") { ensureOwnedDataDirectory(); await withLifecycleLock(start); }
  else if (command === "open") { ensureOwnedDataDirectory(); await withLifecycleLock(openBrowser); }
  else if (command === "stop") { if (existsSync(dataDirectory())) await withLifecycleLock(stop); else await stop(); }
  else if (command === "uninstall") {
    const remove = args.includes("--remove");
    const preserve = args.includes("--preserve");
    if (remove === preserve) throw new Error("usage: connectd lifecycle uninstall --preserve | --remove");
    if (existsSync(dataDirectory())) await withLifecycleLock(() => uninstall(remove)); else await uninstall(remove);
    if (remove) for (const path of [lifecycleLockPath(), `${lifecycleLockPath()}-wal`, `${lifecycleLockPath()}-shm`, `${lifecycleLockPath()}-journal`]) {
      try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    if (remove && existsSync(dataDirectory()) && readdirSync(dataDirectory()).length === 0) rmdirSync(dataDirectory());
  } else if (command === "status") {
    process.stdout.write(`${JSON.stringify({ installed: existsSync(launchAgentPath()), running: await loaded(), sidecar: sidecarPath(), dataDirectory: dataDirectory() })}\n`);
  } else throw new Error("usage: connectd lifecycle open | install | start | stop | uninstall --preserve|--remove | status");
  return true;
};
