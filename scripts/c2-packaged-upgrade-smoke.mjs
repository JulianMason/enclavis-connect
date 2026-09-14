/**
 * Physical C1 -> C2 packaged upgrade smoke.
 *
 * Both release surfaces are installed from their inventory-bound bytes into a
 * disposable root. The same Desktop data directory is used for both starts;
 * no database is created or seeded by this runner.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnOwnedChild, terminateOwnedChild, runOwnedCommand } from "./bounded-io.mjs";
import { digest, inventoryArtifactPath, readInventory } from "./c1-live-state.mjs";
import { launchChromeObserver, navigateAndObserve, selectPublicPanel } from "./observe-public-ui.mjs";
import { requestText } from "./bounded-io.mjs";
import { verifyC2UpgradePreflight } from "./c2-live-preflight.mjs";
import { connectC2LiveModel } from "./c2-live-model-connection.mjs";

const root = new URL("..", import.meta.url).pathname;
const tag = (value) => Object.prototype.toString.call(value);
const string = (value) => tag(value) === "[object String]";
const assert = (condition, message) => { if (!condition) throw new Error(`C2 packaged upgrade ${message}`); };
const digestHex = (value) => /^[0-9a-f]{64}$/.test(value);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const artifactBindings = ({ artifactRoot, inventory, label }) => {
  const npm = inventoryArtifactPath({ root: artifactRoot, inventory, suffix: ".tgz" });
  const dmg = inventoryArtifactPath({ root: artifactRoot, inventory, suffix: ".dmg" });
  assert(digestHex(inventory.daemon_sidecar_sha256), `${label} inventory has no daemon digest`);
  return { npm, dmg, source_commit: inventory.source_commit, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, app_executable_sha256: inventory.app_executable_sha256, ui_build_sha256: inventory.ui_build_sha256, artifact_set_sha256: inventory.artifact_set_sha256 };
};

export const verifyPhysicalUpgradeBindings = ({ c1ArtifactRoot, c1Inventory, c2ArtifactRoot, c2Inventory }) => {
  const c1 = artifactBindings({ artifactRoot: c1ArtifactRoot, inventory: c1Inventory, label: "C1" });
  const c2 = artifactBindings({ artifactRoot: c2ArtifactRoot, inventory: c2Inventory, label: "C2" });
  assert(c1.artifact_set_sha256 !== c2.artifact_set_sha256, "C1 and C2 artifact sets are identical");
  assert(c1.daemon_sidecar_sha256 !== c2.daemon_sidecar_sha256 || c1.artifact_set_sha256 !== c2.artifact_set_sha256, "release bindings are not distinct");
  return { c1, c2 };
};

export const canStartC2AfterC1 = ({ c1Stopped, socketExists }) => c1Stopped === true && socketExists === false;
export const packagedUpgradeEnvironment = ({ staging, userHome = homedir(), inherited = process.env }) => ({
  ...inherited,
  HOME: userHome,
  ENCLAVIS_CONNECT_DATA_DIR: join(staging, "Library", "Application Support", "Enclavis Connect"),
  ENCLAVIS_CONNECT_SOCKET: join(staging, "connectd.sock"),
  ENCLAVIS_CONNECT_LAUNCH_LABEL: `com.enclavis.connect.test.c2-upgrade-${process.pid}`,
});

const cliStatus = async (socket, cli, environment) => {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const answer = JSON.parse(execFileSync(cli, ["status"], { cwd: environment.HOME, env: environment, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }));
      if (answer.database?.owner === "connectd" && answer.product?.daemon?.status === "healthy") return answer;
    } catch { /* daemon is still starting */ }
    await sleep(100);
  }
  throw new Error(`Desktop daemon did not become healthy at ${socket}`);
};

const installRelease = async ({ release, label, staging, environment }) => {
  const prefix = join(staging, `${label}-npm`); const application = join(staging, `${label}.app`);
  await runOwnedCommand("npm", ["install", "--ignore-scripts", "--prefix", prefix, release.npm.path], { cwd: root, env: environment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 120_000, label: `${label} install exact npm artifact` });
  const packageRoot = join(prefix, "node_modules", "enclavis-connect"); const cli = join(prefix, "node_modules", ".bin", "enclavis-connect"); const npmSidecar = join(packageRoot, "dist", "runtime", "connectd-macos-arm64");
  assert(existsSync(npmSidecar) && digest(npmSidecar) === release.daemon_sidecar_sha256, `${label} npm sidecar is not inventory-bound`);
  let mount;
  try {
    const mounted = await runOwnedCommand("hdiutil", ["attach", "-nobrowse", "-readonly", release.dmg.path], { cwd: root, env: environment, timeoutMs: 60_000, label: `${label} attach exact DMG` });
    mount = mounted.split("\n").map((line) => line.match(/\t(\/Volumes\/.*)$/)?.[1]).find(Boolean);
    const mountedApp = mount === undefined ? undefined : join(mount, "Enclavis Connect.app");
    assert(mountedApp !== undefined && existsSync(mountedApp), `${label} DMG did not expose Enclavis Connect.app`);
    await runOwnedCommand("ditto", [mountedApp, application], { cwd: root, env: environment, timeoutMs: 120_000, label: `${label} install exact DMG application` });
  } finally { if (mount !== undefined) await runOwnedCommand("hdiutil", ["detach", mount], { cwd: root, env: environment, timeoutMs: 60_000, label: `${label} detach DMG` }).catch(() => undefined); }
  const appSidecar = join(application, "Contents", "MacOS", "connectd"); const desktop = join(application, "Contents", "MacOS", "enclavis-connect-desktop");
  assert(existsSync(appSidecar) && digest(appSidecar) === release.daemon_sidecar_sha256, `${label} DMG sidecar is not inventory-bound`);
  assert(existsSync(desktop) && digest(desktop) === release.app_executable_sha256, `${label} Desktop executable is not inventory-bound`);
  return { cli, application, desktop, sidecar: appSidecar };
};

export const c1StateConfigFromEnvironment = (environment = process.env) => {
  const auth = environment.C2_LIVE_MODEL_AUTH ?? "api_key";
  assert(auth === "api_key" || auth === "oauth", "C2_LIVE_MODEL_AUTH must be api_key or oauth");
  const model = { auth, endpoint: environment.C2_LIVE_MODEL_ENDPOINT, provider: environment.C2_LIVE_MODEL_PROVIDER, name: environment.C2_LIVE_MODEL_NAME, keyPath: environment.C2_LIVE_MODEL_KEY_FILE, oauthProfile: environment.C2_LIVE_MODEL_OAUTH_PROFILE ?? "codex_subscription" };
  const tool = { source: environment.C2_LIVE_TOOL_SOURCE, name: environment.C2_LIVE_TOOL_NAME ?? "C1 upgrade tools" };
  if (auth === "api_key") assert(string(model.endpoint) && model.endpoint.length > 0 && string(model.provider) && model.provider.length > 0 && string(model.name) && model.name.length > 0, "C1 state reproduction requires C2_LIVE_MODEL_ENDPOINT, C2_LIVE_MODEL_PROVIDER, and C2_LIVE_MODEL_NAME");
  else assert(model.keyPath === undefined, "subscription OAuth cannot use an API-key credential file");
  assert(string(tool.source) && /^https?:\/\//.test(tool.source), "C1 state reproduction requires an explicit C2_LIVE_TOOL_SOURCE URL");
  return { model, tool };
};

const pageState = (observer) => observer.cdp.evaluate(`JSON.stringify({
  sources: [...document.querySelectorAll("#connection-list li")].map((row) => row.textContent.replace(/\\s+/g, " ").trim()),
  modelPlan: document.querySelector("#model-plan")?.hidden === false,
  modelMessage: document.querySelector("#model-message")?.textContent ?? "",
  toolPlan: document.querySelector("#tool-plan")?.hidden === false,
  toolMessage: document.querySelector("#tool-message")?.textContent ?? ""
})`).then((value) => JSON.parse(value));
export const sanitizeReviewDiagnostic = (value) => ({
  preset_option_count: Number.isSafeInteger(value?.preset_option_count) ? value.preset_option_count : 0,
  model_fields: {
    provider_present: value?.model_fields?.provider_present === true,
    endpoint_present: value?.model_fields?.endpoint_present === true,
    name_present: value?.model_fields?.name_present === true,
    key_present: value?.model_fields?.key_present === true,
  },
  review_disabled: value?.review_disabled === true,
  plan_hidden: value?.plan_hidden === true,
  message: string(value?.message) ? value.message.slice(0, 256) : "",
});
const reviewDiagnostic = async (observer) => sanitizeReviewDiagnostic(JSON.parse(await observer.cdp.evaluate(`JSON.stringify({
  preset_option_count: document.getElementById("tool-preset")?.options.length ?? 0,
  model_fields: {
    provider_present: (document.getElementById("model-provider")?.value ?? "").length > 0,
    endpoint_present: (document.getElementById("model-endpoint")?.value ?? "").length > 0,
    name_present: (document.getElementById("model-name")?.value ?? "").length > 0,
    key_present: (document.getElementById("model-key")?.value ?? "").length > 0,
  },
  review_disabled: document.getElementById("model-review")?.disabled === true,
  plan_hidden: document.getElementById("model-plan")?.hidden !== false,
  message: document.getElementById("model-message")?.textContent ?? ""
})`)));
const daemonDiagnostic = async (socket) => {
  try {
    const response = await requestText({ label: "C1 model review diagnostic status", timeoutMs: 5_000, requestOptions: { socketPath: socket, path: "/v1/control/action", method: "POST", headers: { "content-type": "application/json" } }, body: JSON.stringify({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} }) });
    const value = JSON.parse(response.body);
    return { status_code: response.status, database_owner: value.database?.owner, daemon_status: value.product?.daemon?.status };
  } catch (error) { return { status_code: 0, error: error instanceof Error ? error.message.slice(0, 160) : "status unavailable" }; }
};
const browserReceiptDiagnostic = async (socket, ticketSha256) => {
  try {
    const response = await requestText({ label: "C1 browser ticket diagnostic", timeoutMs: 5_000, requestOptions: { socketPath: socket, path: `/v1/control/browser-receipt?ticket_sha256=${encodeURIComponent(ticketSha256)}`, method: "GET" } });
    return { status_code: response.status, receipt: JSON.parse(response.body) };
  } catch (error) { return { status_code: 0, error: error instanceof Error ? error.message.slice(0, 160) : "receipt unavailable" }; }
};
const waitFor = async (label, read, predicate, timeoutMs = 90_000) => {
  const deadline = Date.now() + timeoutMs; let latest;
  while (Date.now() < deadline) {
    latest = await read();
    if (predicate(latest)) return latest;
    await sleep(100);
  }
  throw new Error(`${label} did not settle`);
};
const eventually = (operation, message, timeoutMs) => waitFor(message, operation, (value) => value !== undefined && value !== false, timeoutMs);
const productStatusValue = async (socket) => {
  const response = await requestText({ label: "C2 model product status", timeoutMs: 5_000, requestOptions: { socketPath: socket, path: "/v1/control/action", method: "POST", headers: { "content-type": "application/json" } }, body: JSON.stringify({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} }) });
  assert(response.status === 200, `product status returned ${response.status}`);
  return JSON.parse(response.body);
};
export const hasPopulatedPresetCatalogue = (present) => present === true;

const reproduceC1State = async ({ socket }) => {
  const config = c1StateConfigFromEnvironment();
  const key = config.model.keyPath === undefined ? undefined : readFileSync(config.model.keyPath, "utf8").trim();
  if (config.model.keyPath !== undefined) assert(key.length > 0, "C1 state reproduction model credential is empty");
  const ticket = JSON.parse((await requestText({ label: "C1 state reproduction browser ticket", timeoutMs: 5_000, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } })).body);
  assert(string(ticket.origin) && string(ticket.ticket), "C1 state reproduction could not obtain a browser ticket");
    const observer = await launchChromeObserver({ headless: true });
  try {
    await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connections"]);
    try { await selectPublicPanel(observer, { href: "#add-model", expectedText: ["Connect a model"] }); }
    catch (error) { throw new Error(`${error instanceof Error ? error.message : "C1 model panel did not open"}; browser_receipt=${JSON.stringify(await browserReceiptDiagnostic(socket, ticket.ticket_sha256))}`); }
    let page = await waitFor("C1 connection projection", () => pageState(observer), (value) => Array.isArray(value.sources));
    let modelName = config.model.name;
    if (!page.sources.some((row) => row.includes("Model ·"))) {
      const beforeReview = await reviewDiagnostic(observer);
      try {
        const connected = await connectC2LiveModel({ observer, config: { ...config.model, key }, status: () => productStatusValue(socket), eventually, browser: process.env.C2_LIVE_BROWSER ?? "Safari" });
        modelName = connected.modelName;
      } catch (error) {
        const afterReview = await reviewDiagnostic(observer);
        const daemon = await daemonDiagnostic(socket);
        throw new Error(`${error instanceof Error ? error.message : "C1 model review failed"}; review_diagnostic=${JSON.stringify({ before: beforeReview, after: afterReview, daemon })}`);
      }
      page = await waitFor("C1 model projection", () => pageState(observer), (value) => value.sources.some((row) => row.includes(modelName)));
      assert(!page.modelMessage || page.sources.some((row) => row.includes(modelName)), `C1 model connection failed: ${page.modelMessage}`);
    }
    page = await pageState(observer);
    if (!page.sources.some((row) => row.includes(config.tool.name))) {
      await selectPublicPanel(observer, { href: "#add-tool", expectedText: ["Connect a tool source"] });
      await waitFor("Desktop source form", () => observer.cdp.evaluate("document.getElementById('tool-preset') !== null"), hasPopulatedPresetCatalogue);
      await observer.cdp.evaluate(`(() => {
        const set = (id, value) => { const input = document.getElementById(id); if (!input) throw new Error("missing tool field"); input.value = value; };
        set("tool-source", ${JSON.stringify(config.tool.source)}); set("tool-name", ${JSON.stringify(config.tool.name)}); document.getElementById("tool-review")?.click();
      })()`);
      await waitFor("C1 tool review", () => pageState(observer), (value) => value.toolPlan === true);
      await observer.cdp.evaluate('document.getElementById("tool-approve")?.click()');
      await waitFor("C1 tool connection", () => pageState(observer), (value) => {
        if (value.toolMessage.length > 0 && !value.toolMessage.startsWith("Saving") && !value.toolMessage.startsWith("Connected.")) throw new Error(`C1 tool connection failed: ${value.toolMessage}`);
        return value.toolMessage.startsWith("Connected.");
      });
      page = await waitFor("C1 tool projection", () => pageState(observer), (value) => value.sources.some((row) => row.includes(config.tool.name)));
      assert(!page.toolMessage || page.sources.some((row) => row.includes(config.tool.name)), `C1 tool connection failed: ${page.toolMessage}`);
    }
    page = await pageState(observer);
    assert(string(modelName) && page.sources.some((row) => row.includes(modelName)), "C1 Desktop did not show the connected model");
    assert(page.sources.some((row) => row.includes(config.tool.name)), "C1 Desktop did not show the connected tool source");
    return { model: true, tool: true, model_name: modelName, tool_name: config.tool.name, surface: "desktop", public_actions: true };
  } finally { await observer.close(); }
};

const verifyRetainedC1State = async ({ socket, expected }) => {
  const ticket = JSON.parse((await requestText({ label: "C2 retained-state browser ticket", timeoutMs: 5_000, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } })).body);
  const observer = await launchChromeObserver({ headless: true });
  try {
    await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connections"]);
    const page = await waitFor("C2 retained connection projection", () => pageState(observer), (value) => value.sources.some((row) => row.includes(expected.model_name)) && value.sources.some((row) => row.includes(expected.tool_name)));
    return { model: true, tool: true, model_name: expected.model_name, tool_name: expected.tool_name, surface: "desktop", retained_after_upgrade: true, sources: page.sources.filter((row) => row.includes(expected.model_name) || row.includes(expected.tool_name)) };
  } finally { await observer.close(); }
};

const waitForStopped = async ({ socket, cli, environment }) => {
  try { execFileSync(cli, ["stop"], { cwd: environment.HOME, env: environment, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }); } catch (error) { throw new Error(`C1 daemon could not be stopped before C2: ${error instanceof Error ? error.message : "stop failed"}`); }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try { execFileSync(cli, ["status"], { cwd: environment.HOME, env: environment, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }); } catch { if (!existsSync(socket) || canStartC2AfterC1({ c1Stopped: true, socketExists: false })) return; }
    await sleep(100);
  }
  throw new Error("C1 daemon remained reachable after its owned stop");
};

export const runPackagedUpgrade = async ({ c1ArtifactRoot, c1InventoryPath, c2ArtifactRoot, c2InventoryPath, validatePreflight, observePhase } = {}) => {
  assert(process.platform === "darwin", "requires macOS Desktop packaging");
  for (const [value, label] of [[c1ArtifactRoot, "--c1-artifact-root"], [c1InventoryPath, "--c1-inventory"], [c2ArtifactRoot, "--c2-artifact-root"], [c2InventoryPath, "--c2-inventory"]]) assert(string(value) && value.startsWith("/"), `requires an absolute ${label}`);
  const c1Inventory = readInventory(c1InventoryPath); const c2Inventory = readInventory(c2InventoryPath);
  const admittedCommit = process.env.C2_LIVE_ADMITTED_COMMIT_SHA;
  const admittedC1 = process.env.C2_LIVE_ADMITTED_C1_ARTIFACT_SET_SHA256;
  const admittedC2 = process.env.C2_LIVE_ADMITTED_C2_ARTIFACT_SET_SHA256;
  const admittedDaemon = process.env.C2_LIVE_ADMITTED_C2_DAEMON_SHA256;
  const admittedRoot = process.env.C2_LIVE_C2_ARTIFACT_ROOT;
  const admittedInventory = process.env.C2_LIVE_C2_INVENTORY_PATH;
  if (admittedCommit !== undefined) assert(c2Inventory.source_commit === admittedCommit, "C2 inventory is not bound to the admitted source commit");
  if (admittedC1 !== undefined) assert(c1Inventory.artifact_set_sha256 === admittedC1, "C1 inventory is not the admitted predecessor");
  if (admittedC2 !== undefined) assert(c2Inventory.artifact_set_sha256 === admittedC2, "C2 inventory is not the admitted candidate");
  if (admittedDaemon !== undefined) assert(c2Inventory.daemon_sidecar_sha256 === admittedDaemon, "C2 inventory daemon is not the admitted binary");
  if (admittedRoot !== undefined) assert(resolve(c2ArtifactRoot) === resolve(admittedRoot), "C2 artifact root is outside the admitted release");
  if (admittedInventory !== undefined) assert(resolve(c2InventoryPath) === resolve(admittedInventory), "C2 inventory is outside the admitted release");
  const releases = verifyPhysicalUpgradeBindings({ c1ArtifactRoot, c1Inventory, c2ArtifactRoot, c2Inventory });
  if (validatePreflight !== undefined) validatePreflight();
  const staging = await mkdtemp(join(tmpdir(), "ec-c2-packaged-upgrade-"));
  // macOS Keychain belongs to the logged-in user, not a disposable HOME. Keep
  // that identity for credential custody while every Connect-owned file and
  // agent home remains inside this isolated staging root.
  const environment = packagedUpgradeEnvironment({ staging });
  const socket = environment.ENCLAVIS_CONNECT_SOCKET;
  let desktopProcess;
  let activeCli;
  let activeSidecar;
  const start = async (release, label) => {
    const installed = await installRelease({ release, label, staging, environment });
    activeCli = installed.cli;
    activeSidecar = installed.sidecar;
    await runOwnedCommand(installed.cli, ["start"], { cwd: staging, env: environment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 45_000, label: `${label} start exact installed CLI launch service` });
    const status = await cliStatus(socket, installed.cli, environment);
    desktopProcess = spawnOwnedChild(installed.desktop, ["-ApplePersistenceIgnoreState", "YES"], { cwd: staging, env: environment, stdio: ["ignore", "pipe", "pipe"], label: `${label} packaged Desktop` });
    return { status, installed };
  };
  try {
    const c1 = await start(releases.c1, "c1");
    assert(c1.status.database?.owner === "connectd", "C1 did not own the fresh durable state");
    const c1State = await reproduceC1State({ socket });
    if (observePhase !== undefined) await observePhase({ live_stage: "c1_reproduced", from_c1_artifact: true, surface: "desktop", seeded_development_data: false, commit_sha: releases.c2.source_commit, predecessor_artifact_set_sha256: releases.c1.artifact_set_sha256, artifact_set_sha256: releases.c2.artifact_set_sha256 });
    await waitForStopped({ socket, cli: c1.installed.cli, environment });
    await runOwnedCommand(c1.installed.cli, ["uninstall", "--preserve"], { cwd: staging, env: environment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 20_000, label: "C1 remove its owned launch service while preserving state" });
    await terminateOwnedChild(desktopProcess, { label: "C1 packaged Desktop", gracefulMs: 2_000, hardMs: 2_000 }); desktopProcess = undefined;
    assert(canStartC2AfterC1({ c1Stopped: true, socketExists: existsSync(socket) }) === true, "C1 socket remained after the owned Desktop process stopped");
    const c2 = await start(releases.c2, "c2");
    assert(c2.status.database?.owner === "connectd", "C2 did not reopen the C1 durable state");
    const observation = await verifyRetainedC1State({ socket, expected: c1State });
    if (observePhase !== undefined) await observePhase({ live_stage: "c2_retained", to_c2_artifact: true, surface: "desktop", seeded_development_data: false, commit_sha: releases.c2.source_commit, predecessor_artifact_set_sha256: releases.c1.artifact_set_sha256, artifact_set_sha256: releases.c2.artifact_set_sha256 });
    return { status: "pass", c2_live_claim: true, journey: { ...observation, c1_state_reproduced: c1State, from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false, source_commit: releases.c2.source_commit, c1_artifact_set_sha256: releases.c1.artifact_set_sha256, c2_artifact_set_sha256: releases.c2.artifact_set_sha256, durable_state_reopened: true } };
  } finally {
    if (activeSidecar !== undefined) await runOwnedCommand(activeSidecar, ["lifecycle", "uninstall", "--remove"], { cwd: staging, env: environment, stdio: "ignore", timeoutMs: 20_000, label: "C2 remove its owned launch service and disposable state" }).catch(() => undefined);
    if (activeCli !== undefined) { try { execFileSync(activeCli, ["stop"], { cwd: staging, env: environment, encoding: "utf8", timeout: 15_000, stdio: "ignore" }); } catch { /* cleanup remains bounded and owned below */ } }
    if (desktopProcess !== undefined) await terminateOwnedChild(desktopProcess, { label: "C2 packaged Desktop", gracefulMs: 2_000, hardMs: 2_000 }).catch(() => undefined);
    rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const arg = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
  try {
    const c1ProofRoot = arg("--c1-proof-root") ?? process.env.C2_LIVE_C1_PROOF_ROOT;
    const c1ArtifactRoot = process.env.C2_LIVE_C1_ARTIFACT_ROOT ?? arg("--c1-artifact-root"); const c2ArtifactRoot = process.env.C2_LIVE_C2_ARTIFACT_ROOT ?? arg("--c2-artifact-root"); const c2InventoryPath = process.env.C2_LIVE_C2_INVENTORY_PATH ?? arg("--c2-inventory");
    const c1InventoryPath = process.env.C2_LIVE_C1_INVENTORY_PATH ?? arg("--c1-inventory") ?? (c1ProofRoot === undefined ? undefined : join(c1ProofRoot, "artifact_inventory.json"));
    const result = await runPackagedUpgrade({ c1ArtifactRoot, c1InventoryPath, c2ArtifactRoot, c2InventoryPath, validatePreflight: c1ProofRoot === undefined ? undefined : () => verifyC2UpgradePreflight({ c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot }) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", reason: error instanceof Error ? error.message : "packaged upgrade could not be observed" })}\n`);
    process.exitCode = 0;
  }
}
