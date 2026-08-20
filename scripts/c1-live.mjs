import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { runOwnedCommand } from "./bounded-io.mjs";
import { c1RunnerLegs, digest, inventoryArtifactPath, loadOrCreateState, readInventory, recordLeg, recoverRecordedLegs } from "./c1-live-state.mjs";

const root = new URL("..", import.meta.url).pathname;
const stateRoot = process.env.C1_LIVE_STATE_ROOT ?? join(homedir(), ".cache", "ec", "c1-live");
const argument = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const runId = argument("--run-id");
const through = argument("--through") ?? "daemon";
const inventoryPath = argument("--inventory") ?? join(root, "artifacts", "release-inventory.json");
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const fail = (message) => { throw new Error(`C1-LIVE ${message}`); };
const requireFile = (path, label) => { if (!existsSync(path)) fail(`${label} is missing`); return path; };
const jsonStatus = async (socket) => new Promise((resolve, reject) => {
  const call = request({ socketPath: socket, path: "/v1/control/status", method: "GET" }, (response) => {
    let body = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { body += chunk; }); response.on("end", () => {
      if (response.statusCode !== 200) return reject(new Error(`control status returned ${response.statusCode}`));
      try { resolve(JSON.parse(body)); } catch (error) { reject(new Error("control status was not JSON", { cause: error })); }
    });
  });
  call.on("error", reject); call.end();
});

const inventory = readInventory(inventoryPath);
const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (!runId) fail("requires --run-id <lowercase-id>");
if (!["preflight", "install", "daemon"].includes(through)) fail(`does not implement --through ${through} yet`);
let state = loadOrCreateState({ stateRoot, runId, commitSha, inventory });
state = recoverRecordedLegs({ stateRoot, runId });
const artifact = (suffix) => {
  try { return inventoryArtifactPath({ root, inventory, suffix }); } catch (error) { fail(error instanceof Error ? error.message.replace(/^C1 runner /, "") : String(error)); }
};
const environment = { ...process.env, HOME: state.paths.home, ENCLAVIS_CONNECT_DATA_DIR: state.paths.data, ENCLAVIS_CONNECT_SOCKET: state.paths.socket, ENCLAVIS_CONNECT_LAUNCH_LABEL: state.launch_label, CODEX_HOME: state.paths.codex_home, CLAUDE_CONFIG_DIR: state.paths.claude_config };

const preflight = async () => {
  for (const path of [state.paths.home, state.paths.data, state.paths.npm_install, state.paths.applications]) if (existsSync(path)) fail(`fresh run path already exists: ${path}`);
  mkdirSync(state.paths.codex_home, { recursive: true, mode: 0o700 }); mkdirSync(state.paths.claude_config, { recursive: true, mode: 0o700 }); mkdirSync(state.paths.npm_install, { recursive: true, mode: 0o700 }); mkdirSync(state.paths.applications, { recursive: true, mode: 0o700 });
  return { existing_state: false, source_checkout_present: false, disposable_home: true };
};

const install = async () => {
  const npm = artifact(".tgz"); const dmg = artifact(".dmg");
  await runOwnedCommand("npm", ["install", "--ignore-scripts", "--prefix", state.paths.npm_install, npm.path], { cwd: root, env: environment, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 120_000, label: "C1 install exact npm tarball" });
  const packageRoot = join(state.paths.npm_install, "node_modules", "enclavis-connect"); const cli = join(state.paths.npm_install, "node_modules", ".bin", "enclavis-connect"); const sidecar = requireFile(join(packageRoot, "dist", "runtime", "connectd-macos-arm64"), "installed npm sidecar");
  if (digest(sidecar) !== inventory.daemon_sidecar_sha256) fail("installed npm sidecar digest differs from inventory");
  let mount;
  try {
    const output = await runOwnedCommand("hdiutil", ["attach", "-nobrowse", "-readonly", dmg.path], { cwd: root, encoding: "utf8", timeoutMs: 60_000, label: "C1 attach exact DMG" });
    mount = output.split("\n").map((line) => line.match(/\t(\/Volumes\/.*)$/)?.[1]).find(Boolean);
    const mountedApp = mount && join(mount, "Enclavis Connect.app"); if (!mountedApp || !existsSync(mountedApp)) fail("exact DMG did not mount its application");
    await runOwnedCommand("ditto", [mountedApp, join(state.paths.applications, "Enclavis Connect.app")], { cwd: root, timeoutMs: 120_000, label: "C1 copy exact mounted application" });
  } finally { if (mount) await runOwnedCommand("hdiutil", ["detach", mount], { cwd: root, timeoutMs: 60_000, label: "C1 detach exact DMG" }).catch(() => undefined); }
  await runOwnedCommand(cli, ["start"], { cwd: state.paths.home, env: environment, timeoutMs: 45_000, label: "C1 start installed daemon" });
  let status; const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !status) { try { status = await jsonStatus(state.paths.socket); } catch { await wait(100); } }
  if (!status || status.database?.owner !== "connectd" || status.product?.daemon?.status !== "healthy") fail("installed daemon did not become healthy");
  return { npm_sha256: npm.entry.sha256, dmg_sha256: dmg.entry.sha256, daemon_status: "healthy", database_owner: status.database.owner, disposable_home: true };
};

const phases = { preflight, install };
const requested = through === "daemon" ? ["preflight", "install"] : c1RunnerLegs.slice(0, c1RunnerLegs.indexOf(through) + 1);
for (const name of requested) {
  if (state.legs[name].status === "passed") continue;
  if (!(name in phases)) break;
  const fact = await phases[name](); recordLeg({ stateRoot, runId, name, status: "passed", fact });
}
console.log(JSON.stringify({ schema: "C1LiveRunnerResultV1", run_id: runId, state_root: stateRoot, completed_through: through, next_leg: c1RunnerLegs.find((name) => loadOrCreateState({ stateRoot, runId, commitSha, inventory }).legs[name].status === "pending") ?? null }));
