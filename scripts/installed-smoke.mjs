import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
// The exact name: a glob would also match the SDK tarball beside it.
const tarball = join(root, "artifacts", `enclavis-connect-${JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8")).version}.tgz`);
if (!existsSync(tarball)) throw new Error("installed smoke requires the packed npm release candidate");
const sea = join(root, "artifacts/connectd-macos-arm64");
if (!existsSync(sea)) throw new Error("installed smoke requires the packaged daemon release candidate");
const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-installed-"));
try {
  execFileSync("npm", ["install", "--ignore-scripts", "--prefix", staging, tarball], { cwd: root, stdio: "pipe" });
  const packageRoot = join(staging, "node_modules/enclavis-connect");
  const packagedSidecar = join(packageRoot, "dist/runtime/connectd-macos-arm64");
  if (!existsSync(packagedSidecar)) throw new Error("npm tarball does not contain the packaged sidecar");
  chmodSync(packagedSidecar, 0o755);
  const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  if (hash(packagedSidecar) !== hash(sea)) throw new Error("npm and daemon release candidates contain different sidecar bytes");
  const data = join(staging, "data");
  const socket = join(data, "connectd.sock");
  const env = { ...process.env, HOME: staging, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
  const daemon = spawn(packagedSidecar, [], { cwd: staging, env, stdio: ["ignore", "pipe", "pipe"] });
  let daemonOutput = "";
  daemon.stdout.on("data", (chunk) => { daemonOutput += chunk; });
  daemon.stderr.on("data", (chunk) => { daemonOutput += chunk; });
  try {
    let status;
    let lastError = "no status attempt finished";
    const started = Date.now();
    const deadline = started + 2_000;
    while (Date.now() < deadline && !status && daemon.exitCode === null && daemon.signalCode === null) {
      try { status = JSON.parse(execFileSync(join(staging, "node_modules/.bin/enclavis-connect"), ["status"], { cwd: staging, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })); }
      catch (error) { lastError = `${error instanceof Error ? error.message : String(error)}; ${String(error?.stderr ?? "")}`; await new Promise((resolve) => setTimeout(resolve, 30)); }
    }
    if (!status || status.database.owner !== "connectd" || status.product.daemon.mode !== "empty") throw new Error(`packed CLI did not reach the packaged daemon control contract after ${Date.now() - started} ms: daemon exit=${daemon.exitCode ?? daemon.signalCode ?? "running"}; last=${lastError.slice(-2_048)}; status=${JSON.stringify(status ?? null).slice(0, 1_024)}; daemon output=${daemonOutput.slice(-4_096)}`);
    console.log(JSON.stringify({ status: "installed-artifact-smoke-pass", package_name: "enclavis-connect", sidecar_sha256: hash(packagedSidecar), daemon_owner: status.database.owner }));
  } finally {
    daemon.kill("SIGTERM");
    const exitDeadline = Date.now() + 2_000;
    while (daemon.exitCode === null && Date.now() < exitDeadline) await new Promise((resolve) => setTimeout(resolve, 25));
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
  }
} finally {
  // Agent discovery may finish a short-lived cache write after the daemon has
  // exited. Keep teardown bounded, but do not turn that harmless race into a
  // false release-candidate failure.
  rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
