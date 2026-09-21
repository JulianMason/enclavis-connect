import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { clickUi, launchChromeObserver, navigateAndObserve, observeUi, readPublicStatus, setActive, setHidden } from "./observe-public-ui.mjs";
import { backgroundTauriUi, observeTauriUi } from "./observe-tauri-ui.mjs";
import { removeOwnedDirectory, requestText, runOwnedCommand, signalLeasedProcess } from "./bounded-io.mjs";
import { listClientWebkitServices, listWebkitPids, measureIdleResources, networkConnections, requireEvidenceTool, resolveExecutableSha256 } from "./idle-resource-measure.mjs";
import { probeSqliteOwner } from "./sqlite-owner-probe.mjs";
import { findTauriLease, matchesTauriLease } from "./tauri-lease.mjs";
import { blockedLiveError, failedLiveError, finalizeBlockedProof, serializeLiveFailure } from "./c0-live-blocked.mjs";
import { parseC0LifecycleSidecarResult, waitFor, waitForReadyPid, waitForStoppedWithState } from "./live-async-observations.mjs";
import { digestWebUiFiles, webUiFiles } from "./web-build-digest.mjs";
import { containsHostPath, redactHostPaths } from "./host-path.mjs";

export const currentLiveProofSchema = "LiveProofV10";
export const c0TestRegistrationName = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("C0 test registration requires a positive process ID");
  return `com.enclavis.connect.test.c0-${pid}`;
};
export const c0ResourceMeasurementOptions = ({ appPid, registrationName }) => {
  if (!Number.isInteger(appPid) || appPid <= 0) throw new Error("C0 resource measurement requires a positive application process ID");
  if (!/^com\.enclavis\.connect\.test\.c0-\d+$/.test(registrationName)) throw new Error("C0 resource measurement label is invalid");
  return { appPid, daemonLaunchLabel: registrationName };
};
export const c0SandboxEnvironment = ({ inherited = process.env, productionHome, data, socket, npxAcceptanceRoot, registrationName }) => {
  if (!/^com\.enclavis\.connect\.test\.c0-\d+$/.test(registrationName)) throw new Error("C0 test registration label is invalid");
  const agentHomes = {
    CODEX_HOME: join(data, "agent-homes", "codex"),
    CLAUDE_CONFIG_DIR: join(data, "agent-homes", "claude"),
    PI_CODING_AGENT_DIR: join(data, "agent-homes", "pi"),
    OPENCODE_CONFIG: join(data, "agent-homes", "opencode", "opencode.json"),
  };
  return { ...inherited, HOME: productionHome, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, ENCLAVIS_CONNECT_NPX_ACCEPTANCE_ROOT: npxAcceptanceRoot, ENCLAVIS_CONNECT_LAUNCH_LABEL: registrationName, ENCLAVIS_CONNECT_C0_HANDOFF_RESULT_PATH: join(data, "c0-lifecycle-handoff.json"), ENCLAVIS_CONNECT_TEST_AGENT_PATH: "/usr/bin:/bin", ...agentHomes };
};
export const writeProof = ({ activeProofRoot, inventoryPath, evidence, manifest, sanitize = (value) => value, now = () => new Date().toISOString(), fileSha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex") }) => {
  mkdirSync(activeProofRoot, { recursive: true });
  copyFileSync(inventoryPath, join(activeProofRoot, "artifact_inventory.json"));
  const evidenceFiles = evidence.map((path) => {
    const evidencePath = join(activeProofRoot, path);
    if (!existsSync(evidencePath)) throw failedLiveError(`C0-LIVE evidence file is missing: ${path}`);
    return { path, sha256: fileSha(evidencePath) };
  });
  const currentManifest = { ...manifest };
  delete currentManifest.resource_measurement;
  writeFileSync(join(activeProofRoot, "manifest.json"), `${JSON.stringify(sanitize({ ...currentManifest, schema: currentLiveProofSchema, evidence_files: evidenceFiles, finished_at: now() }), null, 2)}\n`);
};

export const tauriLaunchArguments = ({ installedApp, instrumented = true, observationPath, screenshotPath, dataDir, socket, args = [] }) => [
  "-na",
  installedApp,
  "--args",
  ...(instrumented ? [`--c0-observation-path=${observationPath}`, `--c0-screenshot-path=${screenshotPath}`] : []),
  `--c0-data-dir=${dataDir}`,
  `--c0-socket=${socket}`,
  ...args,
];

export const readonlySqliteArguments = (database, query) => ["-readonly", database, query];

const diagnosticPrivateValues = [...new Set([process.env.HOME, process.env.USER, process.env.LOGNAME, userInfo().username, homedir()].filter(Boolean))];
export const diagnosticError = (error) => diagnosticPrivateValues.reduce((value, privateValue) => value.replaceAll(privateValue, "<private-redacted>"), redactHostPaths(error instanceof Error ? error.message : String(error))).slice(0, 500);
const sqliteProbeDiagnostic = (label, error, sanitize = diagnosticError) => ({ status: "probe_error", probe_label: label, exit_status: Number.isInteger(error?.status) ? error.status : null, signal: error?.signal ?? null, timeout: error?.code === "ERR_BOUNDED_TIMEOUT" || error?.signal === "SIGKILL", stderr: String(sanitize(error?.stderr ?? error?.message ?? "")).slice(0, 512) });
export const runReadonlySqliteCommand = async ({ database, sqlite3Path, query, label, parse, execute = runOwnedCommand, sanitize = diagnosticError }) => { try { return { status: "observed", value: await parse(await execute(sqlite3Path, readonlySqliteArguments(database, query), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeoutMs: 5_000, label })) }; } catch (error) { return sqliteProbeDiagnostic(label, error, sanitize); } };
export const observePreservedDatabase = async ({ database, sqlite3Path, exists = existsSync, execute = runOwnedCommand, sanitize = diagnosticError }) => { if (!exists(database)) return { status: "expected_absence", connect_database_valid: false }; const probe = await runReadonlySqliteCommand({ database, sqlite3Path, query: "PRAGMA integrity_check;", label: "C0 validate preserved database", execute, sanitize, parse: (output) => { if (output.trim() !== "ok") throw new Error("integrity_check did not return ok"); return true; } }); return probe.status === "observed" ? { status: "observed", connect_database_valid: probe.value === true } : { status: "probe_error", connect_database_valid: false, probe_error: probe }; };

export const parseTauriProcessObservation = (text) => text.split("\n").map((line) => {
  const fields = line.trim().split(/\s+/);
  if (fields.length < 11 || fields.slice(0, 4).some((field) => !/^\d+$/.test(field))) return undefined;
  return {
    pid: Number(fields[0]),
    ppid: Number(fields[1]),
    pgid: Number(fields[2]),
    session_id: Number(fields[3]),
    state: fields[4],
    start_identity: fields.slice(5, 10).join(" "),
    command: fields.slice(10).join(" "),
  };
}).filter(Boolean);

export const selectTauriProcessTree = (rows, lease) => {
  const root = rows.find((row) => row.pid === lease.pid && row.start_identity === lease.startGeneration && (row.command === lease.executable || row.command.startsWith(`${lease.executable} `)));
  if (!root) return { status: "vanished", process_tree: [] };
  const selected = [root];
  const selectedPids = new Set([root.pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!selectedPids.has(row.ppid) || selectedPids.has(row.pid)) continue;
      selected.push(row);
      selectedPids.add(row.pid);
      changed = true;
    }
  }
  return { status: "matched", process_tree: selected.sort((left, right) => left.pid - right.pid) };
};

export const validatePreservedDatabase = async (options) => (await observePreservedDatabase(options)).connect_database_valid;

const isBrowserOpenReceipt = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value) && value.schema === "BrowserOpenReceiptV1" && value.status === "pass" && value.mechanism === "macos-open-command" && value.open_exit_status === 0 && /^http:\/\/127\.0\.0\.1:\d+$/.test(value.target_origin) && value.target_fragment === "#ticket=<redacted>" && /^[0-9a-f]{64}$/.test(value.ticket_sha256) && typeof value.issued_at === "string" && typeof value.open_returned_at === "string" && typeof value.redeemed_at === "string" && value.session_issued === true && value.raw_capability_persisted === false && Date.parse(value.issued_at) <= Date.parse(value.open_returned_at) && Date.parse(value.open_returned_at) <= Date.parse(value.redeemed_at));

export const observePublicBrowserHandoff = async ({ open }) => {
  let output;
  try { output = await open(); } catch (error) { throw failedLiveError("public installed CLI failed to open", { cause: error }); }
  let receipt;
  try { receipt = JSON.parse(String(output).trim()); } catch (error) { throw failedLiveError("public installed CLI returned invalid BrowserOpenReceiptV1", { cause: error }); }
  if (!isBrowserOpenReceipt(receipt)) throw failedLiveError("public installed CLI returned invalid BrowserOpenReceiptV1");
  return { receipt, output };
};

export const openOwnedBrowserProjection = async ({ issue, launch, navigate, publicHandoffCompleted }) => {
  if (publicHandoffCompleted !== true) throw failedLiveError("C0-LIVE owned browser observer existed before public handoff completion");
  const issued = await issue();
  if (!issued || typeof issued.origin !== "string" || typeof issued.ticket !== "string" || !/^[0-9a-f]{64}$/.test(issued.ticket_sha256) || typeof issued.issued_at !== "string") throw failedLiveError("owned browser ticket issuance returned an invalid capability");
  let observer;
  try { observer = await launch(); } catch (error) { throw blockedLiveError("Chrome or the CDP endpoint was unavailable", { cause: error }); }
  try {
    const url = `${issued.origin}/#ticket=${issued.ticket}`;
    const rendered = await navigate(observer, url);
    return { observer, rendered, url, owned_ticket: issued, ticket_sha256: issued.ticket_sha256 };
  } catch (error) {
    await observer.close().catch(() => undefined);
    throw error;
  }
};

const main = async () => {
process.on("unhandledRejection", (error) => {
  console.error(`C0-LIVE unhandled rejection: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

const root = new URL("..", import.meta.url).pathname;
const now = () => new Date().toISOString();
const startedAt = now();
const productionLaunchLabel = `gui/${process.getuid?.() ?? ""}/com.enclavis.connect.connectd`;
const productionHome = homedir();
const productionData = join(productionHome, "Library/Application Support/Enclavis Connect");
const productionSocket = join(productionData, "connectd.sock");
const productionLaunchAgentPlist = join(productionHome, "Library/LaunchAgents", `${productionLaunchLabel.split("/").at(-1)}.plist`);
const productionInstallDestination = join("/", "Applications", "Enclavis Connect.app");
const inventoryPath = join(root, "artifacts/release-inventory.json");
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const proofRoot = join(root, "docs/live-proof/C0", inventory.artifact_set_sha256);
if (existsSync(proofRoot)) throw failedLiveError(`immutable C0-LIVE proof already exists for artifact set ${inventory.artifact_set_sha256}`);
const stagingContainer = mkdtempSync(join(tmpdir(), "enclavis-connect-c0-proof-"));
const stagingRoot = join(stagingContainer, inventory.artifact_set_sha256);
const attemptRoot = join(root, "docs/live-proof/C0/attempts", inventory.artifact_set_sha256, `${Date.now()}-${process.pid}`);
let activeProofRoot = stagingRoot;
let published = false;
const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-c0-live-"));
// Keep the nested npx smoke's Unix socket below macOS's path-length limit.
const npxAcceptanceRoot = mkdtempSync("/tmp/enclavis-connect-npx-browser-");
const home = join(acceptance, "home");
const data = join(home, "Library/Application Support/Enclavis Connect");
const install = join(acceptance, "npm-install");
const installedApps = join(acceptance, "Applications");
mkdirSync(home, { recursive: true }); mkdirSync(install, { recursive: true }); mkdirSync(installedApps, { recursive: true });
const npmArtifact = join(root, inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz")).relative_path);
const dmgArtifact = join(root, inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg")).relative_path);
const socket = join(acceptance, "connectd.sock");
const testRegistrationName = c0TestRegistrationName(process.pid);
const testRegistrationLabel = `gui/${process.getuid?.() ?? ""}/${testRegistrationName}`;
// launchd only accepts GUI agents from the signed-in user's LaunchAgents
// directory. The unique test label keeps that registration disposable; all
// Connect data remains inside the acceptance root.
const env = c0SandboxEnvironment({ productionHome, data, socket, npxAcceptanceRoot, registrationName: testRegistrationName });
const productionEnv = { ...process.env, HOME: productionHome };
const cliPath = join(install, "node_modules/.bin/enclavis-connect");
const installedApp = join(installedApps, "Enclavis Connect.app");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const fileSize = (path) => { const stat = lstatSync(path); return stat.isFile() ? stat.size : readdirSync(path).reduce((sum, name) => sum + fileSize(join(path, name)), 0); };
const canonical = (value) => { if (Array.isArray(value)) return value.map(canonical).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))); if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])); return value; };
const equal = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const privateValues = [...new Set([process.env.HOME, process.env.USER, process.env.LOGNAME, userInfo().username, root, productionHome, acceptance, npxAcceptanceRoot, stagingContainer, tmpdir()].filter(Boolean))];
const sanitize = (value) => {
   if (typeof value === "string") {
     const privateRedacted = privateValues.reduce((sanitized, privateValue) => sanitized.replaceAll(privateValue, "<private-redacted>"), value).replaceAll(root, "<repo>").replaceAll(acceptance, "<acceptance>").replaceAll(/#ticket=[A-Za-z0-9_-]+/g, "#ticket=<redacted>").replaceAll(/Bearer [A-Za-z0-9_-]+/g, "Bearer <redacted>");
     return containsHostPath(privateRedacted) ? redactHostPaths(privateRedacted) : privateRedacted;
   }
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitize(entry)]));
  return value;
};
const run = (file, args, options = {}) => runOwnedCommand(file, args, { cwd: root, env, maxBuffer: 32 * 1024 * 1024, timeoutMs: 30_000, gracefulMs: 1_000, hardMs: 1_000, label: `C0 command ${file} ${args.join(" ")}`, ...options });
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const publicHttp = (url, options = {}) => { const parsed = new URL(url); return requestText({ label: `public HTTP ${options.method ?? "GET"} ${parsed.pathname}`, timeoutMs: 5_000, requestOptions: { hostname: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`, method: options.method ?? "GET", headers: options.headers ?? {} }, body: options.body }); };
const issueOwnedBrowserTicket = async () => {
  const response = await requestText({ label: "C0 issue owned browser projection ticket", timeoutMs: 2_000, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } });
  if (response.status !== 200) throw new Error(`connectd returned HTTP ${response.status}`);
  try {
    const value = JSON.parse(response.body);
    if (typeof value.origin !== "string" || typeof value.ticket !== "string" || !/^[0-9a-f]{64}$/.test(value.ticket_sha256) || typeof value.issued_at !== "string") throw new Error();
    return value;
  } catch (error) { throw new Error("connectd returned invalid owned browser ticket", { cause: error }); }
};
const launchAgentPlist = join(productionHome, "Library/LaunchAgents", `${testRegistrationName}.plist`);
const lockPath = join(data, "connectd-owner.sqlite");
let launchctl;
let ps;
let sample;
let sqlite3;
let daemonSidecar;
let lastCleanupFacts;
let lastLifecycleOutcome;
const launchctlAbsence = (error) => error?.signal == null && /could not find (?:service|specified service)|no such service|service .*not found|unknown service/i.test(String(error?.stderr ?? error?.message ?? ""));
const observeLaunchctl = async (environment, target, label) => { try { return { status: "observed", stdout: await runOwnedCommand(launchctl, ["print", target], { cwd: root, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeoutMs: 5_000, label }) }; } catch (error) { return launchctlAbsence(error) ? { status: "expected_absence", stdout: "" } : { status: "probe_error", probe_error: diagnosticError(error) }; } };
const launchAgentObservation = async (environment, target, label) => { const observation = await observeLaunchctl(environment, target, label); return { ...observation, loaded: observation.status === "observed" ? true : observation.status === "expected_absence" ? false : null }; };
const launchAgentLoaded = async () => launchAgentObservation(env, testRegistrationLabel, "C0 observe test LaunchAgent state");
const productionLaunchAgentLoaded = async () => launchAgentObservation(productionEnv, productionLaunchLabel, "C0 observe production LaunchAgent state");
const databasePath = () => join(data, "connect.sqlite");
const handoffResultPath = join(data, "c0-lifecycle-handoff.json");
const handoffResult = () => {
  if (!existsSync(handoffResultPath)) return { status: "absent" };
  try { return JSON.parse(readFileSync(handoffResultPath, "utf8")); }
  catch (error) { return { status: "malformed", error: diagnosticError(error) }; }
};
const preservedDatabaseObservation = async () => observePreservedDatabase({ database: databasePath(), sqlite3Path: sqlite3, sanitize, execute: (file, args, options) => runOwnedCommand(file, args, { cwd: root, env, ...options }) });
const preserveCleanupFacts = async () => {
  const launchAgent = await launchAgentLoaded();
  const databaseObservation = existsSync(databasePath()) ? await preservedDatabaseObservation() : { status: "expected_absence", connect_database_valid: false };
  const facts = { launch_agent_loaded: launchAgent.loaded, launch_agent_observation: launchAgent, launch_agent_plist_exists: existsSync(launchAgentPlist), configured_socket_exists: existsSync(socket), data_directory_exists: existsSync(data), connect_database_exists: existsSync(databasePath()), connect_database_valid: databaseObservation.connect_database_valid, connect_database_observation: databaseObservation, lifecycle_handoff: handoffResult() };
  lastCleanupFacts = facts;
  return facts;
};
const removeCleanupFacts = async () => {
  const launchAgent = await launchAgentLoaded();
  const facts = { launch_agent_loaded: launchAgent.loaded, launch_agent_observation: launchAgent, launch_agent_plist_exists: existsSync(launchAgentPlist), configured_socket_exists: existsSync(socket), data_directory_exists: existsSync(data), lifecycle_handoff: handoffResult() };
  lastCleanupFacts = facts;
  return facts;
};
const preserveCleanupComplete = (facts) => facts.launch_agent_loaded === false && !facts.launch_agent_plist_exists && !facts.configured_socket_exists && facts.data_directory_exists && facts.connect_database_exists && facts.connect_database_valid;
const removeCleanupComplete = (facts) => facts.launch_agent_loaded === false && !facts.launch_agent_plist_exists && !facts.configured_socket_exists && !facts.data_directory_exists;
const getPid = async () => { const observation = await observeLaunchctl(env, testRegistrationLabel, "C0 observe test LaunchAgent"); if (observation.status !== "observed") { getPid.probeObservation = { ...observation, pid: null }; return undefined; } const match = observation.stdout.match(/\bpid = (\d+)\b/); if (!match) { getPid.probeObservation = { status: "probe_error", probe_label: "C0 observe test LaunchAgent", probe_error: "launchctl output did not contain a pid", pid: null }; return undefined; } const pid = Number(match[1]); getPid.probeObservation = { status: "observed", pid }; return pid; };
const killLaunchdOwner = async (pid) => { if (await getPid() !== pid) throw failedLiveError("refusing to signal a reused or foreign LaunchAgent PID"); try { await runOwnedCommand(launchctl, ["kill", "SIGKILL", testRegistrationLabel], { cwd: root, env, stdio: "ignore", timeoutMs: 5_000, label: `C0 kill leased LaunchAgent ${testRegistrationLabel}` }); } catch (error) { throw blockedLiveError("LaunchAgent process control was unavailable", { cause: error }); } };
const processTable = async () => { try { return await runOwnedCommand(ps, ["-axo", "pid=,lstart=,comm="], { cwd: root, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeoutMs: 5_000, label: "C0 observe Tauri process table" }); } catch (error) { throw blockedLiveError("C0-LIVE could not read the process table to observe the installed Tauri app", { cause: error }); } };
const getTauriLease = async (binary, pid) => { let realBinary = binary; try { realBinary = realpathSync(binary); } catch {} return findTauriLease(await processTable(), binary, realBinary, pid); };
const getTauriPid = async (binary) => (await getTauriLease(binary))?.pid;
const record = (name, value) => { const path = join(activeProofRoot, "evidence", name); mkdirSync(join(activeProofRoot, "evidence"), { recursive: true }); writeFileSync(path, `${JSON.stringify(sanitize(value), null, 2)}\n`); return `evidence/${name}`; };
const recordBytes = (name, bytes) => { const path = join(activeProofRoot, "evidence", name); mkdirSync(join(activeProofRoot, "evidence"), { recursive: true }); writeFileSync(path, bytes); return `evidence/${name}`; };
const productFailure = (message, options) => { throw failedLiveError(message, options); };
const transcript = [];
const event = (surface, action, outcome) => transcript.push({ surface, action, outcome });
let tauriForcedQuit = false;
const openOwnedBrowser = (publicHandoffCompleted) => openOwnedBrowserProjection({ issue: issueOwnedBrowserTicket, launch: launchChromeObserver, publicHandoffCompleted, navigate: (observer, url) => navigateAndObserve(observer, url, ["connectd is healthy", "0 models · 0 tool sources", "0 models · 0 tools", "0 attached agents"]) });
 const stopTauri = async (binary) => { const lease = await getTauriLease(binary); if (!lease) return; const matches = async (candidate) => matchesTauriLease(candidate, await getTauriLease(binary)); await signalLeasedProcess(lease, "SIGTERM", matches); try { await waitFor(async () => !(await getTauriPid(binary)), 2_000, "installed Tauri graceful termination"); } catch { const remaining = await getTauriLease(binary); if (!remaining) return; tauriForcedQuit = true; await signalLeasedProcess(remaining, "SIGKILL", matches); await waitFor(async () => !(await getTauriPid(binary)), 3_000, "installed Tauri forced termination"); } };
 const diagnosticError = (error) => sanitize(error instanceof Error ? error.message : String(error));
 const collectTauriFailureDiagnostics = async () => {
   const diagnostics = { schema: "C0TauriFailureDiagnosticsV1", lease: null, process_tree: null, samples: [] };
   const expectedLease = tauriLease;
   let currentLease;
   try { currentLease = await getTauriLease(tauriBinary); } catch (error) { diagnostics.lease = { status: "probe_error", probe_error: diagnosticError(error) }; }
   if (!diagnostics.lease) {
     if (!currentLease) diagnostics.lease = { status: "absent", expected_pid: expectedLease?.pid ?? tauriPid ?? null };
     else if (!expectedLease || !matchesTauriLease(expectedLease, currentLease)) diagnostics.lease = { status: "replaced", expected: expectedLease ?? { pid: tauriPid ?? null }, observed: currentLease };
     else diagnostics.lease = { status: "matched", pid: currentLease.pid, executable: currentLease.executable, start_identity: currentLease.startGeneration, service_identity: currentLease.serviceIdentity };
   }
   let rows;
   try {
     const output = await runOwnedCommand(ps, ["-axo", "pid=,ppid=,pgid=,sess=,state=,lstart=,command="], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024, timeoutMs: 5_000, gracefulMs: 500, hardMs: 500, label: "C0 observe failed Tauri process tree" });
     rows = parseTauriProcessObservation(output);
   } catch (error) {
     diagnostics.process_tree = { status: "probe_error", probe_error: diagnosticError(error) };
   }
   if (rows) {
     if (diagnostics.lease.status !== "matched") diagnostics.process_tree = { status: "not_sampled", reason: diagnostics.lease.status };
     else {
       const selection = selectTauriProcessTree(rows, currentLease);
       diagnostics.process_tree = selection;
       if (selection.status === "matched") {
         const targets = selection.process_tree.filter((entry) => entry.pid === currentLease.pid || entry.ppid === currentLease.pid);
         for (const target of targets) {
           try {
             const output = await runOwnedCommand(sample, [String(target.pid), "1", "10", "-mayDie"], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024, timeoutMs: 5_000, gracefulMs: 500, hardMs: 500, label: `C0 sample failed Tauri process ${target.pid}` });
             diagnostics.samples.push({ pid: target.pid, status: "captured", stdout: sanitize(output) });
           } catch (error) {
             const detail = diagnosticError(error);
             diagnostics.samples.push({ pid: target.pid, status: /no such process|not found|disappeared|exited/i.test(detail) ? "vanished" : "probe_error", ...( /no such process|not found|disappeared|exited/i.test(detail) ? {} : { probe_error: detail }) });
           }
         }
       }
     }
   }
   if (!diagnostics.samples.length && diagnostics.lease.status === "matched" && diagnostics.process_tree?.status !== "matched") diagnostics.samples = [{ status: "not_sampled", reason: diagnostics.process_tree?.status ?? "process_tree_unavailable" }];
   return sanitize(diagnostics);
 };
const tauriObservationPath = join(acceptance, "tauri-rendered-title.json");
const tauriScreenshot = (name) => join(acceptance, name);
let tauriScreenshotName = "tauri-initial.png";
const ownershipMarker = "Enclavis Connect owned data directory v1\n";
const readTauriLifecycleOutcome = async (action) => {
  if (!existsSync(tauriObservationPath)) return undefined;
  const observed = JSON.parse(readFileSync(tauriObservationPath, "utf8"));
  if (!observed || !["C0RenderedWindowV2", "C0RenderedWindowErrorV2"].includes(observed.schema)) throw new Error("malformed Tauri observation: lifecycle result must be nested in a render observation");
  if (!Object.prototype.hasOwnProperty.call(observed, "lifecycle_result") || observed.lifecycle_result === null) throw new Error("malformed Tauri observation: lifecycle result is missing");
  const result = parseC0LifecycleSidecarResult(observed.lifecycle_result, action);
  lastLifecycleOutcome = result;
  return result;
};
const readOnlyDatabasePragmas = async () => {
  if (!existsSync(databasePath())) return { status: "expected_absence", application_id: null, user_version: null };
  const probe = await runReadonlySqliteCommand({ database: databasePath(), sqlite3Path: sqlite3, query: "PRAGMA application_id; PRAGMA user_version;", label: "C0 observe database pragmas", sanitize, execute: (file, args, options) => runOwnedCommand(file, args, { cwd: root, env, ...options }), parse: (output) => { const values = output.trim().split(/\s+/).map(Number); if (!Number.isInteger(values[0]) || !Number.isInteger(values[1])) throw new Error("database pragma output was malformed"); return { application_id: values[0], user_version: values[1] }; } });
  return probe.status === "observed" ? { status: "observed", ...probe.value } : { status: "probe_error", application_id: null, user_version: null, probe_error: probe }; };
const canonicalCleanupStatus = async () => {
  if (!daemonSidecar) return { connect_database_identity: null, remaining_entries: null };
  try {
    const output = await runOwnedCommand(daemonSidecar, ["lifecycle", "status"], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeoutMs: 5_000, label: "C0 observe canonical Connect lifecycle state" });
    const status = JSON.parse(output);
    return { connect_database_identity: status.connect_database_identity ?? null, remaining_entries: status.remaining_entries ?? null };
  } catch (error) {
    return { connect_database_identity: null, remaining_entries: null, probe_error: error instanceof Error ? error.message : String(error) };
  }
};
const cleanupDiscriminatorFacts = async () => {
  const markerPath = join(data, ".connect-owner");
  const database = databasePath();
  const markerPresent = existsSync(markerPath);
  const markerObservation = !markerPresent ? { status: "expected_absence" } : (() => { try { return { status: "observed", canonical: readFileSync(markerPath, "utf8") === ownershipMarker }; } catch (error) { return { status: "probe_error", probe_error: diagnosticError(error) }; } })();
  const databaseSizeObservation = !existsSync(database) ? { status: "expected_absence", size_bytes: null } : (() => { try { return { status: "observed", size_bytes: lstatSync(database).size }; } catch (error) { return { status: "probe_error", size_bytes: null, probe_error: diagnosticError(error) }; } })();
  return {
    marker_present: markerPresent,
    marker_canonical_valid: markerObservation.status === "observed" && markerObservation.canonical === true,
    marker_observation: markerObservation,
    database_exists: existsSync(database),
    database_size_bytes: databaseSizeObservation.size_bytes,
    database_size_observation: databaseSizeObservation,
    read_only_pragmas: await readOnlyDatabasePragmas(),
    ...await canonicalCleanupStatus(),
    tauri_sidecar_result: lastLifecycleOutcome,
  };
};
  const launchTauri = async ({ instrumented = true, args = [] } = {}) => { if (args.some((argument) => argument.startsWith("--c0-lifecycle="))) { rmSync(tauriObservationPath, { force: true }); lastLifecycleOutcome = undefined; } try { return await runOwnedCommand("open", tauriLaunchArguments({ installedApp, instrumented, observationPath: tauriObservationPath, screenshotPath: join(acceptance, tauriScreenshotName), dataDir: data, socket, args }), { cwd: root, env, stdio: "ignore", timeoutMs: 15_000, label: `C0 Tauri ${instrumented ? "evidence" : "measurement"} launch` }); } catch (error) { throw blockedLiveError("installed Tauri app could not launch through Launch Services", { cause: error }); } };
const attributedWebkitPids = async (appPid) => {
  try {
    return (await listClientWebkitServices(appPid)).map(({ pid }) => pid).sort((left, right) => left - right);
  } catch (error) {
    if (error?.name === "WebkitAttributionError") throw blockedLiveError(error.message, { cause: error });
    throw error;
  }
};
const waitForOwnedWebkitToDisappear = async (ownedPids) => await waitFor(async () => !(await listWebkitPids()).some((pid) => ownedPids.includes(pid)), 5_000, "owned WebKit process termination");
const observeInstalledTauri = async (name, expectedWindowTitle, options = {}) => {
   const temporaryScreenshot = tauriScreenshot(name);
   let observed;
    try { observed = await observeTauriUi({ screenshotPath: temporaryScreenshot, allowedRoot: acceptance, expectedWindowTitle, installedApp, temporaryRoot: acceptance, observationPath: tauriObservationPath, activationTimeoutMs: 40_000, observationTimeoutMs: 40_000, ...options }); } catch (error) {
     try { lastTauriFailureDiagnostics = await collectTauriFailureDiagnostics(); } catch (diagnosticFailure) { lastTauriFailureDiagnostics = sanitize({ schema: "C0TauriFailureDiagnosticsV1", probe_error: diagnosticError(diagnosticFailure) }); }
     if (/frontmost|Launch Services process|loginwindow/i.test(error instanceof Error ? error.message : String(error))) throw blockedLiveError("installed Tauri app was not frontmost during observation", { cause: error });
     throw failedLiveError("installed Tauri app observation failed", { cause: error });
   }
   const evidencePath = recordBytes(name, observed.evidence_bytes);
   const projectionPath = record(`${name.replace(/\.png$/, "")}.json`, { rendered_text: observed.rendered_text, indicator_state: observed.indicator_state, indicator_color: observed.indicator_color, screenshot_path: evidencePath });
   return { ...observed, evidence_path: evidencePath, projection_path: projectionPath, sha256: observed.screenshot_sha256 };
 };
 const tauriRenderedProjection = (observed) => {
   const lines = observed.rendered_text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
   const find = (pattern, label) => { const line = lines.find((value) => pattern.test(value)); if (!line) productFailure(`Tauri rendered projection is missing ${label}`); return line; };
   return { daemon: find(/^connectd is (?:healthy|unavailable)$/, "daemon"), connections: find(/^(?:Unavailable while connectd is stopped|\d+ models · \d+ tool sources)$/, "connections"), catalogue: find(/^(?:Unavailable while connectd is stopped|\d+ models · \d+ tools)$/, "catalogue"), agents: find(/^(?:Unavailable while connectd is stopped|\d+ attached agents)$/, "agents"), indicator: observed.indicator_state, indicator_color: observed.indicator_color, transport: find(/^(?:Waiting for the one local owner|.+ · database owner connectd)$/, "transport") };
 };
 const healthyProjection = { daemon: "connectd is healthy", connections: "0 models · 0 tool sources", catalogue: "0 models · 0 tools", agents: "0 attached agents", indicator: "healthy", indicator_color: "rgb(136, 213, 167)", transport: "unix-domain · database owner connectd" };
 const unavailableProjection = { daemon: "connectd is unavailable", connections: "Unavailable while connectd is stopped", catalogue: "Unavailable while connectd is stopped", agents: "Unavailable while connectd is stopped", indicator: "unavailable", indicator_color: "rgb(224, 122, 122)", transport: "Waiting for the one local owner" };
 const assertEmptyProduct = (label, status) => { if (status.product.connections.models.length !== 0 || status.product.connections.toolSources.length !== 0 || status.product.catalogue.models.length !== 0 || status.product.catalogue.tools.length !== 0 || status.product.agentAccess.agents.some((agent) => agent.installed || agent.attached)) productFailure(`${label} did not observe the canonical C0 empty product`); };
 const assertProjection = (label, projection, unavailable = false) => { if (!equal(projection, unavailable ? unavailableProjection : healthyProjection)) productFailure(`${label} rendered projection did not match the canonical C0 projection`); };
 const writeActiveProof = (manifest, paths) => writeProof({ activeProofRoot, inventoryPath, evidence: paths, manifest, sanitize, now, fileSha });
 const publish = () => { if (published) throw failedLiveError("C0-LIVE proof was already published"); renameSync(activeProofRoot, proofRoot); published = true; };
let browser;
let tauriBinary;
let tauriPid;
let tauriLease;
let lastTauriFailureDiagnostics;
let recoveryTauriExecutableSha256;
let mount;
let journeyCompleted = false;
let evidence = [];
let resourceMeasurementDiagnostic;
let productionLabelPreflight;
let acceptanceObservations;
let browserUnavailableProjection;
let tauriUnavailableProjection;
let publicBrowserHandoff;
try {
  launchctl = requireEvidenceTool("launchctl");
  ps = requireEvidenceTool("ps");
  sample = requireEvidenceTool("sample");
  requireEvidenceTool("pgrep");
  requireEvidenceTool("lsof");
  sqlite3 = requireEvidenceTool("sqlite3");
  const productionLabelObservation = await productionLaunchAgentLoaded();
  const sandboxLabelObservation = await launchAgentLoaded();
  productionLabelPreflight = { production: { label_loaded: productionLabelObservation.loaded, plist_exists: existsSync(productionLaunchAgentPlist), control_socket_exists: existsSync(productionSocket), data_directory_exists: existsSync(productionData), launch_agent_plist_path: productionLaunchAgentPlist, control_socket_path: productionSocket, data_directory_path: productionData, install_destination: { path: productionInstallDestination, exists: existsSync(productionInstallDestination) } },
    sandbox: { label_loaded: sandboxLabelObservation.loaded, plist_exists: existsSync(launchAgentPlist), control_socket_exists: existsSync(socket), data_directory_exists: existsSync(data), install_destination: { path: installedApp, exists: existsSync(installedApp) } },
  };
  const preflightProbeError = [productionLabelObservation, sandboxLabelObservation].find((observation) => observation.status === "probe_error"); if (preflightProbeError) productFailure(`C0 preflight service observation failed: ${JSON.stringify(preflightProbeError)}`);
  evidence.push(record("preflight.json", productionLabelPreflight));
  if ([productionLabelPreflight.production.label_loaded, productionLabelPreflight.production.plist_exists, productionLabelPreflight.production.control_socket_exists, productionLabelPreflight.production.data_directory_exists, productionLabelPreflight.production.install_destination.exists].some(Boolean)) productFailure("C0-LIVE did not begin from clean production launchd, plist, socket, data, and install-destination state");
   if (inventory.release_status !== "Developer Preview — not notarized" || inventory.signing !== "ad-hoc" || inventory.notarization !== "not_run") productFailure("release inventory is not the C0 ad-hoc preview inventory");
   try { await run("npm", ["install", "--ignore-scripts", "--prefix", install, npmArtifact], { stdio: "pipe" }); } catch (error) { throw blockedLiveError("exact npm tarball was unavailable for installation", { cause: error }); }
   if (!existsSync(cliPath) || !lstatSync(cliPath).isSymbolicLink()) productFailure("exact npm tarball did not install the public CLI");
  const packageRoot = realpathSync(join(install, "node_modules/enclavis-connect"));
   if (fileSha(join(packageRoot, "dist/runtime/connectd-macos-arm64")) !== inventory.daemon_sidecar_sha256) productFailure("installed npm sidecar digest differs from inventory");
  await run(cliPath, ["install"]);
  let beforePid;
  try { beforePid = await waitForReadyPid(getPid, undefined, socket, 10_000, "initial connectd control socket"); } catch (error) { productFailure("initial connectd control socket did not become ready", { cause: error }); }
  const initialDaemonExecutableSha256 = await resolveExecutableSha256(beforePid, { role: "connectd" });
  const initialLockProbe = probeSqliteOwner(lockPath);
  if (initialLockProbe !== "contended") productFailure(`healthy connectd owner probe was ${initialLockProbe}, expected contended`);
   publicBrowserHandoff = await observePublicBrowserHandoff({ open: () => run(cliPath, ["open"]) });
   event("browser", "public default-browser handoff and capability redemption", "pass");
   browser = await openOwnedBrowser(true);
   if (publicBrowserHandoff.receipt.ticket_sha256 === browser.ticket_sha256) productFailure("public and owned browser tickets were not distinct");
    if (browser.rendered.statusRequests !== 1 || browser.observer.requestTrace.status !== 1 || !browser.rendered.projection?.daemon || !browser.rendered.projection?.connections || !browser.rendered.projection?.catalogue || !browser.rendered.projection?.agents) productFailure("real browser did not render its initial authenticated product-status projection");
    const browserStatus = await readPublicStatus(browser.observer);
    const initialBrowserStatusRead = browser.observer.lastStatusRead;
    assertEmptyProduct("initial browser", browserStatus);
    assertProjection("initial browser", browser.rendered.projection);
    const webAssets = webUiFiles(join(root, "apps/web/dist")).map(({ name }) => name);
    const browserUiSha = digestWebUiFiles(await browser.observer.cdp.evaluate(`Promise.all(${JSON.stringify(webAssets)}.map(async (name) => ({ name, content: await (await fetch(name === "index.html" ? "/" : "/" + name)).text() })))`));
   const initialStatusRequests = browser.rendered.statusRequests;
   const visibleCadenceBaselineStatusRequests = (await observeUi(browser.observer)).statusRequests;
  const session = await browser.observer.cdp.evaluate("sessionStorage.getItem('enclavis-connect-session')");
  const origin = new URL(browser.url).origin;
  const host = new URL(origin).host;
  const productStatusRequest = JSON.stringify({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} });
  const productStatusHeaders = { "content-type": "application/json", "content-length": Buffer.byteLength(productStatusRequest) };
  const missing = await publicHttp(`${origin}/v1/ui/action`, { method: "POST", headers: { Host: host, Origin: origin, ...productStatusHeaders }, body: productStatusRequest });
  const wrongHost = await publicHttp(`${origin}/v1/ui/action`, { method: "POST", headers: { Host: "localhost", Origin: origin, Authorization: `Bearer ${session}`, ...productStatusHeaders }, body: productStatusRequest });
  const wrongOrigin = await publicHttp(`${origin}/v1/ui/action`, { method: "POST", headers: { Host: host, Origin: "http://localhost", Authorization: `Bearer ${session}`, ...productStatusHeaders }, body: productStatusRequest });
  const getRejected = await publicHttp(`${origin}/v1/ui/action`, { method: "GET", headers: { Host: host, Origin: origin, Authorization: `Bearer ${session}` } });
  const replay = await publicHttp(`${origin}/v1/ui/session`, { method: "POST", headers: { Host: host, Origin: origin, Authorization: `Bearer ${new URL(browser.url).hash.slice("#ticket=".length)}` } });
  const neverIssued = await publicHttp(`${origin}/v1/ui/session`, { method: "POST", headers: { Host: host, Origin: origin, Authorization: `Bearer ${randomBytes(32).toString("base64url")}` } });
   if (missing.status !== 401 || wrongHost.status !== 400 || wrongOrigin.status !== 403 || getRejected.status !== 404 || replay.status !== 401 || neverIssued.status !== 401) productFailure("browser security-negative result did not fail closed");
  const expiredTicket = await issueOwnedBrowserTicket();
  const expiredUrl = `${expiredTicket.origin}/#ticket=${expiredTicket.ticket}`;
   await wait(60_500);
   const beforeHidden = await waitFor(async () => { const value = await observeUi(browser.observer); return value.statusRequests > visibleCadenceBaselineStatusRequests ? value : undefined; }, 5_000, "browser visible cadence refresh");
  const expiredOrigin = new URL(expiredUrl).origin;
  const expired = await publicHttp(`${expiredOrigin}/v1/ui/session`, { method: "POST", headers: { Host: new URL(expiredOrigin).host, Origin: expiredOrigin, Authorization: `Bearer ${new URL(expiredUrl).hash.slice("#ticket=".length)}` } });
   if (expired.status !== 401) productFailure(`expired production ticket was accepted: ${expired.status}`);
   await readPublicStatus(browser.observer);
   const foregroundBaselineStatusRead = browser.observer.lastStatusRead;
   const hiddenState = await setHidden(browser.observer);
   await wait(16_000);
   const hiddenStatusRequests = (await observeUi(browser.observer)).statusRequests;
  const hiddenEvents = [...browser.observer.lifecycleEvents];
  const activeState = await setActive(browser.observer);
   const foregroundBrowserStatus = await readPublicStatus(browser.observer, { afterGeneration: foregroundBaselineStatusRead.generation, afterCompletedRequestCount: foregroundBaselineStatusRead.completedRequestCount });
   const foregroundBrowserStatusRead = browser.observer.lastStatusRead;
   const afterForeground = await waitFor(async () => { const value = await observeUi(browser.observer); return value.statusRequests === hiddenStatusRequests + 1 && equal(value.projection, healthyProjection) ? value : undefined; }, 5_000, "browser foreground rendered projection");
    if (hiddenStatusRequests !== beforeHidden.statusRequests || afterForeground.statusRequests !== hiddenStatusRequests + 1 || browser.observer.requestTrace.inFlight !== 0 || browser.observer.requestTrace.maxInFlight > 1) productFailure("real browser visible/hidden/foreground cadence violated its one-refresh/no-overlap contract");
   assertEmptyProduct("foreground browser", foregroundBrowserStatus);
   assertProjection("foreground browser", afterForeground.projection);
  const browserRendered = browser.rendered;
  const browserRequestTrace = { ...browser.observer.requestTrace, requests: browser.observer.statusResponses.map(({ requestId, generation, outcome, httpStatus, body, probeError, failure }) => ({ request_id: requestId, generation, outcome, http_status: httpStatus, ...(body !== undefined ? { body } : { probe_error: probeError, ...(failure === undefined ? {} : { failure }) }) })) };
  event("browser", "render empty projection and authenticated status", "pass");
   event("browser", "hidden for one bounded cadence then foregrounded", { before: { visibility: beforeHidden.visibility, active: beforeHidden.active, status_requests: beforeHidden.statusRequests }, during: { visibility: hiddenState.visibility, active: hiddenState.active, status_requests: hiddenStatusRequests }, after: { visibility: activeState.visibility, active: activeState.active, status_requests: afterForeground.statusRequests }, hidden_events: hiddenEvents.map((entry) => entry.name), max_in_flight: browser.observer.requestTrace.maxInFlight });
  const browserSnapshot = { ...browserStatus, digest: sha(JSON.stringify(browserStatus)) };
  const ownedBrowserObservation = { status: "pass", browser: browser.observer.browser, ticket_sha256: browser.ticket_sha256, isolated_profile: true, owned_child: true, child_pid: browser.observer.child.pid, child_start_identity: browser.observer.start_identity, rendered_projection: browserRendered.projection, rendered_text: browserRendered.text, status_snapshot: browserStatus, owner: browserStatus.database.owner };
  await browser.observer.close(); browser = undefined;
  const afterBrowserQuitPid = await waitFor(() => getPid(), 10_000, "connectd survival after browser quit");
  if (afterBrowserQuitPid !== beforePid) productFailure("fully quitting the browser control panel changed the connectd owner");
  const browserEvidence = { host: "browser", status: "pass", observer: "Chrome CDP", public_command: "installed enclavis-connect open", public_handoff: publicBrowserHandoff.receipt, owned_render_observation: ownedBrowserObservation, rendered_projection: browserRendered.projection, foreground_rendered_projection: afterForeground.projection, rendered_text: browserRendered.text, browser_status_snapshot: browserStatus, browser_status_snapshot_digest: browserSnapshot.digest, foreground_status_snapshot: foregroundBrowserStatus, foreground_status_snapshot_digest: sha(JSON.stringify(foregroundBrowserStatus)), browser_status_owner: browserStatus.database.owner, browser_request_trace: browserRequestTrace, initial_status_requests: initialStatusRequests, initial_status_generation: initialBrowserStatusRead.generation, initial_completed_request_count: initialBrowserStatusRead.completedRequestCount, visible_cadence_baseline_status_requests: visibleCadenceBaselineStatusRequests, before_hidden_status_requests: beforeHidden.statusRequests, hidden_status_requests: hiddenStatusRequests, after_foreground_status_requests: afterForeground.statusRequests, foreground_baseline_status_requests: beforeHidden.statusRequests, foreground_baseline_status_generation: foregroundBaselineStatusRead.generation, foreground_baseline_completed_request_count: foregroundBaselineStatusRead.completedRequestCount, foreground_status_generation: foregroundBrowserStatusRead.generation, foreground_completed_request_count: foregroundBrowserStatusRead.completedRequestCount, exact_ui_build_sha256: browserUiSha };
  evidence.push(record("browser-security.json", { missing_capability: missing.status, wrong_host: wrongHost.status, wrong_origin: wrongOrigin.status, get_status_rejected: getRejected.status, replayed_ticket: replay.status, expired_ticket: expired.status, never_issued_capability: neverIssued.status, all_rejected: true }));

   let attachOutput;
   try { attachOutput = await runOwnedCommand("hdiutil", ["attach", "-nobrowse", "-readonly", dmgArtifact], { encoding: "utf8", timeoutMs: 60_000, label: "C0 attach DMG" }); } catch (error) { throw blockedLiveError("DMG prerequisite could not attach", { cause: error }); }
  mount = attachOutput.split("\n").map((line) => line.match(/\t(\/Volumes\/.*)$/)?.[1]).find(Boolean);
   if (!mount || !existsSync(join(mount, "Enclavis Connect.app"))) throw blockedLiveError("exact DMG did not mount");
   try { await runOwnedCommand("open", [mount], { stdio: "ignore", timeoutMs: 15_000, label: "C0 open mounted DMG" }); } catch (error) { throw blockedLiveError("mounted DMG could not be opened", { cause: error }); }
  const mountedApp = join(mount, "Enclavis Connect.app");
  await runOwnedCommand("ditto", [mountedApp, installedApp], { stdio: "ignore", timeoutMs: 120_000, label: "C0 copy mounted application" });
   tauriBinary = join(installedApp, "Contents/MacOS/enclavis-connect-desktop");
   const installedSidecar = join(installedApp, "Contents/MacOS/connectd");
   daemonSidecar = installedSidecar;
    const installedSizes = { app_bytes: fileSize(installedApp), tauri_executable_bytes: fileSize(tauriBinary), daemon_sidecar_bytes: fileSize(installedSidecar) };
    if (installedSizes.app_bytes !== inventory.sizes.app_bytes || installedSizes.tauri_executable_bytes !== inventory.sizes.tauri_executable_bytes || installedSizes.daemon_sidecar_bytes !== inventory.sizes.daemon_sidecar_bytes) productFailure("installed Tauri application sizes differ from inventory");
   if (fileSha(installedSidecar) !== inventory.daemon_sidecar_sha256) productFailure("installed DMG sidecar digest differs from inventory");
   tauriScreenshotName = "tauri-refresh-proof.png"; await launchTauri();
  tauriPid = await waitFor(() => getTauriPid(tauriBinary), 10_000, "initial installed Tauri process");
  tauriLease = await getTauriLease(tauriBinary, tauriPid);
  const tauriRendered = await observeInstalledTauri(tauriScreenshotName, undefined, { expectedProcessId: tauriPid });
   evidence.push(tauriRendered.evidence_path, tauriRendered.projection_path);
   const tauriStatus = tauriRendered.status_snapshot;
   const initialTauriExecutableSha256 = await resolveExecutableSha256(tauriRendered.process_id);
   const initialTauriRenderedProjection = tauriRenderedProjection(tauriRendered);
   if (!equal(browserStatus.product, tauriStatus?.product) || !equal(browserRendered.projection, initialTauriRenderedProjection)) productFailure("initial browser and Tauri product and rendered projections disagree");
   assertEmptyProduct("initial Tauri", tauriStatus);
   assertProjection("initial Tauri", initialTauriRenderedProjection);
    if (!tauriStatus?.database || tauriStatus.database.owner !== "connectd") productFailure("installed Launch Services Tauri app did not observe the one connectd owner");
   const instrumentedOwnedWebkitPids = await attributedWebkitPids(tauriPid);
   await stopTauri(tauriBinary); tauriPid = undefined; tauriLease = undefined;
   await waitForOwnedWebkitToDisappear(instrumentedOwnedWebkitPids);
   await launchTauri({ instrumented: false });
   tauriPid = await waitFor(() => getTauriPid(tauriBinary), 10_000, "measurement installed Tauri process");
   let integratedResourceMeasurement;
    try {
      integratedResourceMeasurement = await measureIdleResources(c0ResourceMeasurementOptions({ appPid: tauriPid, registrationName: testRegistrationName }));
    } catch (error) {
     if (!error?.report || !error?.diagnostic) throw failedLiveError("idle resource measurement exited without a validator-reconciled report", { cause: error });
     resourceMeasurementDiagnostic = error.diagnostic;
     evidence.push(record("resource-measurement.json", resourceMeasurementDiagnostic));
       throw error;
    }
   evidence.push(record("resource-measurement.json", integratedResourceMeasurement));
   const measurementOwnedWebkitPids = await attributedWebkitPids(tauriPid);
   await stopTauri(tauriBinary); tauriPid = undefined; tauriLease = undefined;
    await waitForOwnedWebkitToDisappear(measurementOwnedWebkitPids);
    await launchTauri();
    tauriPid = await waitFor(() => getTauriPid(tauriBinary), 10_000, "evidence installed Tauri process");
    tauriLease = await getTauriLease(tauriBinary, tauriPid);
    const tauriCadenceBaseline = await observeTauriUi({ screenshotPath: tauriScreenshot(tauriScreenshotName), allowedRoot: acceptance, installedApp, temporaryRoot: acceptance, observationPath: tauriObservationPath, observationTimeoutMs: 5_000, activate: false, expectedProcessId: tauriPid });
     const tauriSnapshot = { ...tauriStatus, digest: sha(JSON.stringify(tauriStatus)) };
    const tauriBeforeHidden = tauriCadenceBaseline.refresh_count;
    if (tauriBeforeHidden !== 1) productFailure(`installed Tauri fresh-process baseline refresh count was not exactly 1: ${tauriBeforeHidden}`);
    const refreshProcessId = tauriCadenceBaseline.process_id;
    const tauriBackground = await backgroundTauriUi(installedApp, acceptance); await wait(16_000);
    const tauriHidden = await observeTauriUi({ screenshotPath: tauriScreenshot(tauriScreenshotName), allowedRoot: acceptance, installedApp, temporaryRoot: acceptance, observationPath: tauriObservationPath, observationTimeoutMs: 5_000, activate: false, expectedProcessId: refreshProcessId, expectedRefreshCount: tauriBeforeHidden });
    if (tauriHidden.process_id !== refreshProcessId || tauriHidden.refresh_count !== tauriBeforeHidden) productFailure("Tauri background refresh changed the bound process or count");
    const tauriForeground = await observeTauriUi({ screenshotPath: tauriScreenshot(tauriScreenshotName), allowedRoot: acceptance, installedApp, temporaryRoot: acceptance, observationPath: tauriObservationPath, observationTimeoutMs: 5_000, expectedProcessId: refreshProcessId, expectedRefreshCount: tauriBeforeHidden + 1 });
   const foregroundTauriRefresh = tauriForeground.refresh_count;
    if (tauriForeground.process_id !== refreshProcessId || foregroundTauriRefresh !== tauriBeforeHidden + 1) productFailure(`Tauri background/foreground refresh count was not exactly one foreground refresh: ${tauriBeforeHidden} -> ${foregroundTauriRefresh}`);
    const foregroundStatusSnapshotPresent = tauriForeground.status_snapshot !== null && typeof tauriForeground.status_snapshot === "object" && !Array.isArray(tauriForeground.status_snapshot);
    if (tauriForeground.indicator_state !== "healthy" || !foregroundStatusSnapshotPresent || tauriForeground.status_snapshot.product?.daemon?.status !== "healthy") productFailure("Tauri foreground refresh did not produce a healthy frame with a healthy status snapshot");
   const foregroundTauriRenderedProjection = tauriRenderedProjection(tauriForeground);
   assertEmptyProduct("foreground Tauri", tauriForeground.status_snapshot);
   assertProjection("foreground Tauri", foregroundTauriRenderedProjection);
   evidence.push(record("tauri-ui.json", { host: "tauri", status: "pass", rendered_text: tauriRendered.rendered_text, launch_services: "open -na <installed-app>", rendered_projection: initialTauriRenderedProjection, foreground_rendered_projection: foregroundTauriRenderedProjection, rendered_window_title: tauriRendered.window_title, status_snapshot: tauriStatus, refresh_process_id: refreshProcessId, refresh_process_id_after_hidden: tauriHidden.process_id, refresh_process_id_after_foreground: tauriForeground.process_id, refresh_count_before_background: tauriBeforeHidden, refresh_count_after_hidden: tauriHidden.refresh_count, refresh_count_after_foreground: foregroundTauriRefresh, screenshot_refresh_count: tauriRendered.refresh_count, screenshot_captured_at_refresh_count: tauriRendered.screenshot_captured_at_refresh_count, foreground_screenshot_captured_at_refresh_count: tauriForeground.screenshot_captured_at_refresh_count, foreground_indicator_state: tauriForeground.indicator_state, foreground_status_snapshot_present: foregroundStatusSnapshotPresent, foreground_status_snapshot: tauriForeground.status_snapshot, foreground_status_snapshot_digest: sha(JSON.stringify(tauriForeground.status_snapshot)), screenshot_evidence: tauriRendered.evidence_path, screenshot_sha256: tauriRendered.sha256, exact_app_executable_sha256: initialTauriExecutableSha256, exact_sidecar_sha256: initialDaemonExecutableSha256, exact_ui_build_sha256: tauriRendered.ui_build_sha256, tauri_status_snapshot_digest: tauriSnapshot.digest, indicator_state: tauriRendered.indicator_state }));
  event("tauri", "Launch Services launch and rendered projection", "pass");
   event("tauri", "backgrounded for one bounded cadence then foregrounded", { background_frontmost: tauriBackground.frontmost_name, refresh_process_id: refreshProcessId, refresh_count_before_background: tauriBeforeHidden, refresh_count_after_hidden: tauriHidden.refresh_count, refresh_count_after_foreground: foregroundTauriRefresh, no_periodic_refresh_observable: true });

  await killLaunchdOwner(beforePid);
   let recoveredPid;
  try { recoveredPid = await waitForReadyPid(getPid, beforePid, socket, 15_000, "connectd recovery control socket"); } catch (error) { productFailure("connectd recovery control socket did not become ready", { cause: error }); }
  const recoveryDaemonExecutableSha256 = await resolveExecutableSha256(recoveredPid, { role: "connectd" });
  const recoveryLockProbe = probeSqliteOwner(lockPath);
  if (recoveryLockProbe !== "contended") productFailure(`recovered connectd owner probe was ${recoveryLockProbe}, expected contended`);
  const recoveryNetwork = await networkConnections([recoveredPid], recoveredPid);
    await stopTauri(tauriBinary); tauriPid = undefined; tauriLease = undefined;
   const recoveredBrowser = await openOwnedBrowser(true);
    let recoveredBrowserStatus;
    let recoveredBrowserRendered;
    let recoveredTauri;
    let recoveredTauriRenderedProjection;
   try {
      tauriScreenshotName = "tauri-recovered.png"; await launchTauri(); tauriPid = await waitFor(() => getTauriPid(tauriBinary), 10_000, "recovered installed Tauri process"); tauriLease = await getTauriLease(tauriBinary, tauriPid);
      recoveredTauri = await observeInstalledTauri("tauri-recovered.png", undefined, { expectedProcessId: tauriPid });
      recoveryTauriExecutableSha256 = await resolveExecutableSha256(recoveredTauri.process_id);
    evidence.push(recoveredTauri.evidence_path, recoveredTauri.projection_path);
      recoveredBrowserStatus = await readPublicStatus(recoveredBrowser.observer);
      recoveredBrowserRendered = recoveredBrowser.rendered;
      recoveredTauriRenderedProjection = tauriRenderedProjection(recoveredTauri);
      assertEmptyProduct("recovery browser", recoveredBrowserStatus);
      assertEmptyProduct("recovery Tauri", recoveredTauri.status_snapshot);
      assertProjection("recovery browser", recoveredBrowserRendered.projection);
      assertProjection("recovery Tauri", recoveredTauriRenderedProjection);
      if (!equal(recoveredBrowserStatus.product, recoveredTauri.status_snapshot?.product) || !equal(recoveredBrowserRendered.projection, recoveredTauriRenderedProjection)) productFailure("recovered browser and Tauri product and rendered projections disagree");
      if (recoveredBrowserStatus.database.owner !== "connectd" || recoveredBrowserStatus.product.daemon.status !== "healthy" || recoveredBrowserRendered.projection.indicator !== "healthy" || recoveredBrowserRendered.projection.daemon !== "connectd is healthy" || recoveredBrowserRendered.projection.connections !== "0 models · 0 tool sources" || recoveredBrowserRendered.projection.catalogue !== "0 models · 0 tools" || recoveredBrowserRendered.projection.agents !== "0 attached agents" || recoveredTauri.status_snapshot?.database?.owner !== "connectd" || recoveredTauri.status_snapshot?.product?.daemon?.status !== "healthy" || recoveredTauri.indicator_state !== "healthy" || !recoveredTauri.rendered) productFailure("kill/recovery did not restore both public host projections");
   } finally { await recoveredBrowser.observer.close().catch(() => undefined); }
  const afterTauriQuitPid = await stopTauri(tauriBinary).then(() => getPid());
   if (afterTauriQuitPid !== recoveredPid) productFailure("fully quitting the Tauri control panel changed the connectd owner");
   const recoveryObject = { browser_status_snapshot: recoveredBrowserStatus, browser_rendered_projection: recoveredBrowserRendered.projection, tauri_status_snapshot: recoveredTauri.status_snapshot, tauri_rendered_projection: recoveredTauriRenderedProjection };
   evidence.push(record("lifecycle.json", { owner_before_pid: beforePid, owner_after_browser_quit_pid: afterBrowserQuitPid, recovered_pid: recoveredPid, owner_after_tauri_quit_pid: afterTauriQuitPid, daemon_kill_recovery: true, browser_and_tauri_reopened_after_recovery: true, browser_quit_survives: true, tauri_quit_survives: true, tauri_forced_quit_after_grace: tauriForcedQuit, preserved_projection: true, database_owner: "connectd", recovery: recoveryObject }));

  await run(cliPath, ["install"]);
   const browserPreserve = await openOwnedBrowser(true);
    let browserPreserveState;
    let browserPreserveFacts;
   try {
       await clickUi(browserPreserve.observer, "uninstall-preserve"); await waitForStoppedWithState(getPid, preserveCleanupFacts, preserveCleanupComplete, 40_000, "browser uninstall-preserve completion"); browserPreserveFacts = await preserveCleanupFacts(); browserPreserveState = preserveCleanupComplete(browserPreserveFacts);
   } finally { await browserPreserve.observer.close().catch(() => undefined); }
  browser = undefined;
     await waitForStoppedWithState(getPid, preserveCleanupFacts, preserveCleanupComplete, 40_000, "browser uninstall-preserve terminal state");
  const terminalLockProbe = probeSqliteOwner(lockPath);
  if (terminalLockProbe !== "acquired") productFailure(`terminal connectd owner probe was ${terminalLockProbe}, expected acquired`);
   if (!existsSync(join(data, "connect.sqlite"))) productFailure("browser uninstall-preserve did not preserve state");
  event("browser", "uninstall-preserve via rendered UI", { state_preserved: browserPreserveState });
  await run(cliPath, ["install"]);
   const browserRemove = await openOwnedBrowser(true);
    let browserRemoveState;
    let browserRemoveFacts;
   try {
       await clickUi(browserRemove.observer, "uninstall-remove"); await waitForStoppedWithState(getPid, removeCleanupFacts, removeCleanupComplete, 40_000, "browser uninstall-remove completion"); browserRemoveFacts = await removeCleanupFacts(); browserRemoveState = removeCleanupComplete(browserRemoveFacts);
     const browserUnavailable = await waitFor(async () => { const value = await observeUi(browserRemove.observer); return value.projection.indicator === "unavailable" && value.projection.daemon === "connectd is unavailable" ? value : undefined; }, 20_000, "browser unavailable indicator render");
     browserUnavailableProjection = browserUnavailable.projection;
     assertProjection("unavailable browser", browserUnavailableProjection, true);
     evidence.push(record("public-browser.json", { ...browserEvidence, unavailable_status_snapshot: null, unavailable_rendered_projection: browserUnavailableProjection }));
   } finally { await browserRemove.observer.close().catch(() => undefined); }
     await waitForStoppedWithState(getPid, removeCleanupFacts, removeCleanupComplete, 40_000, "browser uninstall-remove terminal state");
    if (!removeCleanupComplete(await removeCleanupFacts())) productFailure("browser uninstall-remove did not remove Connect-owned state");
  event("browser", "uninstall-remove via rendered UI", { state_removed: browserRemoveState });

  await run(cliPath, ["install"]);
   lastLifecycleOutcome = undefined; tauriScreenshotName = "tauri-preserve.png"; await launchTauri({ args: ["--c0-lifecycle=uninstall-preserve"] }); await waitForStoppedWithState(getPid, preserveCleanupFacts, preserveCleanupComplete, 40_000, "Tauri uninstall-preserve completion", undefined, () => readTauriLifecycleOutcome("uninstall --preserve"), "uninstall --preserve");
  const tauriPreserve = await observeInstalledTauri(tauriScreenshotName);
   evidence.push(tauriPreserve.evidence_path, tauriPreserve.projection_path);
  await stopTauri(tauriBinary); tauriPid = undefined; tauriLease = undefined;
   const tauriPreserveFacts = await preserveCleanupFacts();
   const tauriPreserveState = preserveCleanupComplete(tauriPreserveFacts);
   if (!tauriPreserveState) productFailure("Tauri uninstall-preserve did not preserve state");
  await run(cliPath, ["install"]);
    lastLifecycleOutcome = undefined; tauriScreenshotName = "tauri-remove.png"; await launchTauri({ args: ["--c0-lifecycle=uninstall-remove"] }); await waitForStoppedWithState(getPid, removeCleanupFacts, removeCleanupComplete, 40_000, "Tauri uninstall-remove completion", undefined, () => readTauriLifecycleOutcome("uninstall --remove"), "uninstall --remove");
  const tauriRemove = await observeInstalledTauri(tauriScreenshotName);
   evidence.push(tauriRemove.evidence_path, tauriRemove.projection_path);
  await stopTauri(tauriBinary); tauriPid = undefined; tauriLease = undefined;
    const tauriRemoveFacts = await removeCleanupFacts();
    const tauriRemoveState = removeCleanupComplete(tauriRemoveFacts);
   if (!tauriRemoveState) productFailure("Tauri uninstall-remove did not remove Connect-owned state");
    const tauriEvidence = JSON.parse(readFileSync(join(activeProofRoot, "evidence/tauri-ui.json"), "utf8")); tauriUnavailableProjection = tauriRenderedProjection(tauriRemove); assertProjection("unavailable Tauri", tauriUnavailableProjection, true); tauriEvidence.unavailable_status_snapshot = null; tauriEvidence.unavailable_rendered_projection = tauriUnavailableProjection; record("tauri-ui.json", tauriEvidence);

    const npxEnvironment = { ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("ENCLAVIS_CONNECT_"))), ENCLAVIS_CONNECT_NPX_ACCEPTANCE_ROOT: npxAcceptanceRoot };
    const npxProof = JSON.parse(await runOwnedCommand(process.execPath, [join(root, "scripts/npx-real-browser-open-smoke.mjs"), npmArtifact], { cwd: root, env: npxEnvironment, maxBuffer: 32 * 1024 * 1024, timeoutMs: 180_000, gracefulMs: 2_000, hardMs: 2_000, label: "C0 npx real-browser smoke stage" }));
   evidence.push(record("npx-real-browser-open.json", npxProof));
    const terminalFacts = await removeCleanupFacts();
    evidence.push(record("cleanup.json", { browser_preserve: browserPreserveState, browser_remove: browserRemoveState, tauri_preserve: tauriPreserveState, tauri_remove: tauriRemoveState, browser_preserve_facts: browserPreserveFacts, browser_remove_facts: browserRemoveFacts, tauri_preserve_facts: tauriPreserveFacts, tauri_remove_facts: tauriRemoveFacts, terminal_facts: terminalFacts, state_preserved_then_removed: browserPreserveState && browserRemoveState, public_ui_actions_completed: browserPreserveState && browserRemoveState && tauriPreserveState && tauriRemoveState }));
    const measuredTauriExecutableSha256 = integratedResourceMeasurement.before.find((sample) => sample.pid === integratedResourceMeasurement.app_pid)?.executable_sha256;
    if (measuredTauriExecutableSha256 !== inventory.app_executable_sha256) productFailure("resource measurement did not capture the packaged Tauri executable identity");
    acceptanceObservations = { preflight: productionLabelPreflight, lock_probes: { initial: initialLockProbe, recovery: recoveryLockProbe, terminal: terminalLockProbe }, listener_observations: { initial: { daemon_pid: integratedResourceMeasurement.daemon_pid, available: integratedResourceMeasurement.network.available, count: integratedResourceMeasurement.network.count, observed_count: integratedResourceMeasurement.network.observed_count, allowed_loopback_count: integratedResourceMeasurement.network.allowed_loopback_count, connections: integratedResourceMeasurement.network.connections, observations: integratedResourceMeasurement.network.observations }, recovery: { daemon_pid: recoveredPid, available: recoveryNetwork.available, count: recoveryNetwork.count, observed_count: recoveryNetwork.observed_count, allowed_loopback_count: recoveryNetwork.allowed_loopback_count, connections: recoveryNetwork.connections, observations: recoveryNetwork.observations } }, process_executable_hashes: { initial: { tauri: { pid: integratedResourceMeasurement.app_pid, sha256: measuredTauriExecutableSha256 }, daemon: { pid: beforePid, sha256: initialDaemonExecutableSha256 } }, recovery: { tauri: { pid: recoveredTauri.process_id, sha256: recoveryTauriExecutableSha256 }, daemon: { pid: recoveredPid, sha256: recoveryDaemonExecutableSha256 } } } };
    evidence.push(record("acceptance-observations.json", acceptanceObservations));
     evidence.push(record("owner-snapshots.json", { browser: { digest: browserStatus.database.owner === "connectd" ? sha(JSON.stringify(browserStatus)) : "", daemon_status: browserStatus.product.daemon.status, indicator_state: browserRendered.projection.indicator }, tauri: { digest: sha(JSON.stringify(tauriStatus)), daemon_status: tauriStatus.product.daemon.status, indicator_state: tauriRendered.indicator_state }, recovery: { digest: sha(JSON.stringify(recoveryObject)) } }));
    evidence.push(record("public-transcript.json", { schema: "C0PublicTranscriptV3", started_at: startedAt, events: transcript, command_forms: ["npm install <exact-tgz>", "installed enclavis-connect open", "npx --yes --package <exact-tgz> -- enclavis-connect open", "open -na <installed-app>"], all_paths_redacted: true }));
    evidence.push(record("release.json", { release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, c5_claim_eligible: false, artifact_sizes: inventory.sizes, dmg_sha256: inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg")).sha256, npm_sha256: inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz")).sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 }));
  const idleBehavior = { schema: "C0IdleRefreshBehaviorV1", status: "pass", hidden_periodic_calls: 0, overlap_calls: browserRequestTrace.maxInFlight };
  journeyCompleted = true;
     writeActiveProof({ milestone: "C0-LIVE", commit_sha: inventory.source_commit, plan_sha256: fileSha(join(root, "docs/PLAN.md")), artifact_set_sha256: inventory.artifact_set_sha256, expires_at: new Date(Date.now() + 30 * 86400000).toISOString(), operator: process.env.C0_LIVE_OPERATOR ?? "implementation-worker", started_at: startedAt, finished_at: now(), verdict: "pass", artifacts: { dmg_sha256: inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg")).sha256, npm_sha256: inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz")).sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 }, artifact_sizes: inventory.sizes, idle_behavior: idleBehavior, release: { status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, c5_claim_eligible: false }, host_adapters: { browser: { status: "pass", database_owner: "connectd", ui_build_sha256: browserUiSha, rendered_projection: browserRendered.projection, foreground_rendered_projection: browserEvidence.foreground_rendered_projection, unavailable_rendered_projection: browserUnavailableProjection, real_browser_observer: "Chrome CDP" }, tauri: { status: "pass", database_owner: "connectd", ui_build_sha256: tauriRendered.ui_build_sha256, rendered_projection: initialTauriRenderedProjection, foreground_rendered_projection: foregroundTauriRenderedProjection, unavailable_rendered_projection: tauriUnavailableProjection, launch_services: true } }, security_negative: { missing_capability: "rejected", wrong_host: "rejected", wrong_origin: "rejected", expired_ticket: "rejected", replayed_ticket: "rejected", get_status: "rejected", never_issued_capability: "rejected" }, lifecycle: { single_owner: true, recovery: true, reload_preserves_state: true, state_preserved: true, cleanup_preserve: true, cleanup_remove: true, command_exit_no_second_owner: true, daemon_survived_browser_quit: true, daemon_survived_tauri_quit: true, browser_hidden_no_periodic: true, tauri_background_no_periodic: true }, acceptance_observations: acceptanceObservations }, evidence);
   await runOwnedCommand(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), join(root, "docs/live-proof"), "--require-pass", "--bundle-root", activeProofRoot, "--artifact-root", root], { cwd: root, stdio: "inherit", timeoutMs: 120_000, label: "C0 validate staged live proof" });
   publish();
  console.log(JSON.stringify({ verdict: "pass", proof: proofRoot, artifact_set_sha256: inventory.artifact_set_sha256 }));
  } catch (error) {
    if (published) throw error;
     const detail = error instanceof Error ? error.message : String(error);
      if (error?.last_observed_state !== undefined) lastCleanupFacts = error.last_observed_state;
      if (error?.last_lifecycle_outcome !== undefined) lastLifecycleOutcome = error.last_lifecycle_outcome;
      const discriminatorFacts = await cleanupDiscriminatorFacts().catch((discriminatorError) => ({ probe_error: diagnosticError(discriminatorError), tauri_sidecar_result: lastLifecycleOutcome }));
      const classifiedError = error?.verdict ? error : failedLiveError(detail, { cause: error });
      const verdict = classifiedError.verdict === "blocked" ? "blocked" : "fail";
     await finalizeBlockedProof({
       detail,
       verdict,
       evidence,
        recordFailure: () => record("failure.json", { error: detail, serialized_error: serializeLiveFailure(classifiedError), last_observed_cleanup_facts: lastCleanupFacts ?? null, discriminator_facts: discriminatorFacts, tauri_failure_diagnostics: lastTauriFailureDiagnostics ?? null, artifact_set_sha256: inventory.artifact_set_sha256, production_label_preflight: { observed: productionLabelPreflight ?? null, label: productionLaunchLabel }, executed_at: now() }),
        writeProof: (attemptEvidence) => writeActiveProof({ milestone: "C0-LIVE", commit_sha: inventory.source_commit, plan_sha256: fileSha(join(root, "docs/PLAN.md")), artifact_set_sha256: inventory.artifact_set_sha256, expires_at: new Date(Date.now() + 30 * 86400000).toISOString(), operator: process.env.C0_LIVE_OPERATOR ?? "implementation-worker", started_at: startedAt, finished_at: now(), verdict, ...(resourceMeasurementDiagnostic ? { resource_measurement_diagnostic: resourceMeasurementDiagnostic } : {}), blockers: [{ code: journeyCompleted ? "LIVE_PROOF_VALIDATION" : "LIVE_EXECUTION", detail: journeyCompleted ? `C0-LIVE journey completed, but post-journey proof validation failed: ${detail}` : `C0-LIVE journey failed: ${detail}`, observedAt: now(), executed: true }], executed_attempts: attemptEvidence, unexecuted_requirements: journeyCompleted ? ["produce a valid C0-LIVE proof bundle"] : ["complete corrected integrated C0-LIVE journey"] }, attemptEvidence),
       validate: () => runOwnedCommand(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), join(root, "docs/live-proof"), "--bundle-root", activeProofRoot], { cwd: root, stdio: "inherit", timeoutMs: 120_000, label: `C0 validate staged ${verdict} proof` }),
        publish: () => { if (published) throw failedLiveError("C0-LIVE proof was already published"); if (verdict !== "pass") { mkdirSync(join(root, "docs/live-proof/C0/attempts", inventory.artifact_set_sha256), { recursive: true }); renameSync(activeProofRoot, attemptRoot); } else renameSync(activeProofRoot, proofRoot); published = true; },
     });
  } finally {
   if (!published) rmSync(activeProofRoot, { recursive: true, force: true });
   rmSync(stagingContainer, { recursive: true, force: true });
  if (browser) await browser.observer.close().catch(() => undefined);
  if (tauriBinary) await stopTauri(tauriBinary).catch(() => undefined);
  if (mount) { try { await runOwnedCommand("hdiutil", ["detach", mount], { stdio: "ignore", timeoutMs: 60_000, label: "C0 detach DMG" }); } catch {} }
  if (existsSync(cliPath)) { try { await run(cliPath, ["uninstall", "--remove"]); } catch {} }
  removeOwnedDirectory(npxAcceptanceRoot, "enclavis-connect-npx-browser-");
  removeOwnedDirectory(acceptance, "enclavis-connect-c0-live-");
  }
};

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname)) await main();
