import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CdpConnection, launchChromeObserver } from "../../scripts/observe-public-ui.mjs";
import { assertOwnedDirectory, removeOwnedDirectory, requestJson, runBounded, runOwnedCommand, signalLeasedProcess, spawnOwnedChild, terminateOwnedChild } from "../../scripts/bounded-io.mjs";
import { findTauriLease, matchesTauriLease, parseProcessTable } from "../../scripts/tauri-lease.mjs";

class FakeWebSocket extends EventTarget {
  static instances: FakeWebSocket[] = [];
  readonly sent: string[] = [];
  readyState = 1;
  closed = false;

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
    setTimeout(() => this.dispatchEvent(new Event("open")), 0);
  }

  send(value: string) { this.sent.push(value); }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    queueMicrotask(() => this.dispatchEvent(new Event("close")));
  }

  fail() { this.dispatchEvent(new Event("error")); }

  receive(message: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
}

const connectFakeCdp = async (requestTimeoutMs = 100) => {
  FakeWebSocket.instances.length = 0;
  return new CdpConnection("ws://fake.test/devtools/page/test", { WebSocketClass: FakeWebSocket, requestTimeoutMs, connectTimeoutMs: 100 });
};

const chromeCandidates = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];
const chromeAvailable = chromeCandidates.some((candidate) => existsSync(candidate));

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  servers = [];
});

describe("bounded observer and owned-process I/O", () => {
  it("returns a truthful blocked result for a hanging command stage", async () => {
    const error = await runOwnedCommand(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { label: "command stage hang", timeoutMs: 50, gracefulMs: 10, hardMs: 50, stdio: "ignore" }).catch((value) => value);
    expect(error).toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "command stage hang" });
    expect(error.cleanupError).toBeUndefined();
  });

  it("parses and validates a lease for a real running process", async () => {
    const child = spawnOwnedChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", label: "Tauri lease test child" });
    await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
    let lease;
    try {
      const binary = realpathSync(process.execPath);
      const text = await runOwnedCommand("ps", ["-axo", "pid=,lstart=,comm="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], label: "Tauri lease test process table" });
      lease = findTauriLease(text, process.execPath, binary, child.pid);
      expect(lease).toMatchObject({ pid: child.pid, executable: binary });
      expect(lease?.startGeneration).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/);
      expect(matchesTauriLease(lease, lease)).toBe(true);
      expect(parseProcessTable(text).find((entry) => entry.pid === child.pid)?.executable).toBe(binary);
    } finally {
      await terminateOwnedChild(child, { label: "Tauri lease test child", gracefulMs: 100, hardMs: 100 });
    }
    expect(matchesTauriLease(lease, undefined)).toBe(false);
  });

  it("refuses an incomplete or revalidated foreign process lease", async () => {
    await expect(signalLeasedProcess({ pid: process.pid, reason: "foreign" }, "SIGTERM", () => true)).rejects.toThrow("complete ownership lease");
    const lease = { pid: process.pid, executable: process.execPath, startGeneration: "old", serviceIdentity: "foreign-service" };
    expect(matchesTauriLease(lease, { ...lease, startGeneration: "new" })).toBe(false);
    await expect(signalLeasedProcess(lease, "SIGTERM", async (candidate) => matchesTauriLease(candidate, { ...candidate, startGeneration: "new" }))).rejects.toThrow("lease no longer matches");
  });

  it("rejects a CDP request at its deadline and names the offending method", async () => {
    const cdp = await (await connectFakeCdp(25)).connect();
    await expect(cdp.send("Runtime.neverResponds")).rejects.toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "CDP method Runtime.neverResponds" });
    expect(FakeWebSocket.instances[0].closed).toBe(true);
  });

  it.each(["close", "error"] as const)("rejects every pending CDP call when the WebSocket %s", async (event) => {
    const cdp = await (await connectFakeCdp(1_000)).connect();
    const first = cdp.send("Page.first");
    const second = cdp.send("Runtime.second");
    if (event === "close") FakeWebSocket.instances[0].close(); else FakeWebSocket.instances[0].fail();
    await expect(first).rejects.toThrow("WebSocket");
    await expect(second).rejects.toThrow("WebSocket");
  });

  it("aborts a stalled HTTP JSON request and names its path", async () => {
    const server = createServer(() => undefined);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test HTTP server did not bind to a TCP port");
    await expect(requestJson({ port: address.port, path: "/json/hangs", timeoutMs: 25 })).rejects.toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "CDP HTTP GET /json/hangs" });
  });


  it("shuts down an owned Chrome observer child with SIGTERM then SIGKILL", async () => {
    const child = spawnOwnedChild(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore", label: "Chrome observer test child" });
    await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const result = await terminateOwnedChild(child, { label: "Chrome observer test child", gracefulMs: 25, hardMs: 100 });
    expect(result.escalated).toBe(true);
    expect(child.exitCode === null && child.signalCode === null).toBe(false);
  });

  it("enforces the npx smoke hard deadline and cleans its owned acceptance root", async () => {
    const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
    const marker = join(acceptance, "started.txt");
    const childCode = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    try {
      await expect(runOwnedCommand(process.execPath, ["-e", childCode, marker], { label: "npx smoke child", timeoutMs: 300, gracefulMs: 20, hardMs: 100, stdio: "ignore" })).rejects.toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "npx smoke child" });
      expect(existsSync(marker)).toBe(true);
      expect(Number(readFileSync(marker, "utf8"))).toBeGreaterThan(0);
    } finally {
      removeOwnedDirectory(acceptance, "enclavis-connect-npx-browser-");
    }
    expect(existsSync(acceptance)).toBe(false);
  });

  it("refuses to remove a temporary path this harness does not own", () => {
    const owned = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
    try {
      expect(() => removeOwnedDirectory(join(owned, "..", ".."), "enclavis-connect-npx-browser-")).toThrow("unvalidated owned temporary path");
      expect(() => removeOwnedDirectory(tmpdir(), "enclavis-connect-npx-browser-")).toThrow("unvalidated owned temporary path");
      expect(() => removeOwnedDirectory(join(tmpdir(), "enclavis-connect-npx-browser-"), "enclavis-connect-npx-browser-")).toThrow("unvalidated owned temporary path");
      expect(() => removeOwnedDirectory(join(owned, "home"), "enclavis-connect-npx-browser-")).toThrow("unvalidated owned temporary path");
      expect(() => removeOwnedDirectory("/Users", "enclavis-connect-npx-browser-")).toThrow("unvalidated owned temporary path");
      expect(assertOwnedDirectory(owned, "enclavis-connect-npx-browser-")).toBe(resolve(owned));
      expect(existsSync(owned)).toBe(true);
    } finally {
      removeOwnedDirectory(owned, "enclavis-connect-npx-browser-");
    }
  });

  it("bounds its own timeout cleanup instead of hanging on it", async () => {
    const started = Date.now();
    const error = await runBounded("stuck cleanup", 10, () => new Promise(() => undefined), { onTimeout: () => new Promise(() => undefined), cleanupMs: 60 }).catch((value) => value);
    expect(error.code).toBe("ERR_BOUNDED_TIMEOUT");
    expect(error.cleanupError.message).toBe("stuck cleanup timeout cleanup exceeded 60ms");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("terminates the owned process group exactly once when the deadline and the child outcome race", async () => {
    const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
    const marker = join(acceptance, "pid.txt");
    const childCode = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    try {
      const error = await runOwnedCommand(process.execPath, ["-e", childCode, marker], { label: "racing child", timeoutMs: 300, gracefulMs: 20, hardMs: 1_000, stdio: "ignore" }).catch((value) => value);
      expect(error.code).toBe("ERR_BOUNDED_TIMEOUT");
      expect(error.cleanupError).toBeUndefined();
      const pid = Number(readFileSync(marker, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(-pid, 0)).toThrow();
    } finally {
      removeOwnedDirectory(acceptance, "enclavis-connect-npx-browser-");
    }
  });

  it.skipIf(!chromeAvailable)("navigates quickly with an overridden HOME", async () => {
    const home = assertOwnedDirectory(mkdtempSync(join(tmpdir(), "enclavis-connect-observer-home-")), "enclavis-connect-observer-home-");
    const server = createServer((_request, response) => { response.end("<!doctype html><title>observer</title>"); });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test HTTP server did not bind to a TCP port");
    const url = `http://127.0.0.1:${address.port}/`;
    const previousHome = process.env.HOME;
    let observer: Awaited<ReturnType<typeof launchChromeObserver>> | undefined;
    try {
      process.env.HOME = home;
      observer = await launchChromeObserver();
      await observer.cdp.send("Page.navigate", { url: `${url}?warmup=1` }, 5_000);
      const latencies: number[] = [];
      for (let iteration = 0; iteration < 5; iteration++) {
        const started = performance.now();
        await observer.cdp.send("Page.navigate", { url: `${url}?navigation=${iteration}` }, 5_000);
        latencies.push(performance.now() - started);
      }
      latencies.sort((left, right) => left - right);
      const median = latencies[Math.floor(latencies.length / 2)];
      // The one-second median budget applies after warm-up, so it measures navigation rather than Chrome startup; three slow navigations still fail it.
      expect(median).toBeLessThan(1_000);
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      if (observer) await observer.close().catch(() => undefined);
      removeOwnedDirectory(home, "enclavis-connect-observer-home-");
    }
  }, 20_000);
});
