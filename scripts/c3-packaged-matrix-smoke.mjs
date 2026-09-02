/**
 * C3 packaged starter-agent matrix runner.
 *
 * Admission is intentionally separate from execution: the accepted C2 proof
 * and both release inventories are verified before either packaged service is
 * started.  A C3 result is never a claim of C3-LIVE acceptance; missing
 * binaries, model credentials, or uncertified agent surfaces remain blocked.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnOwnedChild, terminateOwnedChild, requestText } from "./bounded-io.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const requiredAgents = ["pi", "hermes", "claude-code", "codex", "opencode", "grok-build", "kimi-code", "kilo-code", "cursor-cli", "droid", "deepseek-harness"];
const blocked = (reason) => ({ status: "blocked", c3_live_claim: false, reason });
const errorText = (error) => [error?.message, error?.stderr, error?.stdout].map((value) => typeof value === "string" ? value : value?.toString?.("utf8") ?? "").filter(Boolean).join(" ");
const failureMessage = (error) => {
  if (!(error instanceof AggregateError)) return errorText(error).replace(/\s+/g, " ").trim().slice(0, 512);
  const summary = errorText(error).replace(/\s+/g, " ").trim();
  const causes = error.errors.map(failureMessage).filter(Boolean).join(" | ");
  return [summary, causes && `causes: ${causes}`].filter(Boolean).join("; ");
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => { const stat = lstatSync(path); if (stat.isFile()) return sha256(readFileSync(path)); if (!stat.isDirectory()) throw new Error(`artifact is not a regular file or directory: ${path}`); return sha256(readdirSync(path).sort().map((name) => `${name}\0${fileHash(join(path, name))}`).join("\0")); };
const json = (path, label) => { if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`); try { return JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error(`${label} is not JSON: ${path}`); } };
const arg = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const currentCommit = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const inventoryDigest = (value) => sha256(JSON.stringify({ schema: value.schema, platform: value.platform, source_commit: value.source_commit, release_status: value.release_status, signing: value.signing, notarization: value.notarization, resource_profile_sha256: value.resource_profile_sha256, artifacts: value.artifacts, app_executable_sha256: value.app_executable_sha256, daemon_sidecar_sha256: value.daemon_sidecar_sha256, ui_build_sha256: value.ui_build_sha256, sizes: value.sizes }));
const artifactEntries = (inventory) => inventory.artifacts?.filter((entry) => entry?.relative_path?.constructor === String && entry?.sha256?.constructor === String) ?? [];
const verifyInventory = (inventoryPath, artifactRoot, label, commit) => {
  if (!inventoryPath || !artifactRoot) throw new Error(`${label} inventory and artifact root are required`);
  const inventory = json(inventoryPath, `${label} inventory`);
  if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.platform !== "darwin-arm64" || (commit !== undefined && inventory.source_commit !== commit) || inventory.artifact_set_sha256 !== inventoryDigest(inventory)) throw new Error(`${label} inventory is not bound to the expected source commit and digest`);
  for (const entry of artifactEntries(inventory)) { const path = join(artifactRoot, entry.relative_path); if (!existsSync(path) || fileHash(path) !== entry.sha256) throw new Error(`${label} artifact digest differs from inventory: ${entry.relative_path}`); }
  const npm = artifactEntries(inventory).find((entry) => entry.relative_path.endsWith(".tgz")); const dmg = artifactEntries(inventory).find((entry) => entry.relative_path.endsWith(".dmg"));
  if (!npm || !dmg || !/^[0-9a-f]{64}$/.test(inventory.daemon_sidecar_sha256 ?? "")) throw new Error(`${label} inventory does not bind npm, DMG, and daemon artifacts`);
  return { inventory, npm: join(artifactRoot, npm.relative_path), dmg: join(artifactRoot, dmg.relative_path) };
};

export const requiredC3Agents = requiredAgents;
export const matrixVerdict = (agents) => agents.some((agent) => agent.status === "blocked") ? "blocked" : agents.some((agent) => agent.status === "failed") ? "failed" : agents.every((agent) => agent.status === "pass") ? "pass" : "blocked";

const validateC2Pass = (proofRoot, artifactRoot) => {
  if (!proofRoot || !artifactRoot) throw new Error("C3 requires --c2-proof-root and --c2-artifact-root for an accepted C2-LIVE proof");
  const proofBase = join(proofRoot, "..", "..");
  const output = execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), proofBase, "--milestone", "C2-LIVE", "--require-pass", "--bundle-root", proofRoot, "--artifact-root", artifactRoot], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!output.includes("pass=1") || !output.includes("fail=0")) throw new Error("accepted C2 proof did not validate as one pass");
};

const installPackage = (npm, prefix, label) => {
  mkdirSync(prefix, { recursive: true, mode: 0o700 });
  execFileSync("npm", ["install", "--ignore-scripts", "--prefix", prefix, npm], { cwd: root, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  const cli = join(prefix, "node_modules", ".bin", "enclavis-connect"); const sidecar = join(prefix, "node_modules", "enclavis-connect", "dist", "runtime", "connectd-macos-arm64");
  if (!existsSync(cli) || !existsSync(sidecar)) throw new Error(`${label} npm install did not produce its CLI and daemon sidecar`);
  return { cli, sidecar };
};

const copyDmgApp = (dmg, destination) => {
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const mounted = execFileSync("hdiutil", ["attach", "-nobrowse", "-readonly", dmg], { cwd: root, encoding: "utf8", timeout: 60_000 }).split("\n").map((line) => line.match(/\t(\/Volumes\/.*)$/)?.[1]).find(Boolean);
  if (!mounted) throw new Error("candidate DMG did not mount");
  try { const app = join(mounted, "Enclavis Connect.app"); if (!existsSync(app)) throw new Error("candidate DMG did not contain Enclavis Connect.app"); execFileSync("ditto", [app, join(destination, "Enclavis Connect.app")], { cwd: root, timeout: 120_000 }); }
  finally { execFileSync("hdiutil", ["detach", mounted], { cwd: root, timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] }); }
};

const statusFrom = (cli, environment) => { try { return JSON.parse(execFileSync(cli, ["status"], { cwd: environment.HOME, env: environment, encoding: "utf8", timeout: 30_000 })); } catch { return undefined; } };
const waitHealthy = async (cli, environment, label) => { const deadline = Date.now() + 60_000; while (Date.now() < deadline) { const status = statusFrom(cli, environment); if (status?.database?.owner === "connectd" && status.product?.daemon?.status === "healthy") return status; await new Promise((resolve) => setTimeout(resolve, 250)); } throw new Error(`${label} daemon did not become healthy`); };
const stopOwned = (cli, environment) => { execFileSync(cli, ["stop"], { cwd: environment.HOME, env: environment, stdio: ["ignore", "pipe", "pipe"], timeout: 45_000 }); };
const uninstallOwned = (target) => {
  execFileSync(target.cli, ["uninstall", "--remove"], { cwd: target.environment.HOME, env: target.environment, stdio: ["ignore", "pipe", "pipe"], timeout: 45_000 });
  if (existsSync(target.plist) || existsSync(target.environment.ENCLAVIS_CONNECT_DATA_DIR)) throw new Error(`exact test LaunchAgent teardown left owned state for ${target.label}`);
  const service = `gui/${process.getuid?.() ?? ""}/${target.label}`;
  let loaded = false;
  try { execFileSync("/bin/launchctl", ["print", service], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 5_000 }); loaded = true; }
  catch (error) {
    const diagnostic = error?.stderr?.toString?.("utf8") ?? "";
    const notFound = error?.signal == null && error?.code !== "ETIMEDOUT" && Number.isInteger(error?.status) && /could not find (?:service|specified service)|no such service|service .*not found|unknown service/i.test(diagnostic) && diagnostic.includes(target.label);
    if (!notFound) throw new Error(`exact test LaunchAgent absence probe failed for ${target.label}: ${failureMessage(error)}`, { cause: error });
  }
  if (loaded) throw new Error(`exact test LaunchAgent teardown left ${target.label} loaded`);
};
const waitFor = async (label, read, predicate, timeoutMs = 120_000) => { const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) { const value = await read(); if (predicate(value)) return value; await new Promise((resolve) => setTimeout(resolve, 250)); } throw new Error(`${label} did not settle`); };
const pageState = (observer) => observer.cdp.evaluate(`JSON.stringify({ sources: [...document.querySelectorAll("#connection-list li")].map((row) => row.textContent.replace(/\\s+/g, " ").trim()), modelPlan: document.querySelector("#model-plan")?.hidden === false, toolPlan: document.querySelector("#tool-plan")?.hidden === false, modelMessage: document.querySelector("#model-message")?.textContent ?? "", toolMessage: document.querySelector("#tool-message")?.textContent ?? "" })`).then((value) => JSON.parse(value));
export const c3ReplayConfig = (environment = process.env) => {
  const model = { endpoint: environment.C2_LIVE_MODEL_ENDPOINT, provider: environment.C2_LIVE_MODEL_PROVIDER, name: environment.C2_LIVE_MODEL_NAME, keyPath: environment.C2_LIVE_MODEL_KEY_FILE };
  const tool = { source: environment.C2_LIVE_TOOL_SOURCE, name: environment.C2_LIVE_TOOL_NAME ?? "C2 upgrade tools" };
  if (!model.endpoint || !model.provider || !model.name || !tool.source?.startsWith("http")) throw new Error("C3 C2-state replay requires C2_LIVE_MODEL_ENDPOINT, C2_LIVE_MODEL_PROVIDER, C2_LIVE_MODEL_NAME, and C2_LIVE_TOOL_SOURCE");
  if (!/^https?:\/\//.test(tool.source)) throw new Error("C3 C2-state replay tool source must use HTTP(S)");
  return { model, tool };
};
const replayConfig = () => {
  const { model, tool } = c3ReplayConfig();
  const key = model.keyPath === undefined ? undefined : readFileSync(model.keyPath, "utf8").trim();
  if (model.keyPath !== undefined && !key) throw new Error("C3 C2-state replay model credential is empty");
  return { model, tool, key };
};
const fill = (observer, fields) => observer.cdp.evaluate(`(() => { const set = (id, value) => { const input = document.getElementById(id); if (!input) throw new Error("missing Desktop field"); input.value = value; }; ${Object.entries(fields).map(([id, value]) => `set(${JSON.stringify(id)}, ${JSON.stringify(value)});`).join(" ")} })()`);
const replayC2State = async (socket) => {
  const config = replayConfig();
  const ticket = JSON.parse((await requestText({ label: "C3 C2-state browser ticket", timeoutMs: 5_000, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } })).body);
  const observer = await launchChromeObserver({ headless: true });
  try {
    await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connections"]);
    await waitFor("C2 preset catalogue", () => observer.cdp.evaluate("Number(document.getElementById('tool-preset')?.options.length ?? 0)"), (count) => count === 87);
    let page = await pageState(observer);
    if (!page.sources.some((row) => row.includes(config.model.name))) {
      const modelFields = { "model-provider": config.model.provider, "model-endpoint": config.model.endpoint, "model-name": config.model.name };
      if (config.key !== undefined) modelFields["model-key"] = config.key;
      await fill(observer, modelFields);
      await observer.cdp.evaluate("document.getElementById('model-review')?.click()");
      await waitFor("C2 model review", () => pageState(observer), (value) => value.modelPlan);
      await observer.cdp.evaluate("document.getElementById('model-approve')?.click()");
      await waitFor("C2 model connection", () => pageState(observer), (value) => { if (value.modelMessage && !value.modelMessage.startsWith("Saving") && !value.modelMessage.startsWith("Connected.")) throw new Error(`C2 model connection failed: ${value.modelMessage}`); return value.modelMessage.startsWith("Connected."); });
      await waitFor("C2 model projection", () => pageState(observer), (value) => value.sources.some((row) => row.includes(config.model.name)));
    }
    page = await pageState(observer);
    if (!page.sources.some((row) => row.includes(config.tool.name))) {
      await fill(observer, { "tool-source": config.tool.source, "tool-name": config.tool.name });
      await observer.cdp.evaluate("document.getElementById('tool-review')?.click()");
      await waitFor("C2 tool review", () => pageState(observer), (value) => value.toolPlan);
      await observer.cdp.evaluate("document.getElementById('tool-approve')?.click()");
      await waitFor("C2 tool connection", () => pageState(observer), (value) => { if (value.toolMessage && !value.toolMessage.startsWith("Saving") && !value.toolMessage.startsWith("Connected.")) throw new Error(`C2 tool connection failed: ${value.toolMessage}`); return value.toolMessage.startsWith("Connected."); });
      await waitFor("C2 tool projection", () => pageState(observer), (value) => value.sources.some((row) => row.includes(config.tool.name)));
    }
    page = await pageState(observer);
    if (!page.sources.some((row) => row.includes(config.model.name)) || !page.sources.some((row) => row.includes(config.tool.name))) throw new Error("C2 public state did not contain both configured connections");
    return { model_name: config.model.name, tool_name: config.tool.name, surface: "desktop", public_actions: true };
  } finally { await observer.close(); }
};
const verifyC3State = async (socket, expected) => {
  const ticket = JSON.parse((await requestText({ label: "C3 retained-state browser ticket", timeoutMs: 5_000, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } })).body);
  const observer = await launchChromeObserver({ headless: true });
  try { await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connections"]); const page = await waitFor("C3 retained state", () => pageState(observer), (value) => value.sources.some((row) => row.includes(expected.model_name)) && value.sources.some((row) => row.includes(expected.tool_name))); return { ...expected, retained_after_upgrade: true, surface: "desktop", sources: page.sources.filter((row) => row.includes(expected.model_name) || row.includes(expected.tool_name)) }; }
  finally { await observer.close(); }
};
export const packagedDesktopExecutable = (application) => join(application, "Contents", "MacOS", "enclavis-connect-desktop");
const launchPackagedDesktop = (application, environment) => {
  const executable = packagedDesktopExecutable(application);
  if (!existsSync(executable)) throw new Error("C3 DMG Desktop executable is missing");
  return spawnOwnedChild(executable, ["-ApplePersistenceIgnoreState", "YES"], { cwd: environment.HOME, env: environment, stdio: ["ignore", "pipe", "pipe"], label: "C3 exact packaged Desktop" });
};
const observePackagedDesktop = async (desktop) => {
  await waitFor("C3 packaged Desktop process", () => desktop.exitCode, (exitCode) => exitCode === null, 5_000);
  return { pid: desktop.pid, process_alive: true };
};

const physicalUpgrade = async ({ predecessor, candidate, staging, recordLaunchAgent }) => {
  const c2 = installPackage(predecessor.npm, join(staging, "c2-install"), "C2"); const c3 = installPackage(candidate.npm, join(staging, "c3-install"), "C3");
  copyDmgApp(predecessor.dmg, join(staging, "c2-app")); copyDmgApp(candidate.dmg, join(staging, "c3-app"));
  const environment = { ...process.env, HOME: homedir(), ENCLAVIS_CONNECT_DATA_DIR: join(staging, "data"), ENCLAVIS_CONNECT_SOCKET: join(staging, "data", "connectd.sock"), ENCLAVIS_CONNECT_LAUNCH_LABEL: `com.enclavis.connect.test.c3-upgrade-${process.pid}-${randomUUID().slice(0, 8)}` };
  mkdirSync(environment.ENCLAVIS_CONNECT_DATA_DIR, { recursive: true, mode: 0o700 });
  // Record the exact cleanup identity before start can register the service.
  // A failed start may have written its plist before returning an error.
  recordLaunchAgent({ cli: c2.cli, environment, label: environment.ENCLAVIS_CONNECT_LAUNCH_LABEL, plist: join(environment.HOME, "Library", "LaunchAgents", `${environment.ENCLAVIS_CONNECT_LAUNCH_LABEL}.plist`) });
  execFileSync(c2.cli, ["start"], { cwd: environment.HOME, env: environment, timeout: 45_000 });
  const c2Status = await waitHealthy(c2.cli, environment, "C2");
  const c2State = await replayC2State(environment.ENCLAVIS_CONNECT_SOCKET);
  return { c2, c3, environment, c2_status: c2Status, c2_state: c2State, c3_application: join(staging, "c3-app", "Enclavis Connect.app") };
};

const detectAgents = async () => {
  const { createAgentAdapters } = await import("../packages/connect/dist/internal/agents/adapters/index.js");
  const results = [];
  for (const adapter of createAgentAdapters()) {
    try { const installation = await adapter.detect(); results.push(installation === undefined ? { agentId: adapter.agentId, displayName: adapter.displayName, status: "blocked", reason: "binary is not installed" } : installation.supported ? { agentId: adapter.agentId, displayName: adapter.displayName, binaryVersion: installation.binaryVersion, status: "available" } : { agentId: adapter.agentId, displayName: adapter.displayName, binaryVersion: installation.binaryVersion, status: "blocked", reason: "installed binary version is outside the certified adapter range" }); }
    catch (error) { results.push({ agentId: adapter.agentId, status: "blocked", reason: error instanceof Error ? error.message : "agent detection failed" }); }
  }
  return requiredAgents.map((agentId) => results.find((result) => result.agentId === agentId) ?? { agentId, status: "blocked", reason: "agent is not registered" });
};

const c3Flag = { "codex": "C3_LIVE_CODEX", "claude-code": "C3_LIVE_CLAUDE", "pi": "C2_LIVE_PI", "opencode": "C2_LIVE_OPENCODE", "hermes": "C3_LIVE_HERMES", "grok-build": "C3_LIVE_GROK", "kimi-code": "C3_LIVE_KIMI", "kilo-code": "C3_LIVE_KILO", "cursor-cli": "C3_LIVE_CURSOR", "droid": "C3_LIVE_DROID" };
export const applyCanaryResult = (agents, result) => {
  if (result?.status === "blocked") return agents.map((agent) => agent.status === "available" ? { ...agent, status: "blocked", reason: result.reason ?? "packaged C3 canary was blocked" } : agent);
  if (result?.status !== "pass") return agents.map((agent) => agent.status === "available" ? { ...agent, status: "failed", reason: "the packaged C3 agent canary did not complete" } : agent);
  const attached = new Set(result.attached_agents ?? []);
  return agents.map((agent) => agent.status !== "available" ? agent : attached.has(agent.displayName) || attached.has(agent.agentId) ? { ...agent, status: "pass", model_canary: agent.agentId !== "cursor-cli", tool_canary: true } : { ...agent, status: "failed", reason: "the packaged C3 canary did not report this agent attached" });
};
const runAgentCanaries = (agents, sidecar, inventoryPath) => {
  const available = agents.filter((agent) => agent.status === "available");
  if (available.length === 0) return agents;
  const modelConfigured = ["C2_LIVE_MODEL_ENDPOINT", "C2_LIVE_MODEL_PROVIDER", "C2_LIVE_MODEL_NAME"].every((name) => process.env[name]?.trim().length > 0);
  if (!modelConfigured && available.some((agent) => agent.agentId !== "cursor-cli")) return agents.map((agent) => agent.status === "available" ? { ...agent, status: "blocked", reason: "live model endpoint/provider/name are not configured" } : agent);
  const environment = { ...process.env, C3_LIVE_DAEMON_PATH: sidecar, C3_LIVE_RELEASE_INVENTORY: inventoryPath };
  delete environment.C2_LIVE_PI;
  delete environment.C2_LIVE_OPENCODE;
  for (const agent of available) if (c3Flag[agent.agentId]) environment[c3Flag[agent.agentId]] = "1";
  let output;
  try { output = execFileSync(process.execPath, [join(root, "scripts/oauth-browser-lifecycle-smoke.mjs")], { cwd: root, env: environment, encoding: "utf8", timeout: 45 * 60 * 1_000, maxBuffer: 512 * 1024 }); }
  catch { return agents.map((agent) => agent.status === "available" ? { ...agent, status: "failed", reason: "the packaged C3 agent canary journey did not complete" } : agent); }
  const line = output.trim().split("\n").reverse().find((value) => value.trim().length > 0); let result;
  try { result = JSON.parse(line ?? "{}"); } catch { return agents.map((agent) => agent.status === "available" ? { ...agent, status: "failed", reason: "the packaged C3 agent canary returned invalid JSON" } : agent); }
  return applyCanaryResult(agents, result);
};

export const runC3PackagedMatrix = async ({ c2ProofRoot, c2ArtifactRoot, c2InventoryPath, c3InventoryPath, c3ArtifactRoot, staging = join(tmpdir(), `enclavis-c3-matrix-${process.pid}`) }) => {
  const commit = currentCommit(); validateC2Pass(c2ProofRoot, c2ArtifactRoot);
  const predecessor = verifyInventory(c2InventoryPath, c2ArtifactRoot, "C2");
  const candidate = verifyInventory(c3InventoryPath, c3ArtifactRoot, "C3", commit);
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  let upgraded;
  let desktop;
  let cleanupTarget;
  let testFailure;
  let result;
  const teardownFailures = [];
  try {
    upgraded = await physicalUpgrade({ predecessor, candidate, staging, recordLaunchAgent: (target) => { cleanupTarget = target; } });
    cleanupTarget = { ...cleanupTarget, cli: upgraded.c3.cli, environment: upgraded.environment };
    stopOwned(upgraded.c2.cli, upgraded.environment);
    execFileSync(upgraded.c3.cli, ["start"], { cwd: upgraded.environment.HOME, env: upgraded.environment, timeout: 45_000, stdio: ["ignore", "pipe", "pipe"] });
    upgraded.c3_status = await waitHealthy(upgraded.c3.cli, upgraded.environment, "C3");
    desktop = launchPackagedDesktop(upgraded.c3_application, upgraded.environment);
    const desktopObservation = await observePackagedDesktop(desktop);
    const retained = await verifyC3State(upgraded.environment.ENCLAVIS_CONNECT_SOCKET, upgraded.c2_state);
    const agents = runAgentCanaries(await detectAgents(), upgraded.c3.sidecar, c3InventoryPath ?? join(root, "artifacts", "release-inventory.json"));
    result = { status: matrixVerdict(agents), c3_live_claim: false, upgrade: { from_c2_artifact: true, to_c3_artifact: true, durable_data_dir: upgraded.environment.ENCLAVIS_CONNECT_DATA_DIR, c2_daemon_owner: upgraded.c2_status.database.owner, c3_daemon_owner: upgraded.c3_status.database.owner, c2_state_reproduced: true, retained_after_upgrade: retained.retained_after_upgrade, packaged_desktop_observed: desktopObservation.process_alive, packaged_desktop_pid: desktopObservation.pid }, agents };
  } catch (error) {
    testFailure = error;
  }
  try { if (desktop) await terminateOwnedChild(desktop, { label: "C3 exact packaged Desktop", gracefulMs: 2_000, hardMs: 2_000 }); } catch (error) { teardownFailures.push(error); }
  if (cleanupTarget !== undefined) {
    try { uninstallOwned(cleanupTarget); }
    catch (error) { teardownFailures.push(error); }
  }
  // Keep the exact staging/evidence root available for a failed teardown;
  // deleting it would hide whether the test-owned plist/runtime was removed.
  if (teardownFailures.length === 0) {
    try { rmSync(staging, { recursive: true, force: true }); } catch (error) { teardownFailures.push(error); }
  }
  const failures = testFailure === undefined ? teardownFailures : [testFailure, ...teardownFailures];
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const primary = testFailure === undefined ? undefined : `primary: ${failureMessage(testFailure)}`;
    const teardown = teardownFailures.length === 0 ? undefined : `teardown: ${teardownFailures.map(failureMessage).join(" | ")}`;
    throw new AggregateError(failures, [primary, teardown].filter(Boolean).join("; "));
  }
  return result;
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const result = await runC3PackagedMatrix({ c2ProofRoot: arg("--c2-proof-root"), c2ArtifactRoot: arg("--c2-artifact-root"), c2InventoryPath: arg("--c2-inventory"), c3InventoryPath: arg("--c3-inventory") ?? join(root, "artifacts", "release-inventory.json"), c3ArtifactRoot: arg("--c3-artifact-root") ?? root, staging: arg("--staging") });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) { process.stdout.write(`${JSON.stringify(blocked(failureMessage(error) || "C3 matrix runner blocked"))}\n`); }
}
