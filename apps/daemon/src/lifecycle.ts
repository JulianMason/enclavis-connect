import { getAsset, isSea } from "node:sea";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { databasePath, isConnectDatabase, dataDirectory, prepareOwnerDatabaseForPreservation } from "../../../packages/connect/src/internal/persistence/owner-database.js";
import { ownerLockIsHeld } from "../../../packages/connect/src/internal/lifecycle/owner-lock.js";
import { keptRuntimes, linkedRuntime, otherRuntime, releasedVersions, runtimeSidecarName, switchRefusal } from "../../../packages/connect/src/internal/lifecycle/runtime-versions.js";
import { latestSchemaVersion } from "../../../packages/connect/src/internal/persistence/migrations.js";
import { assertOwnedDataDirectory, connectDataLifecycleLockPath, connectDataMarkerPath, ensureOwnedDataDirectory, inspectConnectDataDirectory, isConnectOwnedDataEntry, listExistingConnectOwnedDataPaths, ownershipMarker } from "../../../packages/connect/src/internal/lifecycle/data-directory.js";
import { requestBrowserReceipt, requestBrowserTicket, requestStatus, controlSocketPath } from "../../../packages/connect/src/internal/control/control-client.js";
import { runOwnedCommand } from "../../../scripts/bounded-io.mjs";
import { normalizeEnclavisDeployment } from "../../../packages/connect/src/internal/adapters/enclavis/deployment.js";
import { diagnoseService } from "./diagnose.js";
import packageManifest from "../../../package.json" with { type: "json" };

const productionLaunchAgentLabel = "com.enclavis.connect.connectd";
const launchAgentLabel = (() => {
  const candidate = process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL;
  if (!candidate || candidate === productionLaunchAgentLabel) return productionLaunchAgentLabel;
  if (!/^com\.enclavis\.connect\.test\.[a-z0-9-]+$/.test(candidate)) throw new Error("test launch label must be com.enclavis.connect.test.<suffix>");
  return candidate;
})();
export const registrationDirectoryForHome = (home: string): string => join(home, "Library", "LaunchAgents");
const socketPath = (): string => process.env.ENCLAVIS_CONNECT_SOCKET ?? join(dataDirectory(), "connectd.sock");
const launchAgentPath = (): string => join(registrationDirectoryForHome(homedir()), `${launchAgentLabel}.plist`);
const launchDomain = (): string => `gui/${process.getuid?.() ?? ""}`;
const handoffLabelPattern = (): RegExp => new RegExp(`^${launchAgentLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.handoff-\\d+-\\d+$`);
const handoffLaunchAgentPath = (label: string): string => join(registrationDirectoryForHome(homedir()), `${label}.plist`);
const sidecarPath = (): string => {
  if (process.env.ENCLAVIS_CONNECT_SIDECAR) return process.env.ENCLAVIS_CONNECT_SIDECAR;
  if (isSea()) return process.execPath;
  throw new Error("packaged connectd lifecycle requires ENCLAVIS_CONNECT_SIDECAR outside a Node SEA");
};
/** The app this service was installed from, which is what an update replaces. */
const installedAppPath = (): string | undefined => {
  try { return /^(\/.+\.app)\/Contents\/MacOS\/connectd$/.exec(sidecarPath())?.[1]; } catch { return undefined; }
};
/** The bundle identifier of the app this service was installed from, read from its Info.plist. */
const installedAppIdentifier = (): string | undefined => {
  const app = installedAppPath();
  if (app === undefined) return undefined;
  try { return /<key>CFBundleIdentifier<\/key>\s*<string>([A-Za-z0-9.-]+)<\/string>/.exec(readFileSync(join(app, "Contents", "Info.plist"), "utf8"))?.[1]; } catch { return undefined; }
};
const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
// A SEA cannot read its checked-out package manifest at runtime, so esbuild
// embeds this one authoritative build-time identity.  The environment remains
// the explicit override used by isolated lifecycle tests.
const runtimeVersion = (): string => process.env.ENCLAVIS_CONNECT_RUNTIME_VERSION ?? packageManifest.version;
// GUI services do not inherit an interactive shell's PATH. These are the
// ordinary user, Homebrew, and system locations in which the supported native
// agents are installed; no caller-controlled search path is persisted.
const testAgentPath = (): string | undefined => {
  const isolated = launchAgentLabel === productionLaunchAgentLabel ? undefined : process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH;
  if (isolated !== undefined) {
    const entries = isolated.split(":");
    if (!entries.length || entries.some((entry) => !isAbsolute(entry) || entry.includes("\n") || entry.includes("\r"))) throw new Error("test agent PATH must contain absolute directory entries");
  }
  return isolated;
};
const agentSearchPath = (): string => testAgentPath() ?? [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":");
/**
 * C1 starts a unique, disposable test LaunchAgent.  Its agent homes must be
 * carried into launchd or the daemon falls back to the owner's real homes.
 * This is deliberately unavailable to production labels, and each accepted
 * value must remain under Connect's owned data directory.
 */
const testAgentHome = (name: "CODEX_HOME" | "CLAUDE_CONFIG_DIR" | "PI_CODING_AGENT_DIR" | "OPENCODE_CONFIG" | "KILO_HOME"): string | undefined => {
  if (launchAgentLabel === productionLaunchAgentLabel) return undefined;
  const candidate = process.env[name];
  if (candidate === undefined) return undefined;
  const data = dataDirectory(); const fromData = relative(data, candidate);
  if (!isAbsolute(candidate) || fromData === ".." || fromData.startsWith("../") || isAbsolute(fromData)) throw new Error(`${name} for a test launch agent must stay under its owned data directory`);
  return candidate;
};
const testHerdrPath = (name: "HERDR_SOCKET_PATH" | "HERDR_CONFIG_PATH" | "XDG_CONFIG_HOME" | "XDG_DATA_HOME" | "XDG_STATE_HOME"): string | undefined => {
  if (launchAgentLabel === productionLaunchAgentLabel) return undefined;
  const candidate = process.env[name];
  if (candidate === undefined) return undefined;
  const within = (root: string): boolean => {
    const fromRoot = relative(root, candidate);
    return fromRoot === "" || (fromRoot !== ".." && !fromRoot.startsWith("../") && !isAbsolute(fromRoot));
  };
  if (!isAbsolute(candidate) || !within(homedir()) && !within(dataDirectory())) throw new Error(`${name} for a test launch agent must stay under its test HOME or owned data directory`);
  return candidate;
};
const testHerdrOwnedPath = (name: "ENCLAVIS_CONNECT_TEST_HERDR_PATH" | "ENCLAVIS_CONNECT_TEST_HERDR_HOME"): string | undefined => {
  if (launchAgentLabel === productionLaunchAgentLabel) return undefined;
  const candidate = process.env[name];
  if (candidate === undefined) return undefined;
  const fromData = relative(dataDirectory(), candidate);
  if (!isAbsolute(candidate) || fromData === ".." || fromData.startsWith("../") || isAbsolute(fromData)) throw new Error(`${name} for a test launch agent must stay under its owned data directory`);
  return candidate;
};
const testHerdrDigest = (): string | undefined => {
  if (launchAgentLabel === productionLaunchAgentLabel) return undefined;
  const candidate = process.env.ENCLAVIS_CONNECT_TEST_HERDR_SHA256;
  if (candidate === undefined) return undefined;
  if (!/^[a-f0-9]{64}$/.test(candidate)) throw new Error("ENCLAVIS_CONNECT_TEST_HERDR_SHA256 for a test launch agent must be a SHA-256 digest");
  return candidate;
};
const c0HandoffResultPath = (): string | undefined => {
  if (launchAgentLabel === productionLaunchAgentLabel) return undefined;
  const candidate = process.env.ENCLAVIS_CONNECT_C0_HANDOFF_RESULT_PATH;
  if (candidate === undefined) return undefined;
  if (candidate !== join(dataDirectory(), "c0-lifecycle-handoff.json")) throw new Error("C0 lifecycle handoff result must stay at the owned diagnostic path");
  return candidate;
};
/** The owner's pick of a kept version, made with `lifecycle upgrade`. Every other store follows it. */
const chosenPath = () => join(dataDirectory(), "runtime", "chosen.json");
/** A switch that has started and not yet finished: written before any store moves, cleared after all have. */
const switchIntentPath = () => join(dataDirectory(), "runtime", "switching.json");
/**
 * The version the service runs: the owner's pick while it is kept and this build
 * is one of the two it was picked between, else this build. A build outside that
 * pair is a newer install, which replaces the pick.
 */
const serviceVersion = (): string => {
  try {
    const chosen: { version?: unknown; over?: unknown } = JSON.parse(readFileSync(chosenPath(), "utf8"));
    const kept = keptRuntimes(dataDirectory()).find((runtime) => runtime.version === chosen.version);
    if (kept !== undefined && (chosen.over === runtimeVersion() || kept.version === runtimeVersion())) return kept.version;
  } catch {}
  return runtimeVersion();
};
const runtimeDirectory = () => join(dataDirectory(), "runtime", serviceVersion());
// macOS names a launch agent in Login Items by its program's file name unless it can tie the
// agent to its app, so the installed copy carries the product's name.
const installedSidecarName = runtimeSidecarName;
const installedSidecarPath = () => join(runtimeDirectory(), installedSidecarName);
const installedConductorRuntimePath = () => join(runtimeDirectory(), "conductor-runtime.cjs");
const installedConductorManifestPath = () => join(runtimeDirectory(), "conductor-runtime-manifest.json");
const installedPiExtensionPath = () => join(runtimeDirectory(), "pi-connect-extension.mjs");
const runtimeManifestPath = () => join(runtimeDirectory(), "runtime-manifest.json");
/** The helper path agents keep in their files. It outlives every runtime version. */
const stableHelperPath = () => join(dataDirectory(), "runtime", "connectd");
const conductorSourceDirectory = () => process.env.ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR ?? dirname(sidecarPath());
const conductorSourcePath = () => join(conductorSourceDirectory(), "conductor-runtime.cjs");
const conductorSourceManifestPath = () => join(conductorSourceDirectory(), "conductor-runtime-manifest.json");
// Short-lived installer serialization only; daemon ownership remains the
// lifetime BEGIN EXCLUSIVE lease in connectd-owner.sqlite.
const markerPath = () => connectDataMarkerPath(dataDirectory());
const lifecycleLockPath = () => connectDataLifecycleLockPath(dataDirectory());
const launchAgentTemporaryPattern = (): RegExp => new RegExp(`^${launchAgentPath().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.tmp-\\d+$`);
export const isConnectOwnedLaunchAgentPath = (path: string): boolean => path === launchAgentPath() || launchAgentTemporaryPattern().test(path);

const launchctl = async (args: readonly string[], allowFailure = false, detached = true): Promise<string> => {
  try { return await runOwnedCommand("launchctl", [...args], { detached, encoding: "utf8", timeoutMs: 5_000, gracefulMs: 500, hardMs: 500, stdio: ["ignore", "pipe", allowFailure ? "pipe" : "inherit"], label: `daemon lifecycle launchctl ${args.join(" ")}` }); }
  catch (error) { if (allowFailure) return ""; throw error; }
};
const loaded = async (): Promise<boolean> => (await launchctl(["print", `${launchDomain()}/${launchAgentLabel}`], true)).length > 0;
export const launchAgentPlist = (): string => {
  const data = dataDirectory();
  const installed = installedSidecarPath();
  const codexHome = testAgentHome("CODEX_HOME");
  const claudeConfig = testAgentHome("CLAUDE_CONFIG_DIR");
  const piAgentDir = testAgentHome("PI_CODING_AGENT_DIR");
  const openCodeConfig = testAgentHome("OPENCODE_CONFIG");
  const kiloHome = testAgentHome("KILO_HOME");
  // A test agent keeps the keychain service it was started with. Without it the daemon would pick
  // a different service from its data directory and lose the account it signed in with.
  const keychainService = launchAgentLabel === productionLaunchAgentLabel ? undefined : process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE?.trim() || undefined;
  if (keychainService === "com.enclavis.connect") throw new Error("a test launch agent must not use the owner's keychain service");
  const herdrInputs = (["HERDR_SOCKET_PATH", "HERDR_CONFIG_PATH", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const).map((name) => {
    const value = testHerdrPath(name);
    return value === undefined ? "" : `<key>${name}</key><string>${xml(value)}</string>`;
  }).join("");
  const testHerdrBinary = testHerdrOwnedPath("ENCLAVIS_CONNECT_TEST_HERDR_PATH");
  const testHerdrHome = testHerdrOwnedPath("ENCLAVIS_CONNECT_TEST_HERDR_HOME");
  const testHerdrSha256 = testHerdrDigest();
  if ([testHerdrBinary, testHerdrHome, testHerdrSha256].some((value) => value !== undefined) && [testHerdrBinary, testHerdrHome, testHerdrSha256].some((value) => value === undefined)) throw new Error("isolated Herdr launch requires path, HOME, and SHA-256 together");
  const testHerdrInputs = testHerdrBinary === undefined || testHerdrHome === undefined || testHerdrSha256 === undefined ? "" : `<key>ENCLAVIS_CONNECT_TEST_HERDR_PATH</key><string>${xml(testHerdrBinary)}</string><key>ENCLAVIS_CONNECT_TEST_HERDR_HOME</key><string>${xml(testHerdrHome)}</string><key>ENCLAVIS_CONNECT_TEST_HERDR_SHA256</key><string>${testHerdrSha256}</string>`;
  const runtimeBinding = process.env.ENCLAVIS_CONNECT_RUNTIME_BINDING;
  const browserPort = process.env.ENCLAVIS_CONNECT_BROWSER_PORT;
  const isolatedAgentPath = testAgentPath();
  const handoffResult = c0HandoffResultPath();
  const configuredDeployment = process.env.ENCLAVIS_CONNECT_DEPLOYMENT;
  const deployment = configuredDeployment === undefined ? undefined : configuredDeployment.trim().length === 0 ? "" : normalizeEnclavisDeployment(configuredDeployment);
  const signInOrigin = process.env.ENCLAVIS_CONNECT_SIGN_IN_ORIGIN;
  const appPath = installedAppPath();
  const appIdentifier = installedAppIdentifier();
  const runtimeInputs = `${appPath === undefined ? "" : `<key>ENCLAVIS_CONNECT_INSTALL_PATH</key><string>${xml(appPath)}</string>`}${runtimeBinding === undefined ? "" : `<key>ENCLAVIS_CONNECT_RUNTIME_BINDING</key><string>${xml(runtimeBinding)}</string>`}${browserPort === undefined ? "" : `<key>ENCLAVIS_CONNECT_BROWSER_PORT</key><string>${xml(browserPort)}</string>`}${isolatedAgentPath === undefined ? "" : `<key>ENCLAVIS_CONNECT_TEST_AGENT_PATH</key><string>${xml(isolatedAgentPath)}</string>`}${handoffResult === undefined ? "" : `<key>ENCLAVIS_CONNECT_C0_HANDOFF_RESULT_PATH</key><string>${xml(handoffResult)}</string>`}${deployment === undefined ? "" : `<key>ENCLAVIS_CONNECT_DEPLOYMENT</key><string>${xml(deployment)}</string>`}${signInOrigin === undefined ? "" : `<key>ENCLAVIS_CONNECT_SIGN_IN_ORIGIN</key><string>${xml(signInOrigin)}</string>`}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${launchAgentLabel}</string>
${appIdentifier === undefined ? "" : `<!-- Login Items shows this service under the app that installed it where macOS can match their signers. -->
<key>AssociatedBundleIdentifiers</key><array><string>${xml(appIdentifier)}</string></array>
`}<key>ProgramArguments</key><array><string>${xml(installed)}</string></array>
<key>EnvironmentVariables</key><dict><key>ENCLAVIS_CONNECT_SIDECAR</key><string>${xml(installed)}</string><key>ENCLAVIS_CONNECT_LAUNCH_LABEL</key><string>${xml(launchAgentLabel)}</string><key>ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR</key><string>${xml(runtimeDirectory())}</string><key>ENCLAVIS_CONNECT_RUNTIME_VERSION</key><string>${xml(serviceVersion())}</string><key>ENCLAVIS_CONNECT_DATA_DIR</key><string>${xml(data)}</string><key>ENCLAVIS_CONNECT_SOCKET</key><string>${xml(socketPath())}</string><key>HOME</key><string>${xml(homedir())}</string><key>PATH</key><string>${xml(agentSearchPath())}</string><key>ENCLAVIS_CONNECT_PI_EXTENSION</key><string>${xml(installedPiExtensionPath())}</string>${runtimeInputs}${herdrInputs}${testHerdrInputs}${codexHome === undefined ? "" : `<key>CODEX_HOME</key><string>${xml(codexHome)}</string>`}${claudeConfig === undefined ? "" : `<key>CLAUDE_CONFIG_DIR</key><string>${xml(claudeConfig)}</string>`}${piAgentDir === undefined ? "" : `<key>PI_CODING_AGENT_DIR</key><string>${xml(piAgentDir)}</string>`}${openCodeConfig === undefined ? "" : `<key>OPENCODE_CONFIG</key><string>${xml(openCodeConfig)}</string>`}${kiloHome === undefined ? "" : `<key>KILO_HOME</key><string>${xml(kiloHome)}</string>`}${keychainService === undefined ? "" : `<key>ENCLAVIS_CONNECT_KEYCHAIN_SERVICE</key><string>${xml(keychainService)}</string>`}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
<!-- Connect owns browser authorization and the user's Keychain material. It is
     a user-session agent, not an unattended system daemon. -->
<key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>${xml(join(data, "connectd.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(data, "connectd.error.log"))}</string>
</dict></plist>
`;
};

const fileSha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
/** Whether the installed service runs this app's own sidecar. A missing one is another build. */
const installedIsPackaged = (): boolean => {
  try { return fileSha(installedSidecarPath()) === fileSha(sidecarPath()); } catch { return false; }
};
const validateConductorSource = (): void => {
  const manifest = JSON.parse(readFileSync(conductorSourceManifestPath(), "utf8")) as Record<string, unknown>;
  if (manifest.schema !== "ConductorRuntimeManifestV1" || manifest.fileName !== "conductor-runtime.cjs" || typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256)) throw new Error("Conductor runtime source manifest is invalid");
  if (!existsSync(conductorSourcePath()) || !lstatSync(conductorSourcePath()).isFile() || fileSha(conductorSourcePath()) !== manifest.sha256) throw new Error("Conductor runtime source does not match its manifest");
};
/**
 * Replaces `destination` whole: `write` fills a temporary beside it and a rename puts it in place,
 * so a reader sees the old file or the new one, never part of one. A failed write leaves nothing behind.
 */
const replaceFile = async (destination: string, write: (temporary: string) => unknown): Promise<void> => {
  const temporary = `${destination}.tmp-${process.pid}`;
  removePath(temporary);
  try {
    await write(temporary);
    renameSync(temporary, destination);
  } catch (error) {
    removePath(temporary);
    throw error;
  }
};
const installStableConductor = async (): Promise<boolean> => {
  mkdirSync(runtimeDirectory(), { recursive: true, mode: 0o700 });
  validateConductorSource();
  const runtime = installedConductorRuntimePath();
  const manifest = installedConductorManifestPath();
  if (existsSync(runtime) && lstatSync(runtime).isFile() && existsSync(manifest) && lstatSync(manifest).isFile() && fileSha(runtime) === fileSha(conductorSourcePath()) && fileSha(manifest) === fileSha(conductorSourceManifestPath())) return false;
  for (const [source, destination] of [[conductorSourcePath(), runtime], [conductorSourceManifestPath(), manifest]] as const) {
    await replaceFile(destination, (temporary) => runOwnedCommand("cp", ["-p", source, temporary], { timeoutMs: 30_000, label: "daemon lifecycle conductor asset copy", stdio: "ignore" }));
  }
  return true;
};
const installStableSidecar = async (source: string): Promise<boolean> => {
  const destination = installedSidecarPath();
  mkdirSync(runtimeDirectory(), { recursive: true, mode: 0o700 });
  if (!existsSync(source) || !lstatSync(source).isFile()) throw new Error("packaged connectd sidecar is unavailable");
  try { accessSync(source, fsConstants.X_OK); } catch { throw new Error("packaged connectd sidecar is not executable"); }
  let destinationExecutable = false;
  try { accessSync(destination, fsConstants.X_OK); destinationExecutable = true; } catch {}
  if (existsSync(destination) && lstatSync(destination).isFile() && destinationExecutable && fileSha(destination) === fileSha(source)) {
    return false;
  }
  // Preserve the signed source mode byte-for-byte; never chmod a signed
  // resource during lifecycle installation. The source is the app's own
  // running helper, so Gatekeeper has already passed it. A web download marks
  // every file in the app with com.apple.quarantine, and `cp -p` (even with -X)
  // carries that mark onto the copy, where launchd would meet it as a new,
  // unapproved download. `ditto --noextattr --noqtn` copies the bytes and mode only.
  await replaceFile(destination, (temporary) => runOwnedCommand("ditto", ["--noextattr", "--noqtn", source, temporary], { timeoutMs: 30_000, label: "daemon lifecycle sidecar copy", stdio: "ignore" }));
  return true;
};
/** Records what this build is, including the newest data schema it can read. */
const writeRuntimeManifest = async (): Promise<void> => {
  const manifest = `${JSON.stringify({ schema: "ConnectRuntimeIdentityV1", version: runtimeVersion(), sha256: fileSha(installedSidecarPath()), conductor_sha256: fileSha(installedConductorRuntimePath()), schema_version: latestSchemaVersion })}\n`;
  if (!existsSync(runtimeManifestPath()) || readFileSync(runtimeManifestPath(), "utf8") !== manifest) await replaceFile(runtimeManifestPath(), (temporary) => writeFileSync(temporary, manifest, { mode: 0o600 }));
};

/**
 * Points the stable helper path at this version's sidecar.
 *
 * An agent's file names this path, so an upgrade only moves the link and every
 * attached agent keeps asking the daemon that is running now.
 */
const linkStableHelper = async (): Promise<boolean> => {
  const target = join(serviceVersion(), installedSidecarName);
  try { if (readlinkSync(stableHelperPath()) === target) return false; } catch {}
  const previous = linkedRuntime(dataDirectory());
  await replaceFile(stableHelperPath(), (temporary) => symlinkSync(target, temporary));
  // Connect keeps the version it moved away from, for one-step going back, and lets older ones go.
  for (const kept of keptRuntimes(dataDirectory())) if (kept.version !== serviceVersion() && kept.version !== previous) rmSync(join(dataDirectory(), "runtime", kept.version), { recursive: true, force: true });
  return true;
};

/** The Pi bridge is a signed SEA asset, materialized beside its matching sidecar. */
const installPiExtension = async (): Promise<boolean> => {
  const source = isSea() ? getAsset("pi-connect-extension.mjs", "utf8") : undefined;
  if (source === undefined) return false;
  const destination = installedPiExtensionPath();
  if (existsSync(destination) && lstatSync(destination).isFile() && readFileSync(destination, "utf8") === source) return false;
  await replaceFile(destination, (temporary) => writeFileSync(temporary, source, { mode: 0o600, flag: "wx" }));
  return true;
};

const writeValidatedPlist = (path: string, content: string): Promise<void> => replaceFile(path, async (temporary) => {
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  await runOwnedCommand("plutil", ["-lint", temporary], { timeoutMs: 5_000, label: "daemon lifecycle plist validation", stdio: "ignore" });
});

const waitForSettlement = async (timeout = 5_000, requireUnloaded = true, allowDataCleanup = true): Promise<void> => {
  if (!allowDataCleanup) return;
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
      await requestStatus(socketPath(), Math.max(1, Math.min(10_000, deadline - Date.now())));
      return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for connectd control socket");
};

const withLifecycleLock = async <T>(operation: () => Promise<T>): Promise<T> => {
  assertOwnedDataDirectory();
  const path = lifecycleLockPath();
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

/**
 * Puts the chosen version's files in place and points the stable helper at it. Running it again
 * changes nothing. Returns whether a file the service runs changed. Callers hold the lifecycle lock.
 */
const placeRuntime = async (): Promise<boolean> => {
  ensureOwnedDataDirectory();
  const sidecar = sidecarPath();
  if (!existsSync(sidecar)) throw new Error(`packaged connectd sidecar is missing at ${sidecar}`);
  if (!lstatSync(sidecar).isFile()) throw new Error(`packaged connectd sidecar is not a file at ${sidecar}`);
  // A kept version the owner picked is already complete on disk; only this build's own files are copied.
  const own = serviceVersion() === runtimeVersion();
  if (own) removePath(chosenPath());
  const conductorChanged = own && await installStableConductor();
  const sidecarChanged = own && await installStableSidecar(sidecar);
  if (own) await writeRuntimeManifest();
  const piExtensionChanged = own && await installPiExtension();
  const helperLinkChanged = await linkStableHelper();
  // A killed run can leave its temporary behind. The lock means no live run owns one now.
  for (const directory of [join(dataDirectory(), "runtime"), runtimeDirectory(), registrationDirectoryForHome(homedir())]) {
    for (const entry of existsSync(directory) ? readdirSync(directory) : []) {
      const path = join(directory, entry);
      if (/\.tmp-\d+$/.test(entry) && (directory !== registrationDirectoryForHome(homedir()) || isConnectOwnedLaunchAgentPath(path))) removePath(path);
    }
  }
  return conductorChanged || sidecarChanged || piExtensionChanged || helperLinkChanged;
};

const install = async (socketTimeout = 30_000): Promise<void> => {
  const filesChanged = await placeRuntime();
  mkdirSync(registrationDirectoryForHome(homedir()), { recursive: true, mode: 0o700 });
  const desired = launchAgentPlist();
  const current = existsSync(launchAgentPath()) ? readFileSync(launchAgentPath(), "utf8") : undefined;
  const changed = filesChanged || current !== desired;
  if (!changed) {
    if (!(await loaded())) {
      await launchctl(["bootstrap", launchDomain(), launchAgentPath()]);
      await waitForLoaded();
    } else {
      // A registered LaunchAgent can be present after a crash while its socket
      // is gone. Restart it before waiting; otherwise `start` never reaches
      // its own recovery branch because this install path times out first.
      try { await requestStatus(socketPath()); }
      catch { await launchctl(["kickstart", "-k", `${launchDomain()}/${launchAgentLabel}`]); }
    }
    await waitForSocket(socketTimeout);
    return;
  }
  if (changed && await loaded()) {
    // Remove KeepAlive's desired registration before unloading the old
    // sidecar. Otherwise launchd can re-adopt the old executable between
    // bootout and bootstrap of the replacement plist. If the old job does not
    // let go, its registration goes back, so login still finds a service and
    // the next install still sees the change it has to make.
    if (current !== undefined) unlinkSync(launchAgentPath());
    try {
      await launchctl(["kill", "SIGTERM", `${launchDomain()}/${launchAgentLabel}`], true);
      await launchctl(["bootout", `${launchDomain()}/${launchAgentLabel}`], true);
      await waitForSettlement(15_000);
    } catch (error) {
      if (current !== undefined) await writeValidatedPlist(launchAgentPath(), current);
      throw error;
    }
  }
  await writeValidatedPlist(launchAgentPath(), desired);
  if (!(await loaded())) {
    await launchctl(["bootstrap", launchDomain(), launchAgentPath()]);
    await waitForLoaded();
  }
  await waitForSocket(socketTimeout);
};

const start = async (): Promise<void> => {
  if (existsSync(socketPath())) {
    try { await requestStatus(socketPath()); }
    catch (error) {
      // A service from another build can hold the lock and answer in a form this build rejects.
      // Install replaces that service; only this build's own silent service is an error here.
      if (!ownerLockIsHeld(dataDirectory())) unlinkSync(socketPath());
      else if (installedIsPackaged()) throw new Error(`connectd socket is unavailable while its owner lock is held: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // A user LaunchAgent can be registered immediately after macOS login while
  // launchd is still bringing the owner session's services online.  Keep an
  // ordinary install prompt, but give an explicit start enough time to
  // distinguish that slow healthy recovery from a dead control socket.
  await install(30_000);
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

const restartRegistered = async (): Promise<void> => {
  const registration = launchAgentPath();
  // Validate every deterministic input before interrupting the healthy owner.
  // Restart reuses the already registered job; Start remains responsible for
  // rebuilding a missing registration.
  void launchAgentPlist();
  if (!existsSync(registration) || !lstatSync(registration).isFile() || lstatSync(registration).isSymbolicLink()) throw new Error("Connect restart requires its owned LaunchAgent registration");
  await runOwnedCommand("plutil", ["-lint", registration], { timeoutMs: 5_000, label: "daemon lifecycle registered plist validation", stdio: "ignore" });
  if (!(await loaded())) throw new Error("Connect restart requires a loaded LaunchAgent registration");
  const before = await requestStatus(socketPath());
  const prior = before.product.daemon.diagnostics;

  // Keep the fixed registration loaded. A graceful successful daemon exit is
  // not relaunched by its crash-only KeepAlive policy, so the socket and owner
  // lease can settle before kickstarting the same label.
  await launchctl(["kill", "SIGTERM", `${launchDomain()}/${launchAgentLabel}`]);
  await waitForSettlement(15_000, false, true);
  await launchctl(["kickstart", "-k", `${launchDomain()}/${launchAgentLabel}`]);
  await waitForSocket(30_000);
  const after = await requestStatus(socketPath());
  const current = after.product.daemon.diagnostics;
  if (current.processId === prior.processId || current.startedAt === prior.startedAt) throw new Error("Connect restart did not establish a new daemon identity");
};

export const invokeMacosBrowserOpen = async (url: string, opener = "/usr/bin/open"): Promise<void> => {
  try { await runOwnedCommand(opener, [url], { timeoutMs: 15_000, label: "daemon lifecycle open browser", stdio: "ignore" }); }
  catch { throw new Error("Connect browser open failed: /usr/bin/open did not hand off the capability URL"); }
};

export const waitForBrowserTicketRedemption = async (
  ticketSha256: string,
  socket: string,
  requestReceipt: typeof requestBrowserReceipt = requestBrowserReceipt,
  timeoutMs = 15_000,
): Promise<{ redeemed_at: string }> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const receipt = await requestReceipt(ticketSha256, socket, Math.max(100, Math.min(2_000, deadline - Date.now())));
      if (receipt.state === "redeemed" && receipt.session_issued === true && receipt.redeemed_at) return { redeemed_at: receipt.redeemed_at };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Connect browser open failed: capability ticket was not redeemed within 15000ms");
};

const openBrowser = async (): Promise<void> => {
  await install();
  const { origin, ticket, ticket_sha256, issued_at } = await requestBrowserTicket(controlSocketPath());
  const url = `${origin}/#ticket=${ticket}`;
  await invokeMacosBrowserOpen(url);
  const open_returned_at = new Date().toISOString();
  const redeemed = await waitForBrowserTicketRedemption(ticket_sha256, controlSocketPath());
  process.stdout.write(`${JSON.stringify({ schema: "BrowserOpenReceiptV1", status: "pass", mechanism: "macos-open-command", open_exit_status: 0, target_origin: origin, target_fragment: "#ticket=<redacted>", ticket_sha256, issued_at, open_returned_at, redeemed_at: redeemed.redeemed_at, session_issued: true, raw_capability_persisted: false })}\n`);
};

const stop = async (ownedData: boolean): Promise<void> => {
  if (ownedData) assertOwnedDataDirectory();
  // `print` can lose a race with launchd while the exact service is still
  // registered. Always address this label directly so disposable runs cannot
  // leave an active registration behind when status is already unavailable.
  await launchctl(["kill", "SIGTERM", `${launchDomain()}/${launchAgentLabel}`], true);
  await launchctl(["bootout", `${launchDomain()}/${launchAgentLabel}`], true);
  await waitForSettlement(15_000, true, ownedData);
};

const removeLaunchAgentRegistration = (): void => {
  const directory = registrationDirectoryForHome(homedir());
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) return;
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (!isConnectOwnedLaunchAgentPath(path)) continue;
    try { unlinkSync(path); } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code !== "ENOENT") throw error;
    }
  }
};

const removePath = (path: string): void => {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory() && !stat.isSymbolicLink()) rmdirSync(path);
    else unlinkSync(path);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") throw error;
  }
};

const lifecycleAction = (action: string): "stop" | "uninstall-preserve" | "uninstall-remove" => {
  if (action === "stop" || action === "uninstall-preserve" || action === "uninstall-remove") return action;
  throw new Error("usage: connectd lifecycle schedule stop|uninstall-preserve|uninstall-remove");
};

const writeC0HandoffResult = (value: Record<string, unknown>): void => {
  const path = c0HandoffResultPath();
  if (path === undefined) return;
  writeFileSync(path, `${JSON.stringify({ schema: "C0LifecycleHandoffV1", ...value, observed_at: new Date().toISOString() })}\n`, { mode: 0o600 });
};

const handoffPlist = (label: string, action: ReturnType<typeof lifecycleAction>): string => {
  const path = handoffLaunchAgentPath(label);
  const environment: Record<string, string> = {
    ENCLAVIS_CONNECT_SIDECAR: sidecarPath(),
    ENCLAVIS_CONNECT_DATA_DIR: dataDirectory(),
    ENCLAVIS_CONNECT_SOCKET: socketPath(),
    ENCLAVIS_CONNECT_LAUNCH_LABEL: launchAgentLabel,
    ENCLAVIS_CONNECT_HANDOFF_LABEL: label,
    ENCLAVIS_CONNECT_HANDOFF_PLIST: path,
    HOME: homedir(),
    PATH: agentSearchPath(),
  };
  const resultPath = c0HandoffResultPath();
  if (resultPath !== undefined) environment.ENCLAVIS_CONNECT_C0_HANDOFF_RESULT_PATH = resultPath;
  const variables = Object.entries(environment).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array><string>${xml(sidecarPath())}</string><string>lifecycle</string><string>perform-scheduled</string><string>${xml(action)}</string></array>
<key>EnvironmentVariables</key><dict>${variables}</dict>
<key>RunAtLoad</key><true/>
<key>ProcessType</key><string>Interactive</string>
</dict></plist>
`;
};

const scheduleLifecycleAction = async (action: ReturnType<typeof lifecycleAction>): Promise<void> => {
  const label = `${launchAgentLabel}.handoff-${process.pid}-${Date.now()}`;
  const path = handoffLaunchAgentPath(label);
  writeC0HandoffResult({ status: "scheduled", action, label });
  await writeValidatedPlist(path, handoffPlist(label, action));
  try {
    await launchctl(["bootstrap", launchDomain(), path]);
    // RunAtLoad starts the freshly bootstrapped one-shot job. A forced
    // kickstart would terminate that first run and impose launchd's restart
    // throttle before cleanup can begin.
    writeC0HandoffResult({ status: "bootstrapped", action, label });
  } catch (error) {
    removePath(path);
    throw error;
  }
};

const lifecycleLockPaths = (): readonly string[] => [lifecycleLockPath(), `${lifecycleLockPath()}-wal`, `${lifecycleLockPath()}-shm`, `${lifecycleLockPath()}-journal`];

const removeOwnedState = async (): Promise<void> => {
  const data = dataDirectory();
  if (!existsSync(data)) return;
  const database = join(data, "connect.sqlite");
  if (!existsSync(markerPath()) || readFileSync(markerPath(), "utf8") !== ownershipMarker || (existsSync(database) && !isConnectDatabase(database))) {
    throw new Error("Connect service removed, but state removal refused: ownership marker and valid Connect database are required");
  }
  const deferred = new Set(lifecycleLockPaths());
  for (const path of listExistingConnectOwnedDataPaths(data)) {
    if (path === markerPath() || deferred.has(path)) continue;
    removePath(path);
  }
  // The marker is intentionally retained until the lifecycle lease files have
  // been released and every other policy-owned path has disappeared.
};

const finishOwnedStateRemoval = (): void => {
  const data = dataDirectory();
  for (const path of lifecycleLockPaths()) removePath(path);
  if (!existsSync(data)) return;
  const remaining = listExistingConnectOwnedDataPaths(data).filter((path) => path !== markerPath());
  if (remaining.length !== 0) throw new Error(`Connect state removal incomplete; ownership marker retained with owned paths: ${remaining.join(", ")}`);
  removePath(markerPath());
  if (existsSync(data) && readdirSync(data).length === 0) removePath(data);
};

const executeLifecycleAction = async (action: ReturnType<typeof lifecycleAction>): Promise<void> => {
  if (action === "stop") {
    const owned = inspectConnectDataDirectory() === "owned";
    // A pending switch finishes once the service is down, so it never starts the service it stops.
    if (owned) await withLifecycleLock(async () => { await stop(true); await settlePendingSwitch(); }); else await stop(false);
    return;
  }
  const remove = action === "uninstall-remove";
  const owned = inspectConnectDataDirectory() === "owned";
  if (!remove && owned && existsSync(databasePath())) {
    await withLifecycleLock(async () => {
      await stop(true);
      removeLaunchAgentRegistration();
      // A removed service has no switch left to finish; a later stop must not register it again.
      removePath(switchIntentPath());
      // A corrupt database must remain untouched for recovery. Service
      // registration cleanup is still safe because ownership is established by
      // the data-directory marker and this branch removes no data-local bytes.
      if (isConnectDatabase(databasePath())) prepareOwnerDatabaseForPreservation(databasePath());
    });
  } else {
    await stop(owned);
    // Registration cleanup is safe even when the data directory is corrupt or
    // foreign; no data-local lock, socket cleanup, or directory mutation occurs
    // on that path.
    removeLaunchAgentRegistration();
    if (owned) removePath(switchIntentPath());
  }
  if (!remove) return;
  if (!owned) {
    if (!existsSync(dataDirectory())) return;
    throw new Error("Connect service removed, but state removal refused: ownership marker and valid Connect database are required");
  }
  await withLifecycleLock(removeOwnedState);
  finishOwnedStateRemoval();
};

const performScheduledLifecycleAction = async (rawAction: string): Promise<void> => {
  const action = lifecycleAction(rawAction);
  const label = process.env.ENCLAVIS_CONNECT_HANDOFF_LABEL;
  const path = process.env.ENCLAVIS_CONNECT_HANDOFF_PLIST;
  if (!label || !path || !handoffLabelPattern().test(label) || path !== handoffLaunchAgentPath(label)) throw new Error("scheduled lifecycle handoff identity is invalid");
  try {
    writeC0HandoffResult({ status: "performing", action, label });
    await executeLifecycleAction(action);
    writeC0HandoffResult({ status: "completed", action, label });
  } catch (error) {
    writeC0HandoffResult({ status: "failed", action, label, error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) });
    throw error;
  } finally {
    // The one-shot job unregisters its file before it unloads itself. This is
    // deliberately independent of the Connect service it just stopped.
    removePath(path);
    await launchctl(["bootout", `${launchDomain()}/${label}`], true);
  }
};

/**
 * Switches the service to a version kept on this Mac: the newest, a named one, or with
 * `--rollback` the one it ran before. A version not on this Mac comes through Check for updates.
 */
const switchRuntime = async (args: readonly string[]): Promise<void> => {
  const rollback = args.includes("--rollback");
  const requested = args.find((arg) => !arg.startsWith("--"));
  if (rollback && requested !== undefined) throw new Error("usage: connectd lifecycle upgrade [version] | --rollback");
  const data = dataDirectory();
  const current = linkedRuntime(data);
  const kept = keptRuntimes(data);
  const target = rollback ? kept.find((runtime) => runtime.version === otherRuntime(data)?.version) : kept.find((runtime) => runtime.version === (requested ?? kept[0]?.version));
  const refused = target === undefined ? rollback ? "No earlier version of Connect is kept on this Mac." : `Version ${requested ?? "(none)"} is not on this Mac. Use Check for updates in Settings to get it.` : target.version === current ? undefined : switchRefusal(data, target);
  // A refusal is an answer for the person, so it prints as one line, not as a failure trace.
  if (refused !== undefined || target === undefined) { process.stderr.write(`${refused}\n`); process.exitCode = 1; return; }
  if (target.version !== current) await runSwitch({ from: current ?? runtimeVersion(), to: target.version, registered: existsSync(launchAgentPath()) });
  process.stdout.write(`${JSON.stringify({ schema: "ConnectRuntimeSwitchV1", from: current ?? null, to: target.version })}\n`);
};

type SwitchIntent = { readonly from: string; readonly to: string; readonly registered: boolean };
const writeJson = (path: string, value: unknown): Promise<void> => replaceFile(path, (temporary) => writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 }));
/**
 * Brings every store in line with the owner's pick. A running service moves now. A stopped one
 * gets its files and registration, so launchd starts the picked version next time.
 */
const applyChosen = async (registered: boolean): Promise<void> => {
  if (await loaded()) return install();
  await placeRuntime();
  if (registered) await writeValidatedPlist(launchAgentPath(), launchAgentPlist());
};
/** Records the switch, moves every store, then clears the record. A failure goes back to `from`. */
const runSwitch = async (intent: SwitchIntent): Promise<void> => {
  await writeJson(switchIntentPath(), intent);
  try {
    await writeJson(chosenPath(), { version: intent.to, over: intent.from });
    await applyChosen(intent.registered);
  } catch (error) {
    await writeJson(chosenPath(), { version: intent.from, over: intent.to });
    await applyChosen(intent.registered);
    removePath(switchIntentPath());
    throw new Error(`Connect could not move to version ${intent.to} and went back to version ${intent.from}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  removePath(switchIntentPath());
};
/** Finishes a switch a killed run left half done, before any lifecycle command acts. */
const settlePendingSwitch = async (): Promise<void> => {
  let intent: Partial<SwitchIntent>;
  try { intent = JSON.parse(readFileSync(switchIntentPath(), "utf8")); } catch { removePath(switchIntentPath()); return; }
  if (typeof intent.from === "string" && typeof intent.to === "string" && typeof intent.registered === "boolean") await runSwitch({ from: intent.from, to: intent.to, registered: intent.registered });
  else removePath(switchIntentPath());
};
const settled = <T>(operation: () => Promise<T>): Promise<T> => withLifecycleLock(async () => { await settlePendingSwitch(); return operation(); });

/** The only host lifecycle interface. */
export const runLifecycleCommand = async (args: readonly string[]): Promise<boolean> => {
  if (args[0] !== "lifecycle") return false;
  const command = args[1] ?? "status";
  if (command === "schedule") await scheduleLifecycleAction(lifecycleAction(args[2] ?? ""));
  else if (command === "perform-scheduled") await performScheduledLifecycleAction(args[2] ?? "");
  else if (command === "install") { ensureOwnedDataDirectory(); await settled(install); }
  else if (command === "start") { ensureOwnedDataDirectory(); await settled(start); }
  else if (command === "restart") {
    ensureOwnedDataDirectory();
    await settled(restartRegistered);
  }
  else if (command === "open") { ensureOwnedDataDirectory(); await settled(openBrowser); }
  else if (command === "stop") await executeLifecycleAction("stop");
  else if (command === "upgrade") { ensureOwnedDataDirectory(); await settled(() => switchRuntime(args.slice(2))); }
  else if (command === "versions") process.stdout.write(`${JSON.stringify({ schema: "ConnectRuntimeVersionsV1", current: linkedRuntime(dataDirectory()) ?? null, available: releasedVersions() ?? keptRuntimes(dataDirectory()).map((kept) => kept.version), kept: keptRuntimes(dataDirectory()), other: otherRuntime(dataDirectory()) ?? null })}\n`);
  else if (command === "version") process.stdout.write(`${runtimeVersion()}\n`);
  else if (command === "diagnose") process.stdout.write(`${JSON.stringify(await diagnoseService({ data: dataDirectory(), socket: socketPath(), printService: () => launchctl(["print", `${launchDomain()}/${launchAgentLabel}`], true), version: serviceVersion(), installedIsPackaged }))}\n`);
  else if (command === "uninstall") {
    const remove = args.includes("--remove");
    const preserve = args.includes("--preserve");
    if (remove === preserve) throw new Error("usage: connectd lifecycle uninstall --preserve | --remove");
    await executeLifecycleAction(remove ? "uninstall-remove" : "uninstall-preserve");
  } else if (command === "status") {
    const data = dataDirectory();
    const database = join(data, "connect.sqlite");
    const entries = existsSync(data) && lstatSync(data).isDirectory() ? readdirSync(data).filter((entry) => entry !== ".DS_Store") : [];
    const ownedEntries = entries.filter((entry) => isConnectOwnedDataEntry(entry, data));
    const foreignEntries = entries.filter((entry) => !isConnectOwnedDataEntry(entry, data));
    process.stdout.write(`${JSON.stringify({ installed: existsSync(launchAgentPath()), running: await loaded(), sidecar: sidecarPath(), dataDirectory: data, connect_database_identity: existsSync(database) && isConnectDatabase(database), remaining_entries: { owned_count: ownedEntries.length, foreign_count: foreignEntries.length, classification: foreignEntries.length > 0 ? ownedEntries.length > 0 ? "mixed" : "foreign" : ownedEntries.length > 0 ? "owned" : "empty" } })}\n`);
  } else throw new Error("usage: connectd lifecycle open | install | start | restart | stop | upgrade [version]|--rollback | versions | uninstall --preserve|--remove | status | version | diagnose");
  return true;
};
