import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createConnectClient } from "@enclavis/connect/client";

const root = new URL("../..", import.meta.url).pathname;
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const waitFor = async (check: () => Promise<boolean>, timeout = 4_000) => {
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

describe("production daemon process ownership", () => {
  it("allows one owner, rejects a concurrent start, and recovers once after kill", async () => {
    execFileSync(process.execPath, [join(root, "scripts/build-daemon.mjs")], { cwd: root, stdio: "pipe" });
    const data = join(tmpdir(), `enclavis-connect-process-${process.pid}`);
    rmSync(data, { recursive: true, force: true });
    mkdirSync(data, { recursive: true });
    const socket = join(data, "connectd.sock");
    const env = { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
    const start = () => spawn(process.execPath, [join(root, "apps/daemon/dist/main.js")], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const first = start();
    await waitFor(async () => { try { return (await createConnectClient(socket).status()).database.owner === "connectd"; } catch { return false; } });
    const second = start();
    const secondExit = await new Promise<number>((resolve) => second.once("exit", (code) => resolve(code ?? 1)));
    expect(secondExit).not.toBe(0);
    const lockPath = join(data, "connectd.owner.lock");
    expect(existsSync(lockPath)).toBe(true);
    await stop(first, "SIGKILL");
    expect(existsSync(lockPath)).toBe(true);
    await wait(150);
    const recovered = start();
    let recoveredOutput = "";
    recovered.stdout?.on("data", (chunk) => { recoveredOutput += chunk.toString(); });
    await waitFor(async () => { try { return (await createConnectClient(socket).status()).product.daemon.mode === "offline-empty"; } catch { return false; } });
    expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(recovered.pid);
    if (recovered.exitCode === null) { recovered.kill("SIGTERM"); recovered.kill("SIGINT"); }
    await stop(recovered);
    expect((recoveredOutput.match(/connectd stopped/g) ?? []).length).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(socket)).toBe(false);
    rmSync(data, { recursive: true, force: true });
  });
});
