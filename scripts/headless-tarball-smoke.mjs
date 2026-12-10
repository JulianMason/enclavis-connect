// Unpacks one headless Connect tarball, starts its daemon on loopback with a fresh data folder,
// asks the tarball's own enclavis-connect command for status, then stops the daemon.
// Usage: node scripts/headless-tarball-smoke.mjs artifacts/headless/enclavis-connect-<version>-<target>.tar.gz
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const tarball = process.argv[2];
if (tarball === undefined || !tarball.endsWith(".tar.gz")) throw new Error("usage: node scripts/headless-tarball-smoke.mjs <tarball>");
// A short folder name keeps the control socket path under the macOS limit of 104 bytes.
const staging = mkdtempSync(join(tmpdir(), "ech-"));
try {
  execFileSync("tar", ["-xzf", resolve(tarball), "-C", staging]);
  const top = join(staging, basename(tarball, ".tar.gz"));
  const data = join(staging, "data");
  const env = { ...process.env, HOME: staging, ENCLAVIS_CONNECT_HEADLESS: "on", ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: join(data, "c.sock") };
  const daemon = spawn(join(top, "connectd"), [], { cwd: staging, env, stdio: ["ignore", "inherit", "inherit"], detached: true });
  // The daemon's own probes (agent version checks) can outlive it, so the smoke ends its whole process group.
  const groupAlive = () => { try { process.kill(-daemon.pid, 0); return true; } catch { return false; } };
  try {
    let status;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && status === undefined && daemon.exitCode === null && daemon.signalCode === null) {
      try { status = JSON.parse(execFileSync(join(top, "bin/enclavis-connect"), ["status"], { cwd: staging, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); }
      catch { await new Promise((done) => setTimeout(done, 250)); }
    }
    if (status?.database?.owner !== "connectd") throw new Error(`the headless daemon did not answer status (exit code ${daemon.exitCode}, signal ${daemon.signalCode})`);
    console.log(JSON.stringify({ status: "headless-smoke-pass", tarball: basename(tarball), daemon_owner: status.database.owner, mode: status.product?.daemon?.mode }));
  } finally {
    daemon.kill("SIGTERM");
    const exitDeadline = Date.now() + 10_000;
    while (daemon.exitCode === null && daemon.signalCode === null && Date.now() < exitDeadline) await new Promise((done) => setTimeout(done, 50));
    if (daemon.exitCode === null && daemon.signalCode === null) { daemon.kill("SIGKILL"); throw new Error("the headless daemon did not stop on SIGTERM"); }
    if (groupAlive()) process.kill(-daemon.pid, "SIGTERM");
    const groupDeadline = Date.now() + 5_000;
    while (groupAlive() && Date.now() < groupDeadline) await new Promise((done) => setTimeout(done, 50));
    if (groupAlive()) process.kill(-daemon.pid, "SIGKILL");
  }
} finally {
  rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
