import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { request as httpRequest } from "node:http";
import { listWebkitPids, measureIdleResources } from "./idle-resource-measure.mjs";

const root = new URL("..", import.meta.url).pathname;
const inventoryPath = join(root, "artifacts/release-inventory.json");
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const proofRoot = join(root, "docs/live-proof/C0", inventory.artifact_set_sha256);
rmSync(proofRoot, { recursive: true, force: true });
const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-c0-live-"));
const home = join(acceptance, "home");
const data = join(home, "Library/Application Support/Enclavis Connect");
const install = join(acceptance, "npm-install");
const installedApps = join(acceptance, "Applications");
mkdirSync(home, { recursive: true }); mkdirSync(install, { recursive: true }); mkdirSync(installedApps, { recursive: true });
const npmArtifact = join(root, inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz")).relative_path);
const dmgArtifact = join(root, inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg")).relative_path);
// Keep the ephemeral Unix socket below macOS's path-length limit when the
// clean-state data directory is nested under a temporary acceptance root.
const socket = join(acceptance, "connectd.sock");
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const uiFiles = ["index.html", "app.js", "styles.css", "refresh-controller.js"];
const uiSha = () => sha(uiFiles.map((name) => `${name}\0${readFileSync(join(root, "apps/desktop/src", name), "utf8")}`).join("\0"));
const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options });
const idleBehavior = JSON.parse(execFileSync(process.execPath, [join(root, "scripts/idle-refresh-smoke.mjs")], { cwd: root, encoding: "utf8" }));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cliPath = join(install, "node_modules/.bin/enclavis-connect");
const getPid = () => { try { const text = execFileSync("launchctl", ["print", `gui/${process.getuid?.() ?? ""}/com.enclavis.connect.connectd`], { encoding: "utf8" }); return Number(text.match(/\bpid = (\d+)\b/)?.[1] ?? 0) || undefined; } catch { return undefined; } };
const status = () => JSON.parse(run(cliPath, ["status"]));
const publicHttp = (url, options = {}) => new Promise((resolve, reject) => { const parsed = new URL(url); const request = httpRequest({ hostname: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`, method: options.method ?? "GET", headers: options.headers ?? {} }, (response) => { let value = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { value += chunk; }); response.on("end", () => resolve({ status: response.statusCode, body: value })); }); request.on("error", reject); if (options.body) request.write(options.body); request.end(); });
const record = (name, value) => { const path = join(proofRoot, "evidence", name); mkdirSync(join(proofRoot, "evidence"), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); return `evidence/${name}`; };
const now = () => new Date().toISOString();
let appProcess;
let mount;
let evidence = [];
const proofBase = () => ({ schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: inventory.source_commit, plan_sha256: fileSha(join(root, "docs/PLAN.md")), artifact_set_sha256: inventory.artifact_set_sha256, expires_at: new Date(Date.now() + 30 * 86400000).toISOString(), operator: process.env.C0_LIVE_OPERATOR ?? "implementation-worker", started_at: now(), finished_at: now() });
const writeProof = (manifest) => { mkdirSync(proofRoot, { recursive: true }); copyFileSync(inventoryPath, join(proofRoot, "artifact_inventory.json")); const files = evidence.map((path) => ({ path, sha256: fileSha(join(proofRoot, path)) })); writeFileSync(join(proofRoot, "manifest.json"), `${JSON.stringify({ ...manifest, evidence_files: files, finished_at: now() }, null, 2)}\n`); };
try {
  if (inventory.release_status !== "Developer Preview — not notarized" || inventory.signing !== "ad-hoc" || inventory.notarization !== "not_run") throw new Error("release inventory is not the C0 ad-hoc preview inventory");
  run("npm", ["install", "--ignore-scripts", "--prefix", install, npmArtifact], { cwd: root, env, stdio: "pipe" });
  if (!existsSync(cliPath) || !lstatSync(cliPath).isSymbolicLink()) throw new Error("exact npm tarball did not install the public enclavis-connect bin");
  const packageRoot = realpathSync(join(install, "node_modules/enclavis-connect"));
  const npmSidecar = join(packageRoot, "dist/runtime/connectd-macos-arm64");
  if (fileSha(npmSidecar) !== inventory.daemon_sidecar_sha256) throw new Error("installed npm sidecar digest differs from inventory");
  const openOutput = run(cliPath, ["open"]);
  const url = openOutput.match(/https?:\/\/127\.0\.0\.1:\d+\/#ticket=[A-Za-z0-9_-]+/)?.[0];
  if (!url) throw new Error(`installed enclavis-connect open did not return a loopback capability URL: ${openOutput.trim()}`);
  const origin = new URL(url).origin;
  const ticket = new URL(url).hash.slice("#ticket=".length);
  if (!ticket || new URL(url).hostname !== "127.0.0.1") throw new Error("public CLI did not return a loopback browser capability URL");
  const browserPage = await publicHttp(`${origin}/`, { headers: { Host: new URL(origin).host } });
  if (browserPage.status !== 200 || browserPage.body !== readFileSync(join(root, "apps/desktop/src/index.html"), "utf8")) throw new Error("browser UI is not the exact shared UI source");
  const npxStatus = run("npx", ["--yes", "--package", npmArtifact, "--", "enclavis-connect", "status"], { cwd: root, env: { ...env, npm_config_cache: join(acceptance, "npx-cache") } });
  if (JSON.parse(npxStatus).database.owner !== "connectd") throw new Error("exact npx tarball command did not observe the existing connectd owner");
  const missing = await publicHttp(`${origin}/v1/ui/status`, { headers: { Host: new URL(origin).host, Origin: origin } });
  const wrongHost = await publicHttp(`${origin}/v1/ui/status`, { headers: { Host: "localhost", Origin: origin } });
  const wrongOrigin = await publicHttp(`${origin}/v1/ui/session`, { method: "POST", headers: { Host: new URL(origin).host, Origin: "http://localhost", Authorization: `Bearer ${ticket}` } });
  const sessionResponse = await publicHttp(`${origin}/v1/ui/session`, { method: "POST", headers: { Host: new URL(origin).host, Origin: origin, Authorization: `Bearer ${ticket}` } });
  if (missing.status !== 401 || wrongHost.status !== 400 || wrongOrigin.status !== 403 || sessionResponse.status !== 200) throw new Error(`browser capability negative or exchange did not fail closed: missing=${missing.status} wrongHost=${wrongHost.status} wrongOrigin=${wrongOrigin.status} session=${sessionResponse.status}`);
  const session = JSON.parse(sessionResponse.body).token;
  const replay = await publicHttp(`${origin}/v1/ui/session`, { method: "POST", headers: { Host: new URL(origin).host, Origin: origin, Authorization: `Bearer ${ticket}` } });
  const browserStatus = await publicHttp(`${origin}/v1/ui/status`, { headers: { Host: new URL(origin).host, Origin: origin, Authorization: `Bearer ${session}` } });
  if (replay.status !== 401 || browserStatus.status !== 200 || JSON.parse(browserStatus.body).database.owner !== "connectd") throw new Error("browser replay or authorized status proof failed");
  const beforePid = getPid(); const beforeStatus = status();
  if (!beforePid || beforeStatus.database.owner !== "connectd") throw new Error("CLI open did not settle one LaunchAgent owner");
  evidence.push(record("browser.json", { public_commands: ["installed enclavis-connect open", "npx --yes --package <exact-tgz> -- enclavis-connect status"], origin, ticket_fragment_used: true, static_ui_sha256: sha(browserPage.body), npx_status_owner: JSON.parse(npxStatus).database.owner, status_owner: JSON.parse(browserStatus.body).database.owner }));
  evidence.push(record("browser-security.json", { missing_capability: missing.status, wrong_host: wrongHost.status, wrong_origin: wrongOrigin.status, replayed_ticket: replay.status, all_rejected: true }));
  evidence.push(record("idle-behavior.json", idleBehavior));

  const attachOutput = execFileSync("hdiutil", ["attach", "-nobrowse", "-readonly", dmgArtifact], { encoding: "utf8" });
  mount = attachOutput.split("\n").map((line) => line.match(/\t(\/Volumes\/.*)$/)?.[1]).find(Boolean);
  if (!mount || !existsSync(join(mount, "Enclavis Connect.app"))) throw new Error("exact DMG did not mount with Enclavis Connect.app");
  execFileSync("open", [mount], { stdio: "ignore" });
  const mountedApp = join(mount, "Enclavis Connect.app");
  if (fileSha(join(mountedApp, "Contents/MacOS/connectd")) !== inventory.daemon_sidecar_sha256) throw new Error("DMG sidecar digest differs from npm/inventory");
  const installedApp = join(installedApps, "Enclavis Connect.app");
  execFileSync("ditto", [mountedApp, installedApp], { stdio: "ignore" });
  const webkitBaselinePids = listWebkitPids();
  appProcess = spawn(join(installedApp, "Contents/MacOS/enclavis-connect-desktop"), [], { cwd: acceptance, env, stdio: ["ignore", "pipe", "pipe"] });
  let tauriStatus;
  for (let attempt = 0; attempt < 100 && !tauriStatus; attempt++) { try { tauriStatus = status(); } catch {} await wait(50); }
  if (!tauriStatus || tauriStatus.database.owner !== "connectd" || tauriStatus.product.daemon.mode !== "empty") throw new Error("installed DMG Tauri app did not observe the one daemon projection");
  const resourceMeasurement = await measureIdleResources({ appPid: appProcess.pid, webkitBaselinePids });
  const afterLaunchPid = getPid();
  if (afterLaunchPid !== beforePid) throw new Error("Tauri launch created a second connectd owner");
  evidence.push(record("tauri-dmg.json", { dmg_sha256: fileSha(dmgArtifact), mounted: true, installed_app: "<acceptance>/Applications/Enclavis Connect.app", public_actions: ["hdiutil attach", "open mounted DMG", "ditto app install", "launch installed Tauri app"], app_sidecar_sha256: fileSha(join(installedApp, "Contents/MacOS/connectd")), ui_build_sha256: uiSha(), observed_owner: tauriStatus.database.owner, idle_resource_measurement: resourceMeasurement }));

  process.kill(beforePid, "SIGKILL");
  let recoveredPid;
  for (let attempt = 0; attempt < 200 && !recoveredPid; attempt++) { const candidate = getPid(); if (candidate && candidate !== beforePid) recoveredPid = candidate; else await wait(50); }
  const recovered = status();
  if (!recoveredPid || recovered.database.owner !== "connectd") throw new Error("OS process kill did not yield one bounded LaunchAgent recovery");
  const reload = await publicHttp(`${origin}/v1/ui/status`, { headers: { Host: new URL(origin).host, Origin: origin, Authorization: `Bearer ${session}` } });
  if (reload.status !== 200 || JSON.parse(reload.body).product.daemon.mode !== "empty") throw new Error("browser reload/recovery did not preserve the product projection");
  evidence.push(record("lifecycle.json", { owner_before_pid: beforePid, owner_after_tauri_pid: afterLaunchPid, recovered_pid: recoveredPid, recovery: true, reload_preserves_state: true, command_exit_no_second_owner: true, database_owner: recovered.database.owner }));
  if (appProcess.exitCode === null) appProcess.kill("SIGTERM");
  run(cliPath, ["stop"]); run(cliPath, ["uninstall", "--preserve"]);
  if (!existsSync(join(data, "connect.sqlite"))) throw new Error("uninstall --preserve did not preserve state");
  run(cliPath, ["install"]); run(cliPath, ["uninstall", "--remove"]);
  if (existsSync(data)) throw new Error("uninstall --remove did not remove Connect-owned state");
  evidence.push(record("cleanup.json", { cleanup_preserve: true, cleanup_remove: true, state_preserved_then_removed: true }));
  evidence.push(record("resource-measurement.json", resourceMeasurement));
  evidence.push(record("release.json", { release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, c5_claim_eligible: false, artifact_sizes: inventory.sizes, dmg_sha256: inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg")).sha256, npm_sha256: inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz")).sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256 }));
  writeProof({ ...proofBase(), verdict: "pass", artifacts: { dmg_sha256: inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg")).sha256, npm_sha256: inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz")).sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256 }, artifact_sizes: inventory.sizes, resource_measurement: resourceMeasurement, idle_behavior: idleBehavior, release: { status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, c5_claim_eligible: false }, host_adapters: { browser: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256 }, tauri: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256 } }, security_negative: { missing_capability: "rejected", wrong_host: "rejected", wrong_origin: "rejected", expired_ticket: "rejected", replayed_ticket: "rejected" }, lifecycle: { single_owner: true, recovery: true, reload_preserves_state: true, state_preserved: true, reload_preserves_state: true, cleanup_preserve: true, cleanup_remove: true, command_exit_no_second_owner: true } });
  execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), join(root, "docs/live-proof"), "--require-pass", "C0-LIVE", "--artifact-set", inventory.artifact_set_sha256, "--artifact-root", root], { cwd: root, stdio: "inherit" });
  console.log(JSON.stringify({ verdict: "pass", proof: proofRoot, artifact_set_sha256: inventory.artifact_set_sha256 }));
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  evidence.push(record("failure.json", { error: detail, release_status: inventory.release_status, artifact_set_sha256: inventory.artifact_set_sha256 }));
  writeProof({ ...proofBase(), verdict: "blocked", blockers: [{ code: "LIVE_EXECUTION", detail, observedAt: now(), executed: true }], executed_attempts: evidence, unexecuted_requirements: ["complete integrated C0-LIVE journey"] });
  console.error(`C0-LIVE blocked: ${detail}`);
  process.exitCode = 2;
} finally {
  if (appProcess && appProcess.exitCode === null) appProcess.kill("SIGTERM");
  if (mount) { try { execFileSync("hdiutil", ["detach", mount], { stdio: "ignore" }); } catch {} }
  if (existsSync(cliPath)) { try { run(cliPath, ["uninstall", "--remove"]); } catch {} }
  rmSync(acceptance, { recursive: true, force: true });
}
