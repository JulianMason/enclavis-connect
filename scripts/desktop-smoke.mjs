import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { measureIdleResources } from "./idle-resource-measure.mjs";
import { LATEST_SCHEMA_VERSION } from "./schema-version.mjs";

const root = new URL("..", import.meta.url).pathname;
const app = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
const binary = join(app, "Contents/MacOS/enclavis-connect-desktop");
const sidecar = join(app, "Contents/MacOS/connectd");
if (!existsSync(binary) || !existsSync(sidecar)) throw new Error("desktop smoke requires the built Tauri .app and packaged sidecar resource");
execFileSync(process.execPath, [join(root, "scripts/inspect-desktop-artifact.mjs")], { cwd: root, stdio: "inherit" });
const hash = (path) => {
  const stat = lstatSync(path);
  if (stat.isFile()) return createHash("sha256").update(readFileSync(path)).digest("hex");
  if (stat.isDirectory()) {
    const digest = createHash("sha256");
    for (const name of readdirSync(path).sort()) { digest.update(name); digest.update(hash(join(path, name))); }
    return digest.digest("hex");
  }
  throw new Error(`expected file or directory at ${path}`);
};
const staging = mkdtempSync(join(tmpdir(), "ec-desktop-"));
const launchLabel = `com.enclavis.connect.test.${process.pid}`;
const home = join(staging, "home");
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, ENCLAVIS_CONNECT_LAUNCH_LABEL: launchLabel };
const status = () => new Promise((resolve, reject) => {
  const req = request({ socketPath: socket, path: "/v1/control/action", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { body += chunk; });
    res.on("end", () => res.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error(`status ${res.statusCode}`)));
  });
  req.on("error", reject);
  req.write(JSON.stringify({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} }));
  req.end();
});
const appProcess = spawn(binary, ["-ApplePersistenceIgnoreState", "YES"], { cwd: staging, env, stdio: ["ignore", "pipe", "pipe"] });
try {
  let observed;
  const startedAt = Date.now();
  let startupMs;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !observed) {
    try { observed = await status(); startupMs = Date.now() - startedAt; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  if (!observed || observed.database.owner !== "connectd" || observed.product.daemon.mode !== "empty") {
    const errorLog = join(data, "connectd.error.log");
    const output = existsSync(errorLog) ? readFileSync(errorLog, "utf8") : "missing stderr log";
    throw new Error(`packaged Desktop did not start the packaged daemon and expose the healthy empty projection\n${output}`);
  }
  let idleResources;
  try {
    idleResources = await measureIdleResources({ appPid: appProcess.pid, daemonLaunchLabel: launchLabel });
  } catch (error) {
    if (!error?.report || !error?.diagnostic) throw new Error("desktop smoke idle resource measurement exited without a typed report");
    writeFileSync(join(root, "artifacts/desktop-smoke.json"), `${JSON.stringify({ schema: "DesktopArtifactSmokeV2", status: "desktop-artifact-smoke-fail", startup_ms: startupMs, idle_resources: error.diagnostic, error: { name: error.name, message: error.message, verdict: error.verdict } }, null, 2)}\n`);
    throw error;
  }
  const report = { schema: "DesktopArtifactSmokeV2", status: "desktop-artifact-smoke-pass", app_sha256: hash(app), sidecar_sha256: hash(sidecar), daemon_owner: observed.database.owner, startup_ms: startupMs, sqlite_control_contract: Number.isInteger(observed.database.schemaVersion) && observed.database.schemaVersion >= 1 && observed.database.schemaVersion <= LATEST_SCHEMA_VERSION, credential_adapter_bundled: observed.credentialStore.secretMaterialRead === false, startup_under_two_seconds: startupMs < 2_000, idle_resources: idleResources };
  writeFileSync(join(root, "artifacts/desktop-smoke.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
} finally {
  try { execFileSync(sidecar, ["lifecycle", "uninstall", "--remove"], { env, stdio: "ignore" }); } catch {}
  appProcess.kill("SIGTERM");
  const exitDeadline = Date.now() + 2_000;
  while (appProcess.exitCode === null && Date.now() < exitDeadline) await new Promise((resolve) => setTimeout(resolve, 25));
  if (appProcess.exitCode === null) appProcess.kill("SIGKILL");
  rmSync(staging, { recursive: true, force: true });
}
