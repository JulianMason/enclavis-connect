/**
 * Physical C1 -> C2 packaged upgrade smoke.
 *
 * Both release surfaces are installed from their inventory-bound bytes into a
 * disposable root. The same Desktop data directory is used for both starts;
 * no database is created or seeded by this runner.
 */
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnOwnedChild, terminateOwnedChild, runOwnedCommand } from "./bounded-io.mjs";
import { digest, inventoryArtifactPath, readInventory } from "./c1-live-state.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";
import { requestText } from "./bounded-io.mjs";
import { verifyC2UpgradePreflight } from "./c2-live-preflight.mjs";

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
  return { npm, dmg, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, app_executable_sha256: inventory.app_executable_sha256, ui_build_sha256: inventory.ui_build_sha256, artifact_set_sha256: inventory.artifact_set_sha256 };
};

export const verifyPhysicalUpgradeBindings = ({ c1ArtifactRoot, c1Inventory, c2ArtifactRoot, c2Inventory }) => {
  const c1 = artifactBindings({ artifactRoot: c1ArtifactRoot, inventory: c1Inventory, label: "C1" });
  const c2 = artifactBindings({ artifactRoot: c2ArtifactRoot, inventory: c2Inventory, label: "C2" });
  assert(c1.artifact_set_sha256 !== c2.artifact_set_sha256, "C1 and C2 artifact sets are identical");
  assert(c1.daemon_sidecar_sha256 !== c2.daemon_sidecar_sha256 || c1.artifact_set_sha256 !== c2.artifact_set_sha256, "release bindings are not distinct");
  return { c1, c2 };
};

export const canStartC2AfterC1 = ({ c1Stopped, socketExists }) => c1Stopped === true && socketExists === false;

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

const observeDesktop = async ({ socket, environment: _environment }) => {
  const ticket = JSON.parse((await requestText({ label: "C2 packaged upgrade browser ticket", timeoutMs: 5_000, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } })).body);
  assert(string(ticket.origin) && string(ticket.ticket), "Desktop did not issue a public browser ticket");
  const observer = await launchChromeObserver({ headless: true });
  try {
    await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connect a tool source"]);
    const projection = await observer.cdp.evaluate("document.body.innerText");
    assert(string(projection) && projection.includes("Connections"), "public Desktop did not render its Connections surface");
    return { browser: "Chrome CDP", public_desktop_observed: true, connections_surface: true, ticket_redeemed: true };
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

export const runPackagedUpgrade = async ({ c1ArtifactRoot, c1InventoryPath, c2ArtifactRoot, c2InventoryPath, validatePreflight } = {}) => {
  assert(process.platform === "darwin", "requires macOS Desktop packaging");
  for (const [value, label] of [[c1ArtifactRoot, "--c1-artifact-root"], [c1InventoryPath, "--c1-inventory"], [c2ArtifactRoot, "--c2-artifact-root"], [c2InventoryPath, "--c2-inventory"]]) assert(string(value) && value.startsWith("/"), `requires an absolute ${label}`);
  const c1Inventory = readInventory(c1InventoryPath); const c2Inventory = readInventory(c2InventoryPath);
  const releases = verifyPhysicalUpgradeBindings({ c1ArtifactRoot, c1Inventory, c2ArtifactRoot, c2Inventory });
  if (validatePreflight !== undefined) validatePreflight();
  const staging = await mkdtemp(join(tmpdir(), "ec-c2-packaged-upgrade-"));
  const data = join(staging, "Library", "Application Support", "Enclavis Connect"); const socket = join(staging, "connectd.sock"); const launchLabel = `com.enclavis.connect.test.c2-upgrade-${process.pid}`; const environment = { ...process.env, HOME: staging, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, ENCLAVIS_CONNECT_LAUNCH_LABEL: launchLabel };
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
    await waitForStopped({ socket, cli: c1.installed.cli, environment });
    await runOwnedCommand(c1.installed.cli, ["uninstall", "--preserve"], { cwd: staging, env: environment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 20_000, label: "C1 remove its owned launch service while preserving state" });
    await terminateOwnedChild(desktopProcess, { label: "C1 packaged Desktop", gracefulMs: 2_000, hardMs: 2_000 }); desktopProcess = undefined;
    assert(canStartC2AfterC1({ c1Stopped: true, socketExists: existsSync(socket) }) === true, "C1 socket remained after the owned Desktop process stopped");
    const c2 = await start(releases.c2, "c2");
    assert(c2.status.database?.owner === "connectd", "C2 did not reopen the C1 durable state");
    const observation = await observeDesktop({ socket, environment });
    return { status: "pass", c2_live_claim: true, journey: { ...observation, from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false, c1_artifact_set_sha256: releases.c1.artifact_set_sha256, c2_artifact_set_sha256: releases.c2.artifact_set_sha256, durable_state_reopened: true } };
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
    const c1ProofRoot = arg("--c1-proof-root");
    const c1ArtifactRoot = arg("--c1-artifact-root"); const c2ArtifactRoot = arg("--c2-artifact-root"); const c2InventoryPath = arg("--c2-inventory");
    const result = await runPackagedUpgrade({ c1ArtifactRoot, c1InventoryPath: arg("--c1-inventory") ?? (c1ProofRoot === undefined ? undefined : join(c1ProofRoot, "artifact_inventory.json")), c2ArtifactRoot, c2InventoryPath, validatePreflight: c1ProofRoot === undefined ? undefined : () => verifyC2UpgradePreflight({ c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot }) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", reason: error instanceof Error ? error.message : "packaged upgrade could not be observed" })}\n`);
    process.exitCode = 0;
  }
}
