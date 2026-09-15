/**
 * C3 packaged starter-agent matrix runner.
 *
 * Admission is intentionally separate from execution: the accepted C2 proof
 * and both release inventories are verified before either packaged service is
 * started.  A C3 result is never a claim of C3-LIVE acceptance; missing
 * binaries, model credentials, or uncertified agent surfaces remain blocked.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { childSettlementBudget, layeredDeadline, createLifecycleScope, runOwnedCommand, spawnOwnedChild, terminateOwnedChild, requestText, settlementHealthy } from "./bounded-io.mjs";
import { launchChromeObserver, navigateAndObserve, selectPublicPanel } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const requiredAgents = ["pi", "hermes", "claude-code", "codex", "opencode", "grok-build", "kimi-code", "kilo-code", "cursor-cli", "droid", "deepseek-harness"];
export const c3AcceptanceAgents = ["kilo-code", "opencode", "pi"];
export const c3CliExitCode = (result) => result?.status === "failed" ? 1 : 0;
const textSchema = z.string();
const textValue = (value) => textSchema.safeParse(value).data;
const errorText = (error) => [error?.message, error?.stderr, error?.stdout].map((value) => textValue(value) ?? value?.toString?.("utf8") ?? "").filter(Boolean).join(" ");
const failureMessage = (error) => {
  if (!(error instanceof AggregateError)) return errorText(error).replace(/\s+/g, " ").trim().slice(0, 512);
  const summary = errorText(error).replace(/\s+/g, " ").trim();
  const causes = error.errors.map(failureMessage).filter(Boolean).join(" | ");
  return [summary, causes && `causes: ${causes}`].filter(Boolean).join("; ");
};
export const classifyC3CliFailure = (error) => {
  const status = error?.code === "ERR_C3_BLOCKED" ? "blocked" : "failed";
  return { status, c3_live_claim: false, reason: failureMessage(error) || `C3 matrix runner ${status}`, exitCode: status === "failed" ? 1 : 0 };
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const json = (path, label) => { if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`); try { return JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error(`${label} is not JSON: ${path}`); } };
const arg = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const commandBudget = (scope, requested, label) => {
  scope.throwIfCancelled();
  const timeoutMs = Math.min(requested, scope.remainingMs());
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`${label} deadline expired before spawn`);
  return timeoutMs;
};
const runC3Command = (file, args, scope, { label = `C3 command ${file}`, timeoutMs = 120_000, cleanup = false, cleanupDeadline, ...options } = {}) => {
  const remaining = (cleanupDeadline ?? (Date.now() + scope.cleanupMs)) - Date.now();
  if (cleanup && remaining <= 0) throw new Error(`${label} cleanup deadline expired before spawn`);
  const budget = cleanup ? Math.min(timeoutMs, remaining) : commandBudget(scope, timeoutMs, label);
  const commandOptions = { cwd: root, ...options, timeoutMs: budget, label };
  if (!cleanup) commandOptions.scope = scope;
  return runOwnedCommand(file, args, commandOptions);
};
const fileHash = async (path, scope) => {
  scope?.throwIfCancelled();
  const stat = await lstat(path);
  if (stat.isFile()) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) { scope?.throwIfCancelled(); hash.update(chunk); }
    return hash.digest("hex");
  }
  if (!stat.isDirectory()) throw new Error(`artifact is not a regular file or directory: ${path}`);
  const names = (await readdir(path)).sort();
  const entries = [];
  for (const name of names) { scope?.throwIfCancelled(); entries.push(`${name}\0${await fileHash(join(path, name), scope)}`); }
  return sha256(entries.join("\0"));
};
const currentCommit = async (scope) => (await runC3Command("git", ["rev-parse", "HEAD"], scope, { label: "C3 source commit", timeoutMs: 30_000 })).trim();
const inventoryDigest = (value) => sha256(JSON.stringify({ schema: value.schema, platform: value.platform, source_commit: value.source_commit, release_status: value.release_status, signing: value.signing, notarization: value.notarization, resource_profile_sha256: value.resource_profile_sha256, artifacts: value.artifacts, sdk_package: value.sdk_package, app_executable_sha256: value.app_executable_sha256, daemon_sidecar_sha256: value.daemon_sidecar_sha256, conductor_runtime_sha256: value.conductor_runtime_sha256, conductor_manifest_sha256: value.conductor_manifest_sha256, ui_build_sha256: value.ui_build_sha256, sizes: value.sizes }));
const blockedPrerequisite = (message) => Object.assign(new Error(message), { code: "ERR_C3_BLOCKED" });
const requirePrerequisite = (path, label) => {
  if (path?.constructor !== String || path.length === 0 || !existsSync(path)) throw blockedPrerequisite(`${label} is unavailable: ${path ?? "<missing>"}`);
  return path;
};
const verifyInventory = async (inventoryPath, artifactRoot, label, commit, scope) => {
  scope?.throwIfCancelled();
  if (!inventoryPath || !artifactRoot) throw new Error(`${label} inventory and artifact root are required`);
  const inventory = json(inventoryPath, `${label} inventory`);
  if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.platform !== "darwin-arm64" || (commit !== undefined && inventory.source_commit !== commit) || inventory.artifact_set_sha256 !== inventoryDigest(inventory)) throw new Error(`${label} inventory is not bound to the expected source commit and digest`);
  if (!Array.isArray(inventory.artifacts) || inventory.artifacts.length !== 2 || inventory.artifacts.some((entry) => entry?.relative_path?.constructor !== String || !entry.relative_path.startsWith("artifacts/") || entry.relative_path.includes("..") || !/^[0-9a-f]{64}$/.test(entry.sha256 ?? ""))) throw new Error(`${label} inventory artifact entries are invalid`);
  for (const entry of inventory.artifacts) { scope?.throwIfCancelled(); const path = join(artifactRoot, entry.relative_path); if (!existsSync(path) || await fileHash(path, scope) !== entry.sha256) throw new Error(`${label} artifact digest differs from inventory: ${entry.relative_path}`); }
  const npm = inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz")); const dmg = inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg"));
  if (!npm || !dmg || !/^[0-9a-f]{64}$/.test(inventory.daemon_sidecar_sha256 ?? "")) throw new Error(`${label} inventory does not bind npm, DMG, and daemon artifacts`);
  return { inventory, npm: join(artifactRoot, npm.relative_path), dmg: join(artifactRoot, dmg.relative_path) };
};
export const requiredC3Agents = requiredAgents;
export const matrixVerdict = (agents) => agents.some((agent) => agent.status === "failed")
  ? "failed"
  : agents.length > 0 && agents.every((agent) => agent.status === "pass")
    ? "pass"
    : "blocked";
export const c3AcceptanceVerdict = (agents) => { const selected = agents.filter((agent) => c3AcceptanceAgents.includes(agent.agentId)); const ids = new Set(selected.map((agent) => agent.agentId)); return ids.size === c3AcceptanceAgents.length && c3AcceptanceAgents.every((agentId) => ids.has(agentId)) && !selected.some((agent) => agent.status === "failed" && agent.executed !== true) ? matrixVerdict(selected) : "blocked"; };

const validateC2Pass = async (proofRoot, artifactRoot, scope) => {
  if (!proofRoot || !artifactRoot) throw blockedPrerequisite("C3 requires --c2-proof-root and --c2-artifact-root for an accepted C2-LIVE proof");
  requirePrerequisite(proofRoot, "accepted C2 proof root");
  requirePrerequisite(artifactRoot, "C2 artifact root");
  // A physical upgrade starts from an older, accepted source identity. Validate
  // that proof with the validator and plan that produced it; the candidate is
  // independently bound to the current commit below. Using the candidate plan
  // here makes every legitimate predecessor proof stale as soon as P9 changes.
  const predecessorValidator = requirePrerequisite(join(artifactRoot, "scripts/validate-live-proof.mjs"), "C2 proof validator");
  const proofBase = join(artifactRoot, "docs", "live-proof");
  const output = await runC3Command(process.execPath, [predecessorValidator, proofBase, "--milestone", "C2-LIVE", "--require-pass", "--bundle-root", proofRoot, "--artifact-root", artifactRoot], scope, { label: "C3 accepted C2 proof validation", timeoutMs: 120_000, cwd: artifactRoot, maxBuffer: 512 * 1024 });
  if (!output.includes("pass=1") || !output.includes("fail=0")) throw new Error("accepted C2 proof did not validate as one pass");
};

const installPackage = async (npm, prefix, label, scope) => {
  mkdirSync(prefix, { recursive: true, mode: 0o700 });
  await runC3Command("npm", ["install", "--ignore-scripts", "--prefix", prefix, npm], scope, { label: `${label} npm install`, timeoutMs: 120_000, maxBuffer: 512 * 1024 });
  const cli = join(prefix, "node_modules", ".bin", "enclavis-connect"); const sidecar = join(prefix, "node_modules", "enclavis-connect", "dist", "runtime", "connectd-macos-arm64");
  if (!existsSync(cli) || !existsSync(sidecar)) throw new Error(`${label} npm install did not produce its CLI and daemon sidecar`);
  return { cli, sidecar };
};

const copyDmgApp = async (dmg, destination, scope) => {
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const mountedResource = await scope.acquire(async () => {
    const attached = await runC3Command("hdiutil", ["attach", "-nobrowse", "-readonly", dmg], scope, { label: "C3 candidate DMG attach", timeoutMs: 60_000, maxBuffer: 128 * 1024 });
    const mounted = attached.split("\n").map((line) => line.match(/\t(\/Volumes\/.*)$/)?.[1]).find(Boolean);
    if (!mounted) throw new Error("candidate DMG did not mount");
    return mounted;
  }, "C3 candidate DMG mount", (mounted, { cleanupDeadlineMs }) => runC3Command("hdiutil", ["detach", mounted], scope, { label: "C3 candidate DMG detach", timeoutMs: 60_000, cleanup: true, cleanupDeadline: cleanupDeadlineMs, maxBuffer: 128 * 1024 }));
  try {
    const app = join(mountedResource.value, "Enclavis Connect.app");
    if (!existsSync(app)) throw new Error("candidate DMG did not contain Enclavis Connect.app");
    await runC3Command("ditto", [app, join(destination, "Enclavis Connect.app")], scope, { label: "C3 candidate DMG copy", timeoutMs: 120_000, maxBuffer: 128 * 1024 });
  } finally {
    await mountedResource.handle.release();
  }
};

const statusFrom = async (cli, environment, scope, cleanup = false, cleanupDeadline) => {
  try { return { kind: "status", value: JSON.parse(await runC3Command(cli, ["status"], scope, { label: `${cli} status`, timeoutMs: 30_000, cleanup, cleanupDeadline, cwd: environment.HOME, env: environment, maxBuffer: 512 * 1024 })) }; }
  catch (error) {
    const detail = [error?.stderr, error?.stdout, error?.message].map((value) => textValue(value) ?? "").join(" ");
    if (detail.includes("connectd is not answering. Start it, then try again.")) return { kind: "unavailable" };
    throw new Error(`${cli} status probe failed`, { cause: error });
  }
};
const waitHealthy = async (cli, environment, label, scope) => { const deadline = Math.min(Date.now() + 60_000, scope.deadlineMs); while (Date.now() < deadline) { scope.throwIfCancelled(); const status = await statusFrom(cli, environment, scope); if (status.kind === "status" && status.value?.database?.owner === "connectd" && status.value.product?.daemon?.status === "healthy") return status.value; await waitWithSignal(Math.min(250, deadline - Date.now()), scope.signal, `${label} health`); } throw new Error(`${label} daemon did not become healthy`); };
const stopOwned = async (cli, environment, scope) => { await runC3Command(cli, ["stop"], scope, { label: `${cli} stop`, timeoutMs: 45_000, cwd: environment.HOME, env: environment, maxBuffer: 256 * 1024 }); };
// The packaged CLI is the canonical lifecycle owner.  Matrix cleanup records
// the exact disposable data identity before start, then delegates both stop
// and removal to that CLI; it must not duplicate host-service mechanics here.
const uninstallOwned = async (target, scope, cleanupDeadline = Date.now() + scope.cleanupMs) => {
  await runC3Command(target.cli, ["uninstall", "--remove"], scope, { label: `${target.label} uninstall`, timeoutMs: 45_000, cleanup: true, cleanupDeadline, cwd: target.environment.HOME, env: target.environment, maxBuffer: 256 * 1024 });
  const status = await statusFrom(target.cli, target.environment, scope, true, cleanupDeadline);
  if (status.kind === "status" && !["unavailable", "not_present"].includes(status.value?.product?.daemon?.status)) throw new Error(`exact test lifecycle teardown left ${target.label} available`);
  if (existsSync(target.environment.ENCLAVIS_CONNECT_DATA_DIR)) throw new Error(`exact test lifecycle teardown left owned state for ${target.label}`);
};
const waitWithSignal = (milliseconds, signal, label) => {
  if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, milliseconds));
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (settle, value) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); settle(value); };
    const onAbort = () => finish(reject, new Error(`${label} cancelled`, { cause: signal.reason }));
    timer = setTimeout(() => finish(resolve), milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
};
const waitFor = async (label, read, predicate, timeoutMs = 120_000, signal) => { const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) { if (signal?.aborted) throw new Error(`${label} cancelled`, { cause: signal.reason }); const value = await read(); if (predicate(value)) return value; await waitWithSignal(250, signal, label); } throw new Error(`${label} did not settle`); };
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
const replayC2State = async (socket, scope) => {
  const config = replayConfig();
  const ticket = JSON.parse((await requestText({ label: "C3 C2-state browser ticket", timeoutMs: Math.min(5_000, scope.remainingMs()), signal: scope.signal, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } })).body);
  const observer = await launchChromeObserver({ headless: true, scope });
  try {
    await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connections"], scope);
    let page = await pageState(observer);
    if (!page.sources.some((row) => row.includes(config.model.name))) {
      await selectPublicPanel(observer, { href: "#add-model", expectedText: ["Connect a model"], scope });
      const selected = await observer.cdp.evaluate(`(() => {
        const button = [...document.querySelectorAll("#model-provider-options button")].find((candidate) => candidate.textContent?.includes("Custom / advanced"));
        button?.click();
        return button !== undefined;
      })()`);
      // Accepted C2 releases expose the direct fields without provider cards;
      // newer candidates require choosing their editable custom profile first.
      if (selected !== true) await waitFor("C2 direct model fields", () => observer.cdp.evaluate("document.getElementById('model-provider') !== null && document.getElementById('model-endpoint') !== null"), (present) => present === true, 20_000, scope?.signal);
      const modelFields = { "model-provider": config.model.provider, "model-endpoint": config.model.endpoint, "model-name": config.model.name, "model-credential-kind": "api_key" };
      if (config.key !== undefined) modelFields["model-key"] = config.key;
      await fill(observer, modelFields);
      await observer.cdp.evaluate("document.getElementById('model-credential-kind')?.dispatchEvent(new Event('change', { bubbles: true }))");
      await observer.cdp.evaluate("document.getElementById('model-review')?.click()");
      await waitFor("C2 model review", () => pageState(observer), (value) => value.modelPlan, 120_000, scope?.signal);
      await observer.cdp.evaluate("document.getElementById('model-approve')?.click()");
      await waitFor("C2 model connection", () => pageState(observer), (value) => { if (value.modelMessage && !value.modelMessage.startsWith("Saving") && !value.modelMessage.startsWith("Connected.")) throw new Error(`C2 model connection failed: ${value.modelMessage}`); return value.modelMessage.startsWith("Connected."); }, 120_000, scope?.signal);
      await navigateAndObserve(observer, ticket.origin, ["Connections"], scope);
      await waitFor("C2 model projection", () => pageState(observer), (value) => value.sources.some((row) => row.includes(config.model.name)), 120_000, scope?.signal);
    }
    page = await pageState(observer);
    if (!page.sources.some((row) => row.includes(config.tool.name))) {
      await selectPublicPanel(observer, { href: "#add-tool", expectedText: ["Connect a tool source"], scope });
      await waitFor("C2 source form", () => observer.cdp.evaluate("document.getElementById('tool-preset') !== null"), (present) => present === true, 120_000, scope?.signal);
      await fill(observer, { "tool-protocol": "openapi", "tool-source": config.tool.source, "tool-name": config.tool.name, "tool-credential-kind": "none" });
      await observer.cdp.evaluate("document.getElementById('tool-credential-kind')?.dispatchEvent(new Event('change', { bubbles: true }))");
      await observer.cdp.evaluate("document.getElementById('tool-review')?.click()");
      await waitFor("C2 tool review", () => pageState(observer), (value) => value.toolPlan, 120_000, scope?.signal);
      await observer.cdp.evaluate("document.getElementById('tool-approve')?.click()");
      await waitFor("C2 tool connection", () => pageState(observer), (value) => { if (value.toolMessage && !value.toolMessage.startsWith("Saving") && !value.toolMessage.startsWith("Connected.")) throw new Error(`C2 tool connection failed: ${value.toolMessage}`); return value.toolMessage.startsWith("Connected."); }, 120_000, scope?.signal);
      await navigateAndObserve(observer, ticket.origin, ["Connections"], scope);
      await waitFor("C2 tool projection", () => pageState(observer), (value) => value.sources.some((row) => row.includes(config.tool.name)), 120_000, scope?.signal);
    }
    page = await pageState(observer);
    if (!page.sources.some((row) => row.includes(config.model.name)) || !page.sources.some((row) => row.includes(config.tool.name))) throw new Error("C2 public state did not contain both configured connections");
    return { model_name: config.model.name, tool_name: config.tool.name, surface: "desktop", public_actions: true };
  } finally { await observer.close(); }
};
const verifyC3State = async (socket, expected, scope) => {
  const ticket = JSON.parse((await requestText({ label: "C3 retained-state browser ticket", timeoutMs: Math.min(5_000, scope.remainingMs()), signal: scope.signal, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } })).body);
  const observer = await launchChromeObserver({ headless: true, scope });
  try { await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connections"], scope); const page = await waitFor("C3 retained state", () => pageState(observer), (value) => value.sources.some((row) => row.includes(expected.model_name)) && value.sources.some((row) => row.includes(expected.tool_name)), 120_000, scope.signal); return { ...expected, retained_after_upgrade: true, surface: "desktop", sources: page.sources.filter((row) => row.includes(expected.model_name) || row.includes(expected.tool_name)) }; }
  finally { await observer.close(); }
};
export const packagedDesktopExecutable = (application) => join(application, "Contents", "MacOS", "enclavis-connect-desktop");
const launchPackagedDesktop = (application, environment, scope) => {
  const executable = packagedDesktopExecutable(application);
  if (!existsSync(executable)) throw new Error("C3 DMG Desktop executable is missing");
  const desktop = spawnOwnedChild(executable, ["-ApplePersistenceIgnoreState", "YES"], { cwd: environment.HOME, env: environment, stdio: ["ignore", "pipe", "pipe"], label: "C3 exact packaged Desktop" });
  scope?.register("C3 exact packaged Desktop", () => terminateOwnedChild(desktop, { label: "C3 exact packaged Desktop", gracefulMs: 2_000, hardMs: 2_000 }));
  return desktop;
};
const observePackagedDesktop = async (desktop, scope) => {
  await waitFor("C3 packaged Desktop process", () => desktop.exitCode, (exitCode) => exitCode === null, 5_000, scope?.signal);
  return { pid: desktop.pid, process_alive: true };
};

const physicalUpgrade = async ({ predecessor, candidate, staging, recordLifecycleTarget, scope }) => {
  const c2 = await installPackage(predecessor.npm, join(staging, "c2-install"), "C2", scope); const c3 = await installPackage(candidate.npm, join(staging, "c3-install"), "C3", scope);
  await copyDmgApp(predecessor.dmg, join(staging, "c2-app"), scope); await copyDmgApp(candidate.dmg, join(staging, "c3-app"), scope);
  const environment = { ...process.env, HOME: homedir(), ENCLAVIS_CONNECT_DATA_DIR: join(staging, "data"), ENCLAVIS_CONNECT_SOCKET: join(staging, "data", "connectd.sock"), ENCLAVIS_CONNECT_LAUNCH_LABEL: `com.enclavis.connect.test.c3-upgrade-${process.pid}-${randomUUID().slice(0, 8)}` };
  mkdirSync(environment.ENCLAVIS_CONNECT_DATA_DIR, { recursive: true, mode: 0o700 });
  // Record the exact cleanup identity before start can register the service.
  // A failed start may have written state before returning an error.
  recordLifecycleTarget({ cli: c2.cli, environment, label: environment.ENCLAVIS_CONNECT_LAUNCH_LABEL });
  await runC3Command(c2.cli, ["start"], scope, { label: "C2 packaged daemon start", timeoutMs: 45_000, cwd: environment.HOME, env: environment, maxBuffer: 256 * 1024 });
  const c2Status = await waitHealthy(c2.cli, environment, "C2", scope);
  const c2State = await replayC2State(environment.ENCLAVIS_CONNECT_SOCKET, scope);
  return { c2, c3, environment, c2_status: c2Status, c2_state: c2State, c3_application: join(staging, "c3-app", "Enclavis Connect.app") };
};

const detectAgents = (status) => {
  const observed = status?.product?.agentAccess?.agents;
  if (!Array.isArray(observed)) throw new Error("C3 packaged status omitted the public agent availability snapshot");
  return requiredAgents.map((agentId) => {
    const agent = observed.find((entry) => entry?.agentId === agentId);
    if (!c3AcceptanceAgents.includes(agentId)) return { agentId, displayName: agent?.displayName, binaryVersion: agent?.binaryVersion, status: "not_claimed", reason: "historical agent is retained for availability reporting but not selected for isolated C3 acceptance" };
    if (!agent?.installed) return { agentId, displayName: agent?.displayName, status: "blocked", reason: "binary is not installed" };
    const binaryVersion = textValue(agent.binaryVersion);
    if (agent.supported !== true || agent.certified !== true || binaryVersion === undefined || binaryVersion.length === 0) return { agentId, displayName: agent.displayName, binaryVersion: agent.binaryVersion, status: "blocked", reason: "installed binary is outside the certified adapter range" };
    return { agentId, displayName: agent.displayName, binaryVersion: agent.binaryVersion, status: "available" };
  });
};

const c3Flag = { "codex": "C3_LIVE_CODEX", "claude-code": "C3_LIVE_CLAUDE", "pi": "C2_LIVE_PI", "opencode": "C2_LIVE_OPENCODE", "hermes": "C3_LIVE_HERMES", "grok-build": "C3_LIVE_GROK", "kimi-code": "C3_LIVE_KIMI", "kilo-code": "C3_LIVE_KILO", "cursor-cli": "C3_LIVE_CURSOR", "droid": "C3_LIVE_DROID" };
export const c3CanaryFlagsFor = (agents) => Object.fromEntries(agents.filter((agent) => c3AcceptanceAgents.includes(agent.agentId) && c3Flag[agent.agentId]).map((agent) => [c3Flag[agent.agentId], "1"]));
export const applyCanaryResult = (agents, result) => {
  if (result?.status === "blocked") return agents.map((agent) => agent.status === "available" ? { ...agent, status: "blocked", reason: result.reason ?? "packaged C3 canary was blocked" } : agent);
  if (result?.status !== "pass") {
    const failedAgent = typeof result?.live_stage === "string" ? result.live_stage.match(/^(opencode|pi|kilo_code)_(?:prepare|apply)$/)?.[1]?.replace("kilo_code", "kilo-code") : undefined;
    return agents.map((agent) => agent.status !== "available" ? agent
      : agent.agentId === failedAgent ? { ...agent, status: "failed", executed: true, reason: `the packaged C3 agent canary failed at ${result.live_stage}` }
        : { ...agent, status: "blocked", executed: false, reason: failedAgent === undefined ? "the packaged C3 agent canary did not complete" : `the packaged C3 journey stopped at ${result.live_stage} before this agent was adjudicated` });
  }
  const attached = new Set(result.attached_agents ?? []);
  return agents.map((agent) => agent.status !== "available" ? agent : attached.has(agent.displayName) || attached.has(agent.agentId) ? { ...agent, status: "pass", model_canary: agent.agentId !== "cursor-cli", tool_canary: true } : { ...agent, status: "failed", reason: "the packaged C3 canary did not report this agent attached" });
};
const runAgentCanaries = async (agents, sidecar, inventoryPath, scope) => {
  const selected = new Set(c3AcceptanceAgents);
  const scopedAgents = agents.map((agent) => selected.has(agent.agentId) || agent.status !== "available" ? agent : { ...agent, status: "blocked", reason: "agent is not selected for the isolated C3 acceptance canary" });
  const available = scopedAgents.filter((agent) => agent.status === "available");
  if (available.length === 0) return scopedAgents;
  const modelConfigured = ["C2_LIVE_MODEL_ENDPOINT", "C2_LIVE_MODEL_PROVIDER", "C2_LIVE_MODEL_NAME"].every((name) => process.env[name]?.trim().length > 0);
  if (!modelConfigured && available.some((agent) => agent.agentId !== "cursor-cli")) return scopedAgents.map((agent) => agent.status === "available" ? { ...agent, status: "blocked", reason: "live model endpoint/provider/name are not configured" } : agent);
  const childBudget = childSettlementBudget(scope, { label: "C3 packaged agent canary", workMs: Math.min(45 * 60 * 1_000, scope.remainingMs()), cleanupMs: Math.max(1, Math.floor(scope.cleanupMs * 0.75)) });
  const environment = { ...process.env, C3_LIVE_DAEMON_PATH: sidecar, C3_LIVE_RELEASE_INVENTORY: inventoryPath, C2_LIVE_DEADLINE_MS: String(childBudget.workDeadlineMs), C2_LIVE_SETTLEMENT_DEADLINE_MS: String(childBudget.settlementDeadlineMs), C2_LIVE_HARD_ESCALATION_DEADLINE_MS: String(childBudget.hardEscalationDeadlineMs), C2_LIVE_TERMINAL_DEADLINE_MS: String(childBudget.terminalDeadlineMs), C2_LIVE_CLEANUP_MS: String(childBudget.cleanupMs) };
  for (const flag of Object.values(c3Flag)) delete environment[flag];
  Object.assign(environment, c3CanaryFlagsFor(available));
  let output;
  let result;
  let failure;
  try {
    const timeoutMs = childBudget.workDeadlineMs - Date.now();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("C3 packaged agent canary deadline expired before spawn");
    output = await runOwnedCommand(process.execPath, [join(root, "scripts/oauth-browser-lifecycle-smoke.mjs")], { cwd: root, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], label: "C3 packaged agent canary", timeoutMs, gracefulMs: 2_000, hardMs: 3_000, maxBuffer: 512 * 1024, scope, settlementBudget: childBudget });
    const line = output.trim().split("\n").reverse().find((value) => value.trim().length > 0);
    try { result = JSON.parse(line ?? "{}"); }
    catch { failure = new Error("the packaged C3 agent canary returned invalid JSON"); }
  } catch (error) {
    const childOutput = textValue(error?.stdout) ?? error?.stdout?.toString?.("utf8") ?? "";
    const line = childOutput.trim().split("\n").reverse().find((value) => value.trim().length > 0);
    try { result = JSON.parse(line ?? "{}"); }
    catch { failure = new Error("the packaged C3 agent canary journey did not complete"); }
  }
  if (failure !== undefined) return scopedAgents.map((agent) => agent.status === "available" ? { ...agent, status: "failed", executed: true, reason: failure.message } : agent);
  return applyCanaryResult(scopedAgents, result);
};

export const runC3PackagedMatrix = async ({ c2ProofRoot, c2ArtifactRoot, c2InventoryPath, c3InventoryPath, c3ArtifactRoot, staging = join(tmpdir(), `enclavis-c3-matrix-${process.pid}`) }) => {
  const cleanupMs = 20_000;
  const scope = createLifecycleScope({ label: "C3 packaged matrix lifecycle", deadlineMs: layeredDeadline(undefined, 60 * 60 * 1_000, cleanupMs, "C3 packaged matrix lifecycle"), cleanupMs });
  let commit;
  let predecessor;
  let candidate;
  try {
    if (!c2ProofRoot || !c2ArtifactRoot) throw blockedPrerequisite("C3 requires --c2-proof-root and --c2-artifact-root for an accepted C2-LIVE proof");
    const proofInventoryPath = join(c2ProofRoot ?? "", "artifact_inventory.json");
    if (c2InventoryPath !== undefined && resolve(c2InventoryPath) !== resolve(proofInventoryPath)) throw new Error("C2 inventory must be the accepted C2 proof inventory");
    requirePrerequisite(c2ProofRoot, "accepted C2 proof root");
    requirePrerequisite(c2ArtifactRoot, "C2 artifact root");
    requirePrerequisite(proofInventoryPath, "accepted C2 proof inventory");
    const proofInventory = await verifyInventory(proofInventoryPath, c2ArtifactRoot, "accepted C2 proof", undefined, scope);
    const proofManifest = json(join(c2ProofRoot, "manifest.json"), "accepted C2 proof manifest");
    if (proofManifest.commit_sha !== proofInventory.inventory.source_commit || proofManifest.artifact_set_sha256 !== proofInventory.inventory.artifact_set_sha256 || proofManifest.artifacts?.daemon_sidecar_sha256 !== proofInventory.inventory.daemon_sidecar_sha256) throw new Error("accepted C2 proof manifest and inventory disagree");
    commit = await currentCommit(scope); await validateC2Pass(c2ProofRoot, c2ArtifactRoot, scope);
    requirePrerequisite(c3InventoryPath, "C3 inventory");
    requirePrerequisite(c3ArtifactRoot, "C3 artifact root");
    predecessor = proofInventory;
    candidate = await verifyInventory(c3InventoryPath, c3ArtifactRoot, "C3", commit, scope);
  } catch (error) {
    await scope.dispose();
    throw error;
  }
  let upgraded;
  let desktop;
  let cleanupTarget;
  let testFailure;
  let result;
  const teardownFailures = [];
  scope.register("C3 matrix staging directory", () => { if (existsSync(staging)) rmSync(staging, { recursive: true, force: true }); });
  scope.register("C3 matrix lifecycle target", ({ cleanupDeadlineMs }) => cleanupTarget === undefined ? undefined : uninstallOwned(cleanupTarget, scope, cleanupDeadlineMs));
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    scope.throwIfCancelled();
    upgraded = await physicalUpgrade({ predecessor, candidate, staging, recordLifecycleTarget: (target) => { cleanupTarget = target; }, scope });
    cleanupTarget = { ...cleanupTarget, cli: upgraded.c3.cli, environment: upgraded.environment };
    await stopOwned(upgraded.c2.cli, upgraded.environment, scope);
    await runC3Command(upgraded.c3.cli, ["start"], scope, { label: "C3 packaged daemon start", timeoutMs: 45_000, cwd: upgraded.environment.HOME, env: upgraded.environment, maxBuffer: 256 * 1024 });
    upgraded.c3_status = await waitHealthy(upgraded.c3.cli, upgraded.environment, "C3", scope);
    desktop = launchPackagedDesktop(upgraded.c3_application, upgraded.environment, scope);
    const desktopObservation = await observePackagedDesktop(desktop, scope);
    const retained = await verifyC3State(upgraded.environment.ENCLAVIS_CONNECT_SOCKET, upgraded.c2_state, scope);
    const agents = await runAgentCanaries(detectAgents(upgraded.c3_status), upgraded.c3.sidecar, c3InventoryPath ?? join(root, "artifacts", "release-inventory.json"), scope);
    result = { status: c3AcceptanceVerdict(agents), c3_live_claim: false, upgrade: { from_c2_artifact: true, to_c3_artifact: true, durable_data_dir: upgraded.environment.ENCLAVIS_CONNECT_DATA_DIR, c2_daemon_owner: upgraded.c2_status.database.owner, c3_daemon_owner: upgraded.c3_status.database.owner, c2_state_reproduced: true, retained_after_upgrade: retained.retained_after_upgrade, packaged_desktop_observed: desktopObservation.process_alive, packaged_desktop_pid: desktopObservation.pid }, agents };
  } catch (error) {
    testFailure = error;
  }
  const settlement = await scope.dispose();
  teardownFailures.push(...settlement.failures);
  if (testFailure === undefined && !settlementHealthy(settlement)) testFailure = settlement.reason ?? new Error("C3 packaged matrix did not settle cleanly");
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
    const exitCode = c3CliExitCode(result);
    if (exitCode !== 0) process.exitCode = exitCode;
  } catch (error) {
    const classification = classifyC3CliFailure(error);
    const { exitCode, ...output } = classification;
    process.stdout.write(`${JSON.stringify(output)}\n`);
    if (exitCode !== 0) process.exitCode = exitCode;
  }
}
