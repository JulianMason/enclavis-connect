import { fileURLToPath } from "node:url";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConnectClient } from "enclavis-connect/client";

const root = fileURLToPath(new URL("../..", import.meta.url));
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const waitFor = async (check: () => Promise<boolean>, timeout = 20_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(50);
  }
  throw new Error("timed out waiting for daemon process");
};

const stop = async (child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") => {
  if (child.exitCode === null) child.kill(signal);
  if (child.exitCode === null) await new Promise<void>((resolve) => child.once("exit", () => resolve()));
};

// The daemon is built once, into a folder of this file's own. Building it is
// setup, not the behaviour under test, and the shared apps/daemon/dist is
// deleted and rewritten by every build, so a test must not start from it.
// A full build outlasts the default 10 second hook limit on a busy machine.
let daemonBuildRoot: string;
let daemon: string;

describe("production daemon process ownership", () => {
  beforeAll(() => {
    daemonBuildRoot = mkdtempSync(join(tmpdir(), "enclavis-connect-process-daemon-build-"));
    execFileSync(process.execPath, [join(root, "scripts/build-daemon.mjs")], { cwd: root, env: { ...process.env, ENCLAVIS_CONNECT_DAEMON_OUTDIR: daemonBuildRoot }, stdio: "pipe" });
    daemon = join(daemonBuildRoot, "main.js");
  }, 120_000);
  afterAll(() => { rmSync(daemonBuildRoot, { recursive: true, force: true }); });

  it.skipIf(process.platform === "win32")("accepts every current macOS 14+ major without an upper cap and uses a monotonic millisecond clock (the macOS install script's zsh gate, so not on Windows)", () => {
    const gate = 'os=$1; major=${os%%.*}; [[ "$major" == <-> && "$major" -ge 14 ]]';
    for (const [version, expected] of [["13.6", false], ["14.0", true], ["19.0", true], ["26.3", true]] as const) {
      if (expected) expect(() => execFileSync("zsh", ["-fc", gate, "_", version], { stdio: "ignore" })).not.toThrow();
      else expect(() => execFileSync("zsh", ["-fc", gate, "_", version], { stdio: "ignore" })).toThrow();
    }
    const clock = 'zmodload zsh/datetime; start=$(printf "%.0f" "$(( EPOCHREALTIME * 1000 ))"); sleep 0.01; end=$(printf "%.0f" "$(( EPOCHREALTIME * 1000 ))"); [[ "$end" -gt "$start" ]]';
    expect(() => execFileSync("zsh", ["-fc", clock], { stdio: "ignore" })).not.toThrow();
  });

  // Three real daemon starts, two of them waited for with waitFor's own
  // deadline, cannot fit the five seconds an in-process test is given.
  it.skipIf(process.platform === "win32")("allows one owner, rejects a concurrent start, and recovers once after kill (POSIX mode bits and SIGTERM, so not on Windows, where scripts/headless-smoke.mjs proves one owner)", async () => {
    const data = join(tmpdir(), `enclavis-connect-process-${process.pid}`);
    rmSync(data, { recursive: true, force: true });
    mkdirSync(data, { recursive: true });
    const socket = join(data, "connectd.sock");
    // A daemon started by a test gets a Codex directory of the test's own, so
    // it can never read or write the file the person running it works with,
    // and searches only the system folders, so it launches none of its agents.
    const env = { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, CODEX_HOME: join(data, "codex-home"), ENCLAVIS_CONNECT_TEST_AGENT_PATH: "/usr/bin:/bin", PATH: "/usr/bin:/bin" };
    const start = () => spawn(process.execPath, [daemon], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const first = start();
    await waitFor(async () => { try { return (await createConnectClient(socket).status()).database.owner === "connectd"; } catch { return false; } });
    // A refused start reports once and exits 0, so launchd's crash-only KeepAlive does not respawn it.
    const second = start();
    let secondError = "";
    second.stderr?.on("data", (chunk) => { secondError += chunk.toString(); });
    const secondExit = await new Promise<number>((resolve) => second.once("close", (code) => resolve(code ?? 1)));
    expect(secondExit).toBe(0);
    expect(secondError).toContain("connectd did not start");
    expect((await createConnectClient(socket).status()).database.owner).toBe("connectd");
    const lockPath = join(data, "connectd-owner.sqlite");
    expect(existsSync(lockPath)).toBe(true);
    expect(statSync(data).mode & 0o777).toBe(0o700);
    expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    await stop(first, "SIGKILL");
    expect(existsSync(lockPath)).toBe(true);
    await wait(150);
    const recovered = start();
    let recoveredOutput = "";
    recovered.stdout?.on("data", (chunk) => { recoveredOutput += chunk.toString(); });
    await waitFor(async () => { try { return (await createConnectClient(socket).status()).product.daemon.mode === "empty"; } catch { return false; } });
    expect(recovered.pid).toBeGreaterThan(0);
    if (recovered.exitCode === null) { recovered.kill("SIGTERM"); recovered.kill("SIGINT"); }
    await stop(recovered);
    expect((recoveredOutput.match(/connectd stopped/g) ?? []).length).toBe(1);
    expect(existsSync(lockPath)).toBe(true);
    expect(existsSync(socket)).toBe(false);
    rmSync(data, { recursive: true, force: true });
  }, 60_000);

  it("fails closed for corrupt and symlinked owner databases", async () => {
    for (const kind of ["corrupt", "symlink"]) {
      const data = join(tmpdir(), `enclavis-connect-owner-${kind}-${process.pid}`);
      rmSync(data, { recursive: true, force: true }); mkdirSync(data, { recursive: true });
      const lock = join(data, "connectd-owner.sqlite");
      if (kind === "corrupt") writeFileSync(lock, "not a sqlite database\n");
      else { writeFileSync(join(data, "other.sqlite"), "not a sqlite database\n"); symlinkSync(join(data, "other.sqlite"), lock); }
      const child = spawn(process.execPath, [daemon], { cwd: root, env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: join(data, "connectd.sock") }, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
      const code = await new Promise<number>((resolve) => child.once("close", (value) => resolve(value ?? 1)));
      expect(code).toBe(0);
      expect(stderr).toContain("connectd did not start");
      expect(existsSync(join(data, "connectd.sock"))).toBe(false);
      rmSync(data, { recursive: true, force: true });
    }
  });
});
