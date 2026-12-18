import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { checkDatabaseFiles, databasePath, isConnectDatabase, dataDirectory, prepareOwnerDatabaseForPreservation } from "../../../packages/connect/src/internal/persistence/owner-database.js";
import { ownerLockIsHeld, withLifecycleLock } from "../../../packages/connect/src/internal/lifecycle/owner-lock.js";
import { keptRuntimes, linkedRuntime, otherRuntime, releasedVersions, switchRefusal } from "../../../packages/connect/src/internal/lifecycle/runtime-versions.js";
import { assertOwnedDataDirectory, checkAppExchange, checkControlSocket, connectDataLifecycleLockPath, connectDataMarkerPath, ensureOwnedDataDirectory, inspectConnectDataDirectory, isConnectOwnedDataEntry, listExistingConnectOwnedDataPaths, ownershipMarker, removeStaleControlSocket } from "../../../packages/connect/src/internal/lifecycle/data-directory.js";
import { readHealth, requestBrowserReceipt, requestBrowserTicket, requestStatus, controlSocketPath, type ConnectHealth } from "../../../packages/connect/src/internal/control/control-client.js";
import { runOwnedCommand } from "../../../scripts/bounded-io.mjs";
import { normalizeEnclavisDeployment } from "../../../packages/connect/src/internal/adapters/enclavis/deployment.js";
import { activateSystemd, checkSystemdRegistration, ownedUnit, removeSystemdUnit, systemctl, systemdUnit, unitName } from "../../../packages/connect/src/internal/cli/headless-command.js";
import { connectEnvironment, serviceLogDirectory } from "../../../packages/connect/src/internal/lifecycle/connect-environment.js";
import { diagnoseService } from "./diagnose.js";
import { assertBuildCompatible, assertKeptRuntime, chosenPath, installedIsPackaged, installedPiExtensionPath, installedSidecarPath, installPiExtension, installStableConductor, installStableSidecar, linkStableHelper, removePath, replaceFile, retireOlderRuntimes, runtimeDirectory, runtimeVersion, savedChoice, serviceVersion, sidecarPath, switchIntentPath, writeJson, writeRuntimeManifest } from "./runtime-files.js";

const productionLaunchAgentLabel = "com.enclavis.connect.connectd";
const launchAgentLabel = (() => {
  const candidate = process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL;
  if (!candidate || candidate === productionLaunchAgentLabel) return productionLaunchAgentLabel;
  if (!/^com\.enclavis\.connect\.test\.[a-z0-9-]+$/.test(candidate)) throw new Error("test launch label must be com.enclavis.connect.test.<suffix>");
  return candidate;
})();
export const registrationDirectoryForHome = (home: string): string => join(home, "Library", "LaunchAgents");
const socketPath = controlSocketPath;
const launchAgentPath = (): string => join(registrationDirectoryForHome(homedir()), `${launchAgentLabel}.plist`);
const launchDomain = (): string => `gui/${process.getuid?.() ?? ""}`;
const handoffLabelPattern = (): RegExp => new RegExp(`^${launchAgentLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.handoff-\\d+-\\d+$`);
const handoffLaunchAgentPath = (label: string): string => join(registrationDirectoryForHome(homedir()), `${label}.plist`);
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
// Short-lived installer serialization only; daemon ownership remains the
// lifetime BEGIN EXCLUSIVE lease in connectd-owner.sqlite.
const markerPath = () => connectDataMarkerPath(dataDirectory());
const lifecycleLockPath = () => connectDataLifecycleLockPath(dataDirectory());
const launchAgentTemporaryPattern = (): RegExp => new RegExp(`^${launchAgentPath().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.tmp-\\d+$`);
export const isConnectOwnedLaunchAgentPath = (path: string): boolean => path === launchAgentPath() || launchAgentTemporaryPattern().test(path);

const launchctl = async (args: readonly string[], allowFailure = false, detached = true, timeoutMs = 5_000): Promise<string> => {
  try { return await runOwnedCommand("launchctl", [...args], { detached, encoding: "utf8", timeoutMs, gracefulMs: 500, hardMs: 500, stdio: ["ignore", "pipe", allowFailure ? "pipe" : "inherit"], label: `daemon lifecycle launchctl ${args.join(" ")}` }); }
  catch (error) { if (allowFailure) return ""; throw error; }
};
const linux = process.platform === "linux";
/** On Linux the systemd user service holds Connect in place of the launch agent. */
const unitState = async (): Promise<string> => (await systemctl("show", "--property=ActiveState", "--value", unitName).catch(() => "")).trim();
const loaded = async (): Promise<boolean> => linux ? !["", "inactive", "failed"].includes(await unitState()) : (await launchctl(["print", `${launchDomain()}/${launchAgentLabel}`], true)).length > 0;
/** The systemd record in the launchd form diagnose reads: state, pid and last exit code. Nothing when the unit is not there. */
const printSystemdService = async (): Promise<string> => {
  const shown = await systemctl("show", "--property=LoadState,SubState,MainPID,ExecMainStatus", unitName).catch(() => "");
  const value = (name: string): string => new RegExp(`^${name}=(.*)$`, "m").exec(shown)?.[1]?.trim() ?? "";
  if (value("LoadState") !== "loaded") return "";
  const state = value("SubState") === "auto-restart" ? "spawn scheduled" : value("SubState");
  const pid = value("MainPID");
  return [`\tstate = ${state}`, ...pid !== "" && pid !== "0" ? [`\tpid = ${pid}`] : [], `\tlast exit code = ${value("ExecMainStatus") || "0"}`].join("\n");
};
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
  const headless = appPath === undefined && connectEnvironment.headless();
  const keyFile = headless ? connectEnvironment.credentialKeyFile() : undefined;
  if (!isAbsolute(socketPath())) throw new Error("Use an absolute service socket path.");
  if (keyFile && !isAbsolute(keyFile)) throw new Error("Use an absolute path for the service credential key file.");
  if (databasePath() !== join(data, "connect.sqlite")) throw new Error("A Mac LaunchAgent requires the database in its data directory.");
  const mode = `<key>ENCLAVIS_CONNECT_HEADLESS</key><string>${headless ? "on" : "off"}</string>`;
  const key = keyFile ? `<key>ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE</key><string>${xml(keyFile)}</string>` : "";
  const runtimeInputs = mode + key + `${appPath === undefined ? "" : `<key>ENCLAVIS_CONNECT_INSTALL_PATH</key><string>${xml(appPath)}</string>`}${runtimeBinding === undefined ? "" : `<key>ENCLAVIS_CONNECT_RUNTIME_BINDING</key><string>${xml(runtimeBinding)}</string>`}${browserPort === undefined ? "" : `<key>ENCLAVIS_CONNECT_BROWSER_PORT</key><string>${xml(browserPort)}</string>`}${isolatedAgentPath === undefined ? "" : `<key>ENCLAVIS_CONNECT_TEST_AGENT_PATH</key><string>${xml(isolatedAgentPath)}</string>`}${handoffResult === undefined ? "" : `<key>ENCLAVIS_CONNECT_C0_HANDOFF_RESULT_PATH</key><string>${xml(handoffResult)}</string>`}${deployment === undefined ? "" : `<key>ENCLAVIS_CONNECT_DEPLOYMENT</key><string>${xml(deployment)}</string>`}${signInOrigin === undefined ? "" : `<key>ENCLAVIS_CONNECT_SIGN_IN_ORIGIN</key><string>${xml(signInOrigin)}</string>`}`;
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

const writeValidatedPlist = (path: string, content: string): Promise<void> => replaceFile(path, async (temporary) => {
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx", flush: true });
  await runOwnedCommand("plutil", ["-lint", temporary], { timeoutMs: 5_000, label: "daemon lifecycle plist validation", stdio: "ignore" });
});

const waitForSettlement = async (timeout = 5_000, requireUnloaded = true, allowDataCleanup = true): Promise<void> => {
  if (!allowDataCleanup) {
    if (requireUnloaded && await loaded()) throw new Error("Connect is still registered with the service manager.");
    return;
  }
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if ((!requireUnloaded || !(await loaded())) && !existsSync(socketPath()) && !ownerLockIsHeld(dataDirectory())) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if ((!requireUnloaded || !(await loaded())) && existsSync(socketPath()) && !ownerLockIsHeld(dataDirectory())) {
    removeStaleControlSocket();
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
// Restart needs only who answers. Health says that at once; status waits for the harness version checks.
const waitForIdentity = async (timeout: number): Promise<ConnectHealth> => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const health = await readHealth(socketPath());
    if (health !== undefined) return health;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for connectd control socket");
};
// launchd holds the start of a job that last ran for less than its ThrottleInterval (10 s) until that time has passed,
// and kickstart waits with it. With -k it also kills and starts the job a second time, which takes about 17 s.
const throttledKickstartMs = 15_000;
/**
 * Starts the registered job if it is not running and waits until a daemon answers. Without -k, kickstart starts a
 * stopped job and leaves a running one alone, so a daemon that is starting, stopping or stopped all end the same way.
 */
const kickstartUntilAnswering = async (timeout = 30_000): Promise<ConnectHealth> => {
  const job = `${launchDomain()}/${launchAgentLabel}`;
  const answer = async (): Promise<ConnectHealth | undefined> => {
    for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
      await launchctl(["kickstart", job], true, true, throttledKickstartMs);
      const health = await waitForIdentity(1_000).catch(() => undefined);
      if (health !== undefined) return health;
    }
    return undefined;
  };
  const first = await answer();
  if (first !== undefined) return first;
  // A daemon still running after the whole window without an answer is hung, not starting. It is killed once,
  // and KeepAlive or the next kickstart starts a new one.
  if (/^\s*pid = \d+\s*$/m.test(await launchctl(["print", job], true))) {
    await launchctl(["kill", "SIGKILL", job], true);
    const second = await answer();
    if (second !== undefined) return second;
  }
  throw new Error("timed out waiting for connectd control socket");
};

/**
 * Puts the chosen version's files in place and points the stable helper at it. Running it again
 * changes nothing. Returns whether a file the service runs changed. Callers hold the lifecycle lock.
 */
const placeRuntime = async (stageOnly = false): Promise<boolean> => {
  ensureOwnedDataDirectory();
  const sidecar = sidecarPath();
  if (!existsSync(sidecar)) throw new Error(`packaged connectd sidecar is missing at ${sidecar}`);
  if (!lstatSync(sidecar).isFile()) throw new Error(`packaged connectd sidecar is not a file at ${sidecar}`);
  // A kept version the owner picked is already complete on disk; only this build's own files are copied.
  const own = serviceVersion() === runtimeVersion() && !existsSync(switchIntentPath());
  if (own) assertBuildCompatible(); else assertKeptRuntime(serviceVersion());
  const conductorChanged = own && await installStableConductor();
  const sidecarChanged = own && await installStableSidecar(sidecar);
  const piExtensionChanged = own && await installPiExtension();
  if (own) await writeRuntimeManifest();
  if (stageOnly) return false;
  // Running the selected build's CLI must not unpin it for the next app launch.
  if (own && linkedRuntime(dataDirectory()) !== runtimeVersion()) removePath(chosenPath());
  const helperLinkChanged = await linkStableHelper();
  // A killed run can leave its temporary behind. The lock means no live run owns one now.
  const root = join(dataDirectory(), "runtime");
  const registration = registrationDirectoryForHome(homedir());
  for (const directory of [root, runtimeDirectory(), ...(linux ? [] : [registration])]) {
    for (const entry of existsSync(directory) ? readdirSync(directory) : []) {
      const path = join(directory, entry);
      const name = /^(.*)\.tmp-\d+$/.exec(entry)?.[1];
      if (!name) continue;
      const ours = directory === registration ? isConnectOwnedLaunchAgentPath(path) : directory === root
        ? ["connectd", "chosen.json", "switching.json"].includes(name)
        : ["Enclavis Connect", "conductor-runtime.cjs", "conductor-runtime-manifest.json", "pi-connect-extension.mjs", "connectd-runner", "runtime-manifest.json"].includes(name);
      if (ours && !lstatSync(path).isDirectory()) removePath(path);
    }
  }
  return conductorChanged || sidecarChanged || piExtensionChanged || helperLinkChanged;
};

/** Linux: the same placed files, run by the systemd user service. A change to them or to the unit restarts it. */
const installSystemd = async (restart = false): Promise<void> => {
  const desired = systemdUnit({ sidecar: installedSidecarPath(), conductor: runtimeDirectory(), version: serviceVersion(), piExtension: installedPiExtensionPath(), window: process.env.APPIMAGE ?? join(dirname(sidecarPath()), "enclavis-connect-desktop") });
  checkSystemdRegistration(desired);
  const previous = linkedRuntime(dataDirectory());
  try {
    const filesChanged = await placeRuntime();
    await activateSystemd(desired, serviceVersion(), restart || filesChanged);
  } catch (error) {
    const active = await readHealth(socketPath());
    if (previous && previous !== serviceVersion() && linkedRuntime(dataDirectory()) === serviceVersion() && (active?.version === previous || !ownerLockIsHeld(dataDirectory()))) {
      assertKeptRuntime(previous);
      await linkStableHelper(previous);
    }
    throw error;
  }
  retireOlderRuntimes(previous);
};

const checkLaunchAgent = async (health: ConnectHealth): Promise<void> => {
  const job = await launchctl(["print", `${launchDomain()}/${launchAgentLabel}`]);
  if (health.version !== serviceVersion() || health.processId !== Number(/^\s*pid = (\d+)\s*$/m.exec(job)?.[1])) throw new Error("A different Connect service answered. Check the registered version.");
};

const ownedAgent = (): string | undefined => {
  const registration = lstatSync(launchAgentPath(), { throwIfNoEntry: false });
  if (registration && (!registration.isFile() || registration.nlink !== 1 || registration.size > 1_048_576 || registration.uid !== process.getuid?.())) throw new Error("Check the existing Connect LaunchAgent before installing.");
  const current = registration ? readFileSync(launchAgentPath(), "utf8") : undefined;
  if (current !== undefined && (!current.includes(`<key>Label</key><string>${launchAgentLabel}</string>`) || !current.includes(`<key>ENCLAVIS_CONNECT_DATA_DIR</key><string>${xml(dataDirectory())}</string>`) || !current.includes(`<key>ENCLAVIS_CONNECT_SOCKET</key><string>${xml(socketPath())}</string>`))) throw new Error("The existing LaunchAgent does not match this Connect data directory and socket.");
  return current;
};
const validateRegistration = (desired: string): string | undefined => {
  const current = ownedAgent();
  if (current && current.includes("<key>ENCLAVIS_CONNECT_HEADLESS</key><string>on</string>") !== desired.includes("<key>ENCLAVIS_CONNECT_HEADLESS</key><string>on</string>")) throw new Error("Keep the existing Connect service mode when upgrading. Uninstall with --preserve before changing modes.");
  const existingKey = current?.match(/<key>ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE<\/key><string>[^<]*<\/string>/)?.[0];
  if (current && existingKey !== desired.match(/<key>ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE<\/key><string>[^<]*<\/string>/)?.[0]) throw new Error("Use the existing service credential key setting before reinstalling.");
  return current;
};
const install = async (socketTimeout = 30_000): Promise<void> => {
  if (linux) return installSystemd();
  const desired = launchAgentPlist();
  const current = validateRegistration(desired);
  if (current === undefined && await loaded()) throw new Error("Check the loaded Connect job before replacing a missing registration.");
  const previous = linkedRuntime(dataDirectory());
  // A newly installed app may be the first caller of this build. Stage it
  // without moving the live link, then use the same journal as a manual switch.
  if (previous && previous !== serviceVersion() && !existsSync(switchIntentPath())) {
    await placeRuntime(true);
    await runSwitch({ from: previous, to: serviceVersion(), registered: current !== undefined, running: true, installing: true, wasRunning: await loaded() });
    return;
  }
  const filesChanged = await placeRuntime();
  mkdirSync(registrationDirectoryForHome(homedir()), { recursive: true, mode: 0o700 });
  const changed = filesChanged || current !== desired;
  if (ownedAgent() !== current) throw new Error("Connect registration changed during installation.");
  if (!changed) {
    if (!(await loaded())) {
      await launchctl(["bootstrap", launchDomain(), launchAgentPath()]);
      await waitForLoaded();
    } else {
      // A registered LaunchAgent can be present after a crash while its socket
      // is gone. Restart it before waiting; otherwise `start` never reaches
      // its own recovery branch because this install path times out first.
      try { await requestStatus(socketPath()); }
      catch { await kickstartUntilAnswering(); }
    }
    await waitForSocket(socketTimeout);
    await checkLaunchAgent(await waitForIdentity(5_000));
    return;
  }
  if (changed && await loaded()) {
    // Boot out the loaded job by label. Keep its registration until the
    // replacement is ready for atomic publication, even across a killed CLI.
    await launchctl(["kill", "SIGTERM", `${launchDomain()}/${launchAgentLabel}`], true);
    await launchctl(["bootout", `${launchDomain()}/${launchAgentLabel}`], true);
    await waitForSettlement(15_000);
  }
  if (ownedAgent() !== current || await loaded()) throw new Error("Connect registration changed while stopping the old service.");
  await writeValidatedPlist(launchAgentPath(), desired);
  if (!(await loaded())) {
    await launchctl(["bootstrap", launchDomain(), launchAgentPath()]);
    await waitForLoaded();
  }
  await waitForSocket(socketTimeout);
  await checkLaunchAgent(await waitForIdentity(5_000));
  if (!existsSync(switchIntentPath())) retireOlderRuntimes(previous);
};

const start = async (): Promise<void> => {
  if (existsSync(socketPath())) {
    try { await requestStatus(socketPath()); }
    catch (error) {
      // A service from another build can hold the lock and answer in a form this build rejects.
      // Install replaces that service; only this build's own silent service is an error here.
      if (!ownerLockIsHeld(dataDirectory())) removeStaleControlSocket();
      else if (installedIsPackaged()) throw new Error(`connectd socket is unavailable while its owner lock is held: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (linux) return installSystemd();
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
    await kickstartUntilAnswering();
    await waitForSocket();
    await checkLaunchAgent(await waitForIdentity(5_000));
    return;
  }
  await launchctl(["bootstrap", launchDomain(), launchAgentPath()]);
  await waitForLoaded();
  await waitForSocket();
  await checkLaunchAgent(await waitForIdentity(5_000));
};

const restartRegistered = async (): Promise<void> => {
  const registration = launchAgentPath();
  // Validate every deterministic input before interrupting the healthy owner.
  // Restart reuses the already registered job; Start remains responsible for
  // rebuilding a missing registration.
  const desired = launchAgentPlist();
  if (validateRegistration(desired) === undefined) throw new Error("Connect restart requires its owned LaunchAgent registration");
  await runOwnedCommand("plutil", ["-lint", registration], { timeoutMs: 5_000, label: "daemon lifecycle registered plist validation", stdio: "ignore" });
  if (!(await loaded())) throw new Error("Connect restart requires a loaded LaunchAgent registration");
  // Restart from the new app must not kickstart the old executable's plist.
  if (installedAppPath() && (linkedRuntime(dataDirectory()) !== serviceVersion() || readFileSync(registration, "utf8") !== desired || serviceVersion() === runtimeVersion() && !installedIsPackaged())) return install();
  if (linkedRuntime(dataDirectory()) !== serviceVersion() || !readFileSync(registration, "utf8").includes(`<key>ProgramArguments</key><array><string>${xml(installedSidecarPath())}</string></array>`)) throw new Error("Use the installed Connect build and settings to restart, or install this version first.");
  assertKeptRuntime(serviceVersion());
  const prior = await readHealth(socketPath());
  // A daemon that does not answer is stopped, starting or stuck, and restart then needs only one that answers. One
  // still running is ended first: waiting it out would take longer than the window gives a lifecycle change.
  if (prior === undefined) {
    const job = `${launchDomain()}/${launchAgentLabel}`;
    if (/^\s*pid = \d+\s*$/m.test(await launchctl(["print", job], true))) await launchctl(["kill", "SIGKILL", job], true);
    await checkLaunchAgent(await kickstartUntilAnswering());
    return;
  }

  // Keep the fixed registration loaded. A graceful successful daemon exit is
  // not relaunched by its crash-only KeepAlive policy, so the socket and owner
  // lease can settle before kickstarting the same label.
  await launchctl(["kill", "SIGTERM", `${launchDomain()}/${launchAgentLabel}`]);
  await waitForSettlement(15_000, false, true);
  const current = await kickstartUntilAnswering();
  await checkLaunchAgent(current);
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
  if (linux) {
    if (ownedUnit(true)) await systemctl("stop", unitName);
    else if (await loaded()) throw new Error("No matching Connect user unit for the running service.");
    await waitForSettlement(15_000, true, ownedData);
    return;
  }
  // `print` can lose a race with launchd while the exact service is still
  // registered. Always address this label directly so disposable runs cannot
  // leave an active registration behind when status is already unavailable.
  if (ownedAgent() === undefined) {
    if (await loaded()) throw new Error("No matching LaunchAgent for the running service.");
    return waitForSettlement(15_000, true, ownedData);
  }
  await launchctl(["kill", "SIGTERM", `${launchDomain()}/${launchAgentLabel}`], true);
  await launchctl(["bootout", `${launchDomain()}/${launchAgentLabel}`], true);
  await waitForSettlement(15_000, true, ownedData);
};

const removeLaunchAgentRegistration = async (): Promise<void> => {
  if (linux) return removeSystemdUnit();
  ownedAgent();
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
  if (!installedAppPath() && connectEnvironment.headless()) {
    environment.ENCLAVIS_CONNECT_HEADLESS = "on";
    const keyFile = connectEnvironment.credentialKeyFile();
    if (keyFile) environment.ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE = keyFile;
  }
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
  if (databasePath() !== database || !existsSync(markerPath()) || readFileSync(markerPath(), "utf8") !== ownershipMarker || (checkDatabaseFiles(database) && !isConnectDatabase(database))) {
    throw new Error("Connect service removed, but state removal refused: ownership marker and valid Connect database are required");
  }
  if (checkControlSocket() || ownerLockIsHeld(data)) throw new Error("Connect returned during removal. Check the running service before retrying.");
  const deferred = new Set(lifecycleLockPaths());
  for (const path of listExistingConnectOwnedDataPaths(data)) {
    if (path === markerPath() || deferred.has(path)) continue;
    removePath(path);
  }
  // Only Mac and Linux support --remove. Invalidate the ownership generation
  // while still holding the POSIX lease. Never unlink a successor's lock after release.
  const remaining = listExistingConnectOwnedDataPaths(data).filter(path => path !== markerPath() && !deferred.has(path));
  if (remaining.length !== 0) throw new Error(`Connect state removal incomplete; ownership marker retained with owned paths: ${remaining.join(", ")}`);
  for (const path of deferred) if (path !== lifecycleLockPath()) removePath(path);
  removePath(markerPath());
  removePath(lifecycleLockPath());
  if (existsSync(data) && readdirSync(data).length === 0) removePath(data);
};

const executeLifecycleAction = async (action: ReturnType<typeof lifecycleAction>): Promise<void> => {
  if (action === "stop") {
    const owned = inspectConnectDataDirectory() === "owned";
    // A pending switch finishes once the service is down, so it never starts the service it stops.
    if (owned) await withLifecycleLock(async () => { await stop(true); await settlePendingSwitch(true); }); else await stop(false);
    return;
  }
  const remove = action === "uninstall-remove";
  if (remove) checkAppExchange();
  const owned = inspectConnectDataDirectory() === "owned";
  if (owned) {
    await withLifecycleLock(async () => {
      if (remove) checkAppExchange();
      await stop(true);
      // Finish the choice while stopped, before removing the login item. A
      // failed settlement must leave its journal and registration together.
      if (!remove && !linux) await settlePendingSwitch(true);
      await removeLaunchAgentRegistration();
      // A corrupt database must remain untouched for recovery.
      if (remove) await removeOwnedState();
      else if (existsSync(databasePath()) && isConnectDatabase(databasePath())) prepareOwnerDatabaseForPreservation(databasePath());
    });
  } else {
    await stop(false);
    // Registration cleanup is safe even when the data directory is corrupt or
    // foreign; no data-local lock, socket cleanup, or directory mutation occurs
    // on that path.
    await removeLaunchAgentRegistration();
  }
  if (!remove) return;
  if (!owned) {
    if (!existsSync(dataDirectory())) return;
    throw new Error("Connect service removed, but state removal refused: ownership marker and valid Connect database are required");
  }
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
  const rollback = args[0] === "--rollback";
  const requested = args[rollback ? 1 : 0];
  if (args.length > (rollback ? 2 : 1) || requested !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(requested)) throw new Error("usage: connectd lifecycle upgrade [version] | --rollback [expected-version]");
  const data = dataDirectory();
  const current = linkedRuntime(data);
  const kept = keptRuntimes(data);
  const selected = rollback ? otherRuntime(data)?.version : requested ?? kept[0]?.version;
  if (rollback && requested !== undefined && selected !== requested) throw new Error("The saved Connect versions changed. Review them before switching.");
  if (rollback && !selected && kept.length > 2) throw new Error("More than one alternative is kept. Name the version to select.");
  const target = kept.find((runtime) => runtime.version === selected);
  const refused = target === undefined ? rollback ? "No earlier version of Connect is kept on this Mac." : `Version ${requested ?? "(none)"} is not on this Mac. Use Check for updates in Settings to get it.` : target.version === current ? undefined : switchRefusal(data, target);
  // A refusal is an answer for the person, so it prints as one line, not as a failure trace.
  if (refused !== undefined || target === undefined) { process.stderr.write(`${refused}\n`); process.exitCode = 1; return; }
  if (current === undefined) throw new Error("Connect cannot identify the active version. Repair the installation before switching.");
  validateRegistration(launchAgentPlist());
  if (runtimeVersion() !== current && runtimeVersion() !== target.version) throw new Error("Use the active or destination build to switch versions.");
  if (target.version !== current) await runSwitch({ from: current, to: target.version, registered: existsSync(launchAgentPath()), running: await loaded() });
  else {
    assertKeptRuntime(current);
    if (await loaded()) await checkLaunchAgent(await waitForIdentity(5_000));
  }
  process.stdout.write(`${JSON.stringify({ schema: "ConnectRuntimeSwitchV1", from: current ?? null, to: target.version })}\n`);
};

type SwitchIntent = { readonly from: string; readonly to: string; readonly registered: boolean; readonly running: boolean; readonly reverting?: boolean; readonly installing?: boolean; readonly priorOver?: string | null; readonly wasRunning?: boolean };
/**
 * Brings every store in line with the owner's pick. A running service moves now. A stopped one
 * gets its files and registration, so launchd starts the picked version next time.
 */
const applyChosen = async (intent: SwitchIntent): Promise<void> => {
  const version = intent.reverting ? intent.from : intent.to;
  // A failed start may already have migrated the database. Check on recovery too.
  assertKeptRuntime(version);
  await writeJson(chosenPath(), { version, over: intent.reverting ? intent.to : intent.from });
  if (serviceVersion() !== version) throw new Error("This build cannot activate the selected runtime.");
  if (intent.running || await loaded()) {
    await install();
  } else {
    await placeRuntime();
    if (intent.registered) {
      const desired = launchAgentPlist();
      validateRegistration(desired);
      await writeValidatedPlist(launchAgentPath(), desired);
    } else if (intent.reverting && intent.installing && ownedAgent()?.includes(`<key>ENCLAVIS_CONNECT_RUNTIME_VERSION</key><string>${xml(intent.to)}</string>`)) {
      // A failed reinstall after --preserve must not create a login item.
      unlinkSync(launchAgentPath());
    }
  }
  if (linkedRuntime(dataDirectory()) !== version) throw new Error("The active helper does not match the selected version.");
  // Restore an earlier owner choice exactly, including the build it overrode.
  // Without a prior choice a failed activation must not create a new pin.
  if (intent.reverting && intent.priorOver) await writeJson(chosenPath(), { version, over: intent.priorOver });
  else if (intent.reverting ? intent.priorOver === null || intent.installing : intent.installing && runtimeVersion() === intent.to) removePath(chosenPath());
};
/** Records the switch, moves every store, then clears the record. A failure goes back to `from`. */
const runSwitch = async (intent: SwitchIntent): Promise<void> => {
  if (intent.reverting) {
    await applyChosen(intent);
    removePath(switchIntentPath());
    return;
  }
  if (!existsSync(switchIntentPath())) {
    assertKeptRuntime(intent.from);
    const prior = savedChoice();
    intent = { ...intent, priorOver: prior?.version === intent.from ? prior.over : null };
  }
  assertKeptRuntime(intent.to);
  await writeJson(switchIntentPath(), intent);
  try {
    await applyChosen(intent);
  } catch (error) {
    // Never journal an impossible rollback. A migration may already have
    // committed; keep the forward intent so a compatible retry can finish.
    try {
      // A timed-out startup can still be applying migrations. Settle our
      // target job before checking whether the source remains safe to run.
      if (ownedAgent()?.includes(`<key>ENCLAVIS_CONNECT_RUNTIME_VERSION</key><string>${xml(intent.to)}</string>`)) await stop(true);
      assertKeptRuntime(intent.from);
    }
    catch (recovery) { throw new Error(`Connect could not activate ${intent.to} and cannot safely restore ${intent.from}. Keep the switch journal and retry with the compatible build.`, { cause: recovery }); }
    const rollback = { ...intent, reverting: true, running: intent.running && intent.wasRunning !== false };
    await writeJson(switchIntentPath(), rollback);
    await applyChosen(rollback);
    removePath(switchIntentPath());
    throw new Error(`Connect could not move to version ${intent.to} and went back to version ${intent.from}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  removePath(switchIntentPath());
  if (intent.running) retireOlderRuntimes(intent.from);
};
/** Finishes a switch a killed run left half done, before any lifecycle command acts. */
const settlePendingSwitch = async (stopping = false): Promise<void> => {
  const journal = lstatSync(switchIntentPath(), { throwIfNoEntry: false });
  if (!journal) return;
  if (!journal.isFile() || journal.uid !== process.getuid?.() || journal.nlink !== 1 || journal.size > 4096) throw new Error("Invalid Connect runtime switch journal.");
  const intent: Partial<SwitchIntent> = JSON.parse(readFileSync(switchIntentPath(), "utf8"));
  if (linux || !intent || typeof intent.from !== "string" || typeof intent.to !== "string" || intent.from === intent.to || ![intent.from, intent.to].every(name => /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(name)) || typeof intent.registered !== "boolean" || intent.running !== undefined && typeof intent.running !== "boolean" || intent.reverting !== undefined && typeof intent.reverting !== "boolean") throw new Error("Connect cannot read the pending runtime switch. Keep the runtime directory for recovery.");
  if (intent.installing !== undefined && typeof intent.installing !== "boolean") throw new Error("Invalid Connect runtime switch type.");
  if (intent.wasRunning !== undefined && typeof intent.wasRunning !== "boolean") throw new Error("Invalid previous Connect service state.");
  if (intent.priorOver != null && (typeof intent.priorOver !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(intent.priorOver))) throw new Error("Invalid prior Connect selection.");
  if (runtimeVersion() !== intent.from && runtimeVersion() !== intent.to) throw new Error("Finish the pending switch with the original or destination build before installing another version.");
  validateRegistration(launchAgentPlist());
  await runSwitch({ from: intent.from, to: intent.to, registered: intent.registered, running: !stopping && intent.running === true, reverting: intent.reverting === true, installing: intent.installing === true, priorOver: intent.priorOver, wasRunning: intent.wasRunning });
};
const settled = <T>(operation: () => Promise<T>): Promise<T> => withLifecycleLock(async () => { checkControlSocket(); checkAppExchange(); await settlePendingSwitch(); return operation(); });

/** The only host lifecycle interface. */
export const runLifecycleCommand = async (args: readonly string[]): Promise<boolean> => {
  if (args[0] !== "lifecycle") return false;
  const command = args[1] ?? "status";
  if (["install", "start", "restart", "upgrade", "open"].includes(command)) checkAppExchange();
  // A Mac drives its launch agent and Linux its systemd user service. Windows uses enclavis-connect service.
  if (process.platform !== "darwin" && !(linux && ["install", "start", "restart", "stop", "uninstall", "diagnose", "paths"].includes(command)) && command !== "version") throw new Error("This connectd lifecycle command runs only on a Mac. Use enclavis-connect service unit, install, start, stop, status or uninstall.");
  if (command === "schedule") await scheduleLifecycleAction(lifecycleAction(args[2] ?? ""));
  else if (command === "perform-scheduled") await performScheduledLifecycleAction(args[2] ?? "");
  else if (command === "install") { ensureOwnedDataDirectory(); await settled(install); }
  else if (command === "start") { ensureOwnedDataDirectory(); await settled(start); }
  else if (command === "restart") {
    ensureOwnedDataDirectory();
    await settled(linux ? () => installSystemd(true) : restartRegistered);
  }
  // The desktop app on Linux asks where this build keeps its data, socket and logs, so both use one rule.
  else if (command === "paths") process.stdout.write(`${JSON.stringify({ schema: "ConnectPathsV1", data: dataDirectory(), socket: socketPath(), logs: serviceLogDirectory(dataDirectory()) })}\n`);
  else if (command === "open") { ensureOwnedDataDirectory(); await settled(openBrowser); }
  else if (command === "stop") await executeLifecycleAction("stop");
  else if (command === "upgrade") { ensureOwnedDataDirectory(); await settled(() => switchRuntime(args.slice(2))); }
  else if (command === "versions") process.stdout.write(`${JSON.stringify({ schema: "ConnectRuntimeVersionsV1", current: linkedRuntime(dataDirectory()) ?? null, available: releasedVersions() ?? keptRuntimes(dataDirectory()).map((kept) => kept.version), kept: keptRuntimes(dataDirectory()), other: otherRuntime(dataDirectory()) ?? null })}\n`);
  else if (command === "version") process.stdout.write(`${runtimeVersion()}\n`);
  else if (command === "diagnose") process.stdout.write(`${JSON.stringify(await diagnoseService({ data: dataDirectory(), logs: serviceLogDirectory(dataDirectory()), socket: socketPath(), printService: () => linux ? printSystemdService() : launchctl(["print", `${launchDomain()}/${launchAgentLabel}`], true), version: serviceVersion(), installedIsPackaged }))}\n`);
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
