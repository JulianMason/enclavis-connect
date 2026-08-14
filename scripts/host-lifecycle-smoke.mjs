import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const tarball = execFileSync("find", [join(root, "artifacts"), "-maxdepth", "1", "-name", "enclavis-connect-*.tgz", "-print", "-quit"], { encoding: "utf8" }).trim();
if (!tarball) throw new Error("host lifecycle smoke requires npm pack output");
const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-host-") );
const home = join(staging, "home");
const data = join(staging, "data");
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: join(data, "connectd.sock") };
let packageRoot;
let cli;
let sidecar;
const run = (args) => execFileSync(process.execPath, [cli, ...args], { cwd: staging, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
try {
  execFileSync("tar", ["-xzf", tarball, "-C", staging]);
  packageRoot = join(staging, "package");
  cli = join(packageRoot, "dist/public/cli.js");
  sidecar = join(packageRoot, "dist/runtime/connectd-macos-arm64");
  chmodSync(sidecar, 0o755);
  env.ENCLAVIS_CONNECT_SIDECAR = sidecar;
  run(["install"]);
  const launchAgent = join(home, "Library/LaunchAgents/com.enclavis.connect.connectd.plist");
  if (!existsSync(launchAgent)) throw new Error("install did not create the per-user LaunchAgent");
  const plist = readFileSync(launchAgent, "utf8");
  if (!plist.includes(sidecar) || !plist.includes(data) || !plist.includes(join(data, "connectd.sock"))) throw new Error("LaunchAgent does not bind the packaged sidecar and exact data/socket paths");
  run(["start"]);
  let status;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !status) {
    try { status = JSON.parse(run(["status"])); } catch { await new Promise((resolve) => setTimeout(resolve, 40)); }
  }
  if (!status || status.database.owner !== "connectd") {
    let launchState = "";
    try { launchState = execFileSync("launchctl", ["print", `gui/${process.getuid?.() ?? ""}/com.enclavis.connect.connectd`], { encoding: "utf8" }); } catch (error) { launchState = error instanceof Error ? error.message : "launchctl print failed"; }
    const logPath = join(data, "connectd.error.log");
    const output = existsSync(logPath) ? readFileSync(logPath, "utf8") : "missing stderr log";
    throw new Error(`packaged CLI did not reach the LaunchAgent daemon\n${launchState}\n${output}`);
  }
  run(["stop"]);
  run(["uninstall", "--preserve"]);
  if (!existsSync(data) || existsSync(launchAgent)) throw new Error("uninstall --preserve did not preserve state and remove the LaunchAgent");
  run(["install"]);
  run(["stop"]);
  run(["uninstall", "--remove"]);
  if (existsSync(data) || existsSync(launchAgent)) throw new Error("uninstall --remove did not remove state and the LaunchAgent");
  console.log(JSON.stringify({ status: "host-lifecycle-smoke-pass", preserve: true, remove: true }));
} finally {
  try { if (cli && existsSync(cli)) run(["uninstall", "--remove"]); } catch {}
  rmSync(staging, { recursive: true, force: true });
}
