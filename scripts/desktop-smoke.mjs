import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";

const root = new URL("..", import.meta.url).pathname;
const app = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
const binary = join(app, "Contents/MacOS/enclavis-connect-desktop");
const sidecar = join(app, "Contents/Resources/resources/connectd-macos-arm64");
if (!existsSync(binary) || !existsSync(sidecar)) throw new Error("desktop smoke requires the built Tauri .app and packaged sidecar resource");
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
const home = join(staging, "home");
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
const fixture = JSON.parse(readFileSync(join(root, "fixtures/contracts/empty-product-projection.v1.json"), "utf8"));
const status = () => new Promise((resolve, reject) => {
  const req = request({ socketPath: socket, path: "/v1/control/status", method: "GET" }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { body += chunk; });
    res.on("end", () => res.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error(`status ${res.statusCode}`)));
  });
  req.on("error", reject);
  req.end();
});
const launchDomain = `gui/${process.getuid?.() ?? ""}`;
const launchAgent = `${launchDomain}/com.enclavis.connect.connectd`;
const appProcess = spawn(binary, [], { cwd: staging, env, stdio: ["ignore", "pipe", "pipe"] });
try {
  let observed;
  const startedAt = Date.now();
  let startupMs;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !observed) {
    try { observed = await status(); startupMs = Date.now() - startedAt; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  if (!observed || observed.database.owner !== "connectd" || observed.product.daemon.mode !== "offline-empty") {
    let launchState = "";
    try { launchState = execFileSync("launchctl", ["print", launchAgent], { encoding: "utf8" }); } catch (error) { launchState = error instanceof Error ? error.message : "launchctl print failed"; }
    const errorLog = join(data, "connectd.error.log");
    const output = existsSync(errorLog) ? readFileSync(errorLog, "utf8") : "missing stderr log";
    throw new Error(`packaged Desktop did not start the packaged daemon and expose the healthy empty projection\n${launchState}\n${output}`);
  }
  const report = { schema: "DesktopArtifactSmokeV1", status: "desktop-artifact-smoke-pass", app_sha256: hash(app), sidecar_sha256: hash(sidecar), daemon_owner: observed.database.owner, startup_ms: startupMs, sqlite_control_contract: observed.database.schemaVersion === 1, credential_adapter_bundled: observed.credentialStore.secretMaterialRead === false, byte_identical_fixture: JSON.stringify(observed.product) === JSON.stringify(fixture), startup_under_two_seconds: startupMs < 2_000 };
  writeFileSync(join(root, "artifacts/desktop-smoke.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
} finally {
  try { execFileSync("launchctl", ["bootout", launchAgent], { stdio: "ignore" }); } catch {}
  appProcess.kill("SIGTERM");
  await new Promise((resolve) => appProcess.once("exit", resolve));
  rmSync(staging, { recursive: true, force: true });
}
