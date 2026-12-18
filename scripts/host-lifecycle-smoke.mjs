import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { probeSqliteOwner } from "./sqlite-owner-probe.mjs";

const root = new URL("..", import.meta.url).pathname;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const inventoryPath = join(root, "artifacts/release-inventory.json");
if (!existsSync(inventoryPath)) throw new Error(`host lifecycle smoke requires release inventory: ${inventoryPath}`);
let inventory;
try { inventory = JSON.parse(readFileSync(inventoryPath, "utf8")); } catch { throw new Error(`host lifecycle smoke inventory is not JSON: ${inventoryPath}`); }
const inventoryDigest = sha256(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, sdk_package: inventory.sdk_package, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, conductor_runtime_sha256: inventory.conductor_runtime_sha256, conductor_manifest_sha256: inventory.conductor_manifest_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const currentCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.platform !== "darwin-arm64" || inventory.source_commit !== currentCommit || inventory.artifact_set_sha256 !== inventoryDigest) throw new Error("host lifecycle smoke inventory is not bound to the current source commit and artifact set");
const npmArtifacts = Array.isArray(inventory.artifacts) ? inventory.artifacts.filter((entry) => entry?.relative_path?.endsWith(".tgz")) : [];
if (npmArtifacts.length !== 1 || !/^[0-9a-f]{64}$/.test(npmArtifacts[0]?.sha256 ?? "")) throw new Error("host lifecycle smoke inventory must declare exactly one npm tarball");
const relativeTarball = npmArtifacts[0].relative_path;
if (!relativeTarball.startsWith("artifacts/") || relativeTarball.includes("\\") || relativeTarball.split("/").includes("..")) throw new Error("host lifecycle smoke inventory tarball path must be a safe artifacts-relative path");
const tarball = resolve(root, relativeTarball);
if (tarball !== resolve(root, "artifacts", relativeTarball.slice("artifacts/".length))) throw new Error("host lifecycle smoke inventory tarball path escapes the repository");
if (!existsSync(tarball) || sha256(readFileSync(tarball)) !== npmArtifacts[0].sha256) throw new Error("host lifecycle smoke npm tarball differs from inventory");
const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-host-") );
const launchLabel = `com.enclavis.connect.test.${process.pid}`;
const home = join(staging, "home");
const data = join(staging, "data");
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: join(data, "connectd.sock"), ENCLAVIS_CONNECT_LAUNCH_LABEL: launchLabel };
let packageRoot;
let cli;
let sidecar;
const run = (args, commandEnv = env) => execFileSync(process.execPath, [cli, ...args], { cwd: staging, env: commandEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const runAsync = (args, commandEnv = env) => new Promise((resolve, reject) => { const child = spawn(process.execPath, [cli, ...args], { cwd: staging, env: commandEnv, stdio: ["ignore", "pipe", "pipe"] }); let stderr = ""; child.stderr?.on("data", (chunk) => { stderr += chunk; }); child.on("error", reject); child.on("close", (code) => resolve({ code: code ?? 1, stderr })); });
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const launchdPid = () => {
  try {
    const output = execFileSync("launchctl", ["print", `gui/${process.getuid?.() ?? ""}/${launchLabel}`], { encoding: "utf8" });
    const pid = output.match(/\bpid = (\d+)\b/)?.[1];
    return pid ? Number(pid) : undefined;
  } catch { return undefined; }
};
const launchdLoaded = () => {
  try { execFileSync("launchctl", ["print", `gui/${process.getuid?.() ?? ""}/${launchLabel}`], { stdio: "ignore" }); return true; } catch { return false; }
};
const ownerLeaseHeld = () => {
  const lock = join(data, "connectd-owner.sqlite");
  if (!existsSync(lock)) return false;
  return probeSqliteOwner(lock) === "contended";
};
const mustFail = (args, commandEnv) => {
  try { run(args, commandEnv); throw new Error(`expected lifecycle command to fail: ${args.join(" ")}`); } catch (error) {
    if (error instanceof Error && error.message.startsWith("expected lifecycle")) throw error;
  }
};
const waitForLaunchdPid = async (timeout = 5_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const pid = launchdPid();
    if (pid) return pid;
    await sleep(50);
  }
  return undefined;
};
try {
  execFileSync("npm", ["install", "--ignore-scripts", "--prefix", staging, tarball], { cwd: root, stdio: "ignore" });
  packageRoot = join(staging, "node_modules", "enclavis-connect");
  cli = join(staging, "node_modules", ".bin", "enclavis-connect");
  const packageRuntime = join(packageRoot, "dist/runtime");
  sidecar = join(packageRuntime, "connectd-macos-arm64");
  const runtimeVersion = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
  if (typeof runtimeVersion !== "string" || runtimeVersion.length === 0 || runtimeVersion === "." || runtimeVersion === ".." || /[\\/\0]/.test(runtimeVersion)) throw new Error("extracted npm package runtime version must be a safe non-empty path segment");
  const conductorRuntime = join(packageRuntime, "conductor-runtime.cjs");
  const conductorManifest = join(packageRuntime, "conductor-runtime-manifest.json");
  if (!existsSync(sidecar) || sha256(readFileSync(sidecar)) !== inventory.daemon_sidecar_sha256 || !existsSync(conductorRuntime) || sha256(readFileSync(conductorRuntime)) !== inventory.conductor_runtime_sha256 || !existsSync(conductorManifest) || sha256(readFileSync(conductorManifest)) !== inventory.conductor_manifest_sha256) throw new Error("extracted npm daemon or Conductor runtime differs from inventory");
  // Exercise the normal npm default sidecar path: no override, so the CLI may repair the npm-normalized mode itself.
  delete env.ENCLAVIS_CONNECT_SIDECAR;
  env.ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR = packageRuntime;
  const concurrentInstallRounds = 5;
  const concurrentInstallers = 8;
  let concurrentRefusals = 0;
  for (let round = 0; round < concurrentInstallRounds; round += 1) {
    const results = await Promise.all(Array.from({ length: concurrentInstallers }, () => runAsync(["install"])));
    concurrentRefusals += results.filter((result) => result.code !== 0 && result.stderr.includes("refusing unowned non-empty Connect data directory")).length;
    const failed = results.filter((result) => result.code !== 0);
    if (failed.length !== 0) throw new Error(`concurrent lifecycle failed (${failed.length}): ${failed.map((result) => result.stderr).join("\n")}`);
    run(["uninstall", "--remove"]);
  }
  run(["install"]);
  const launchAgent = join(home, `Library/LaunchAgents/${launchLabel}.plist`);
  if (!existsSync(launchAgent)) throw new Error("install did not create the per-user LaunchAgent");
  const plist = readFileSync(launchAgent, "utf8");
  const stableSidecar = join(data, "runtime", runtimeVersion, "Enclavis Connect");
   if (!plist.includes(stableSidecar) || plist.includes(sidecar) || !plist.includes(data) || !plist.includes(join(data, "connectd.sock")) || !plist.includes(`<key>HOME</key><string>${home}</string>`) || !plist.includes("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>")) throw new Error("LaunchAgent does not bind the stable Connect-owned sidecar, exact data/socket paths, install-time HOME, and conditional crash-only KeepAlive");
  const unchangedBytes = readFileSync(launchAgent);
  const unchangedMtime = statSync(launchAgent).mtimeMs;
  run(["install"]);
  if (!readFileSync(launchAgent).equals(unchangedBytes) || statSync(launchAgent).mtimeMs !== unchangedMtime) throw new Error("idempotent install rewrote unchanged LaunchAgent bytes");
  const alternateSidecar = join(staging, "connectd-alternate");
  copyFileSync(sidecar, alternateSidecar);
  chmodSync(alternateSidecar, 0o755);
  const changedEnv = { ...env, ENCLAVIS_CONNECT_SIDECAR: alternateSidecar };
  run(["install"], changedEnv);
  if (!readFileSync(launchAgent, "utf8").includes(stableSidecar) || readFileSync(launchAgent, "utf8").includes(alternateSidecar) || !readFileSync(stableSidecar).equals(readFileSync(alternateSidecar))) throw new Error("changed sidecar install did not atomically replace the stable installed sidecar");
  env.ENCLAVIS_CONNECT_SIDECAR = alternateSidecar;
  run(["start"]);
  const crashedPid = await waitForLaunchdPid();
  if (!crashedPid) throw new Error("packaged start did not expose one LaunchAgent PID");
  // launchd applies its ten-second minimum-runtime throttle to a newly
  // bootstrapped agent; let the healthy process clear that policy before the
  // intentional crash observation.
  await sleep(10_500);
  execFileSync("kill", ["-KILL", String(crashedPid)]);
  let restartedPid;
  const restartDeadline = Date.now() + 5_000;
  while (Date.now() < restartDeadline) {
    const candidate = launchdPid();
    if (candidate && candidate !== crashedPid) { restartedPid = candidate; break; }
    await sleep(50);
  }
  if (!restartedPid || restartedPid === crashedPid) throw new Error("crash-only KeepAlive did not produce one bounded distinct restart");
  let recoveredStatus;
  const recoveredDeadline = Date.now() + 5_000;
  while (Date.now() < recoveredDeadline && !recoveredStatus) { try { recoveredStatus = JSON.parse(run(["status"])); } catch { await sleep(50); } }
  if (!recoveredStatus) throw new Error("SIGKILL launchd restart did not settle a responding control socket");
  if (!ownerLeaseHeld()) throw new Error("SIGKILL recovery did not hold exactly one kernel SQLite owner lease");
  if (recoveredStatus.database?.owner !== "connectd" || !existsSync(join(data, "connectd.sock")) || !readFileSync(stableSidecar).equals(readFileSync(alternateSidecar))) throw new Error("SIGKILL recovery did not settle one live owner/socket with stable package bytes");
  run(["stop"]);
  await sleep(250);
  if (launchdPid() || launchdLoaded() || existsSync(join(data, "connectd.sock")) || ownerLeaseHeld()) throw new Error("clean lifecycle stop did not unload the LaunchAgent and settle socket/owner lease");
  run(["start"]);
  rmSync(alternateSidecar);
  // The removed alternate was an explicit override; later CLI calls return to the packaged default path.
  delete env.ENCLAVIS_CONNECT_SIDECAR;
  const sourceRemovedStatus = JSON.parse(run(["status"]));
  if (sourceRemovedStatus.database?.owner !== "connectd") throw new Error("removing npm source sidecar stranded the stable installed daemon");
  copyFileSync(stableSidecar, alternateSidecar);
  chmodSync(alternateSidecar, 0o755);
  let status;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !status) {
    try { status = JSON.parse(run(["status"])); } catch { await new Promise((resolve) => setTimeout(resolve, 40)); }
  }
  if (!status || status.database.owner !== "connectd") {
    let launchState = "";
    try { launchState = execFileSync("launchctl", ["print", `gui/${process.getuid?.() ?? ""}/${launchLabel}`], { encoding: "utf8" }); } catch (error) { launchState = error instanceof Error ? error.message : "launchctl print failed"; }
    const logPath = join(data, "connectd.error.log");
    const output = existsSync(logPath) ? readFileSync(logPath, "utf8") : "missing stderr log";
    throw new Error(`packaged CLI did not reach the LaunchAgent daemon\n${launchState}\n${output}`);
  }
  run(["stop"]);
  run(["uninstall", "--preserve"]);
  if (!existsSync(data) || existsSync(launchAgent)) throw new Error("uninstall --preserve did not preserve state and remove the LaunchAgent");
  run(["install"]);
  run(["start"]);
  const sentinel = join(data, "operator-sentinel.txt");
  writeFileSync(sentinel, "must survive Connect remove\n");
  run(["uninstall", "--remove"]);
  if (!existsSync(data) || !existsSync(sentinel) || existsSync(launchAgent)) throw new Error("uninstall --remove did not preserve unknown files while removing Connect-owned state");
  const absentData = join(staging, "absent-data");
  const absentEnv = { ...env, ENCLAVIS_CONNECT_DATA_DIR: absentData, ENCLAVIS_CONNECT_SOCKET: join(absentData, "connectd.sock") };
  run(["uninstall", "--remove"], absentEnv); run(["uninstall", "--remove"], absentEnv);
  const partialData = join(staging, "partial-data");
  const partialEnv = { ...env, ENCLAVIS_CONNECT_DATA_DIR: partialData, ENCLAVIS_CONNECT_SOCKET: join(partialData, "connectd.sock") };
  run(["install"], partialEnv); run(["start"], partialEnv); run(["uninstall", "--preserve"], partialEnv);
  rmSync(join(partialData, "connect.sqlite"), { force: true });
  run(["uninstall", "--remove"], partialEnv);
  if (existsSync(partialData)) throw new Error("marker-present/database-absent retry did not remove the now-empty owned state");
  const corruptData = join(staging, "corrupt-data");
  const corruptEnv = { ...env, ENCLAVIS_CONNECT_DATA_DIR: corruptData, ENCLAVIS_CONNECT_SOCKET: join(corruptData, "connectd.sock") };
  run(["install"], corruptEnv);
  run(["stop"], corruptEnv);
  writeFileSync(join(corruptData, "connect.sqlite"), "not a SQLite database\n");
  mustFail(["uninstall", "--remove"], corruptEnv);
  if (existsSync(launchAgent)) throw new Error("corrupt-state uninstall left the LaunchAgent registered");
  const missingData = join(staging, "missing-data");
  const missingEnv = { ...env, ENCLAVIS_CONNECT_DATA_DIR: missingData, ENCLAVIS_CONNECT_SOCKET: join(missingData, "connectd.sock") };
  run(["install"], missingEnv);
  run(["uninstall", "--remove"], missingEnv);
  if (existsSync(launchAgent)) throw new Error("missing-state uninstall left the LaunchAgent registered");
  for (const broad of ["/", home, join(home, "Library"), join(home, "Library/Application Support")]) {
    mustFail(["install"], { ...env, ENCLAVIS_CONNECT_DATA_DIR: broad });
  }
  const unowned = join(staging, "unowned");
  writeFileSync(join(mkdtempSync(join(staging, "unowned-parent-")), "sentinel"), "sentinel");
  rmSync(unowned, { recursive: true, force: true });
  execFileSync("mkdir", ["-p", unowned]);
  writeFileSync(join(unowned, "sentinel"), "not Connect state");
  mustFail(["install"], { ...env, ENCLAVIS_CONNECT_DATA_DIR: unowned });
  console.log(JSON.stringify({ status: "host-lifecycle-smoke-pass", preserve: true, remove: true, concurrent_install_rounds: concurrentInstallRounds, concurrent_installers: concurrentInstallers, concurrent_refusals: concurrentRefusals }));
} finally {
  try { if (cli && existsSync(cli)) run(["uninstall", "--remove"]); } catch {}
  rmSync(staging, { recursive: true, force: true });
}
