import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { CdpConnection, launchChromeObserver } from "../../scripts/observe-public-ui.mjs";
import { absoluteDeadline, assertOwnedDirectory, createLifecycleScope, removeOwnedDirectory, requestJson, runBounded, runOwnedCommand, settlementHealthy, signalLeasedProcess, spawnOwnedChild, terminateOwnedChild } from "../../scripts/bounded-io.mjs";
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

  receive(message: string) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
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
const addressSchema = z.object({ port: z.number() });

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  servers = [];
});

describe("bounded observer and owned-process I/O", () => {
  it("keeps real OS signal handlers through acquisition, work, and cleanup", async () => {
    const signalChild = (signal: "SIGTERM" | "SIGINT", delays: number[], label: string) => {
      const code = "const signal=process.argv[1]; const delays=process.argv.slice(2).map(Number); for (const delay of delays) setTimeout(() => process.kill(process.ppid, signal), delay); setTimeout(() => process.exit(0), Math.max(...delays) + 50);";
      const child = spawnOwnedChild(process.execPath, ["-e", code, signal, ...delays.map(String)], { stdio: "ignore", label });
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      return { child, closed };
    };

    const acquisitionScope = createLifecycleScope({ label: "real signal acquisition", deadlineMs: absoluteDeadline(undefined, 2_000, "real signal acquisition"), cleanupMs: 500 });
    const acquisitionSignals = signalChild("SIGTERM", [10, 35], "real acquisition signal child");
    const acquisition = acquisitionScope.acquire(() => new Promise<string>((resolve) => setTimeout(() => resolve("acquired"), 100)), "acquired resource", () => undefined);
    await expect(acquisition).rejects.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
    await expect(acquisitionScope.terminal()).resolves.toMatchObject({ quiescent: true, reason: expect.objectContaining({ message: expect.stringContaining("SIGTERM") }) });
    await acquisitionSignals.closed;

    const workScope = createLifecycleScope({ label: "real signal work", deadlineMs: absoluteDeadline(undefined, 2_000, "real signal work"), cleanupMs: 500 });
    const workCode = "setTimeout(() => process.kill(process.ppid, 'SIGINT'), 20); setInterval(() => {}, 1_000);";
    const work = runOwnedCommand(process.execPath, ["-e", workCode], { label: "real signal work child", timeoutMs: 1_000, gracefulMs: 50, hardMs: 200, stdio: "ignore", scope: workScope });
    await expect(work).rejects.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
    await expect(workScope.terminal()).resolves.toMatchObject({ quiescent: true, reason: expect.objectContaining({ message: expect.stringContaining("SIGINT") }) });

    const baseline = process.listenerCount("SIGTERM");
    const cleanupScope = createLifecycleScope({ label: "real signal cleanup", deadlineMs: absoluteDeadline(undefined, 2_000, "real signal cleanup"), cleanupMs: 500 });
    let cleanupObserved = false;
    cleanupScope.register("signal cleanup", async () => {
      const cleanupSignals = signalChild("SIGTERM", [10, 35], "real cleanup signal child");
      await cleanupSignals.closed;
      cleanupObserved = true;
      expect(process.listenerCount("SIGTERM")).toBeGreaterThanOrEqual(baseline + 1);
    });
    const cleanupTerminal = cleanupScope.dispose();
    await expect(cleanupTerminal).resolves.toMatchObject({ quiescent: true, reason: expect.objectContaining({ message: expect.stringContaining("SIGTERM") }) });
    expect(cleanupObserved).toBe(true);
    expect(process.listenerCount("SIGTERM")).toBe(baseline);
  });

  it("owns one ordered, idempotent terminal disposal and attempts every release", async () => {
    const events: string[] = [];
    const scope = createLifecycleScope({ label: "synthetic lifecycle", deadlineMs: absoluteDeadline(undefined, 2_000, "synthetic lifecycle"), cleanupMs: 500, handleSignals: false });
    scope.register("parent", () => { events.push("parent"); });
    scope.register("failing child", async () => { events.push("failing child"); throw new Error("child close failed"); });
    scope.register("child", () => { events.push("child"); });
    const first = scope.dispose(new Error("ordinary failure"));
    const second = scope.dispose(new Error("ignored race"));
    expect(second).toBe(first);
    await expect(first).resolves.toMatchObject({ quiescent: true, failures: [expect.any(Error)] });
    expect(events).toEqual(["child", "failing child", "parent"]);
    expect((await scope.terminal()).failures).toHaveLength(1);
  });

  it("closes an acquisition that resolves after cancellation", async () => {
    const events: string[] = [];
    const scope = createLifecycleScope({ label: "acquisition race", deadlineMs: absoluteDeadline(undefined, 2_000, "acquisition race"), cleanupMs: 500, handleSignals: false });
    const acquisition = scope.acquire(() => new Promise<string>((resolve) => setTimeout(() => resolve("resource"), 40)), "late resource", (value) => { events.push(value); });
    await new Promise((resolve) => setTimeout(resolve, 5));
    let terminalSettled = false;
    const terminal = scope.cancel(new Error("cancel during acquisition")).then((value) => { terminalSettled = true; return value; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(terminalSettled).toBe(false);
    await expect(acquisition).rejects.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
    await expect(terminal).resolves.toMatchObject({ quiescent: true, failures: [] });
    expect(events).toEqual(["resource"]);
  });

  it("clears a cancelled runBounded work timer before cleanup settles", async () => {
    const controller = new AbortController();
    let cleanupCalls = 0;
    const operation = runBounded("early cancellation", 3_000, () => new Promise(() => undefined), { signal: controller.signal, cleanupMs: 50, onTimeout: () => { cleanupCalls += 1; } }).catch((value) => value);
    controller.abort(new Error("cancel early"));
    await expect(operation).resolves.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(cleanupCalls).toBe(0);
  });

  it.each(["equal", "exceeds"] as const)("rejects a supplied command budget that %s the parent envelope before spawn", async (relation) => {
    const scope = createLifecycleScope({ label: `command budget ${relation}`, deadlineMs: absoluteDeadline(undefined, 2_000, `command budget ${relation}`), cleanupMs: 500, handleSignals: false });
    const marker = join(mkdtempSync(join(tmpdir(), "enclavis-connect-command-budget-")), "spawned.txt");
    const adjustment = relation === "equal" ? 0 : 1;
    const budget = Object.fromEntries(Object.entries(scope.budget).map(([key, value]) => key.endsWith("Ms") && key !== "cleanupMs" && key !== "hardMs" && key !== "terminalMs" ? [key, Number(value) + adjustment] : [key, value]));
    try {
      await expect(runOwnedCommand(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1],'spawned')", marker], { label: `supplied ${relation} command budget`, scope, settlementBudget: budget as never, stdio: "ignore" })).rejects.toThrow("before spawn");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await scope.terminal();
      removeOwnedDirectory(resolve(marker, ".."), "enclavis-connect-command-budget-");
    }
  });

  it("waits through a nested 1.5-second leaf settlement inside a 2-second allowance", async () => {
    const scope = createLifecycleScope({ label: "nested leaf settlement", deadlineMs: absoluteDeadline(undefined, 2_000, "nested leaf settlement"), cleanupMs: 1_900, handleSignals: false });
    const started = Date.now();
    scope.register("slow leaf", () => new Promise((resolve) => setTimeout(resolve, 1_500)));
    const settled = await scope.cancel(new Error("cancel nested leaf"));
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_450);
    expect(settled).toMatchObject({ quiescent: true, failures: [] });
  });

  it.each(["SIGTERM", "SIGINT"] as const)("settles a real %s through a disposable wrapper and separate leaf group", async (signal) => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-disposable-wrapper-"));
    const marker = join(root, `${signal}.txt`);
    const leafCode = "setInterval(() => {}, 1_000)";
    const wrapperCode = "const fs=require('node:fs'); const leaf=Number(process.argv[1]); const marker=process.argv[2]; let started=false; const append=(value)=>fs.appendFileSync(marker, value+'\\n'); const dispose=()=>{ if(started)return; started=true; append('DISPOSER_STARTED'); setTimeout(function waitForLeaf(){ try { process.kill(-leaf, 0); setTimeout(waitForLeaf, 10); } catch { append('DISPOSER_FINISHED'); process.exit(0); } }, 1_500); try { process.kill(-leaf, 'SIGTERM'); } catch {} }; process.on('SIGTERM', dispose); process.on('SIGINT', dispose); setInterval(() => {}, 1_000);";
    const scope = createLifecycleScope({ label: `real ${signal} disposable wrapper`, deadlineMs: absoluteDeadline(undefined, 4_000, `real ${signal} disposable wrapper`), cleanupMs: 2_000 });
    let leaf;
    let wrapper;
    let signaler;
    try {
      leaf = spawnOwnedChild(process.execPath, ["-e", leafCode], { stdio: "ignore", label: `${signal} disposable leaf` });
      await new Promise<void>((resolve) => leaf.once("spawn", () => resolve()));
      wrapper = spawnOwnedChild(process.execPath, ["-e", wrapperCode, String(leaf.pid), marker], { stdio: "ignore", label: `${signal} disposable wrapper` });
      await new Promise<void>((resolve) => wrapper.once("spawn", () => resolve()));
      scope.register(`${signal} disposable leaf group`, () => terminateOwnedChild(leaf!, { label: `${signal} disposable leaf`, gracefulMs: 500, hardMs: 500 }));
      scope.register(`${signal} disposable wrapper`, () => terminateOwnedChild(wrapper!, { label: `${signal} disposable wrapper`, gracefulMs: 2_000, hardMs: 500 }));
      signaler = spawnOwnedChild(process.execPath, ["-e", `setTimeout(() => process.kill(process.ppid, ${JSON.stringify(signal)}), 25)`], { stdio: "ignore", label: `${signal} disposable signal` });
      const settled = new Promise<Awaited<ReturnType<typeof scope.terminal>>>((resolve) => {
        const wait = () => scope.disposed ? void scope.terminal().then(resolve) : void setTimeout(wait, 10);
        wait();
      });
      const outcome = await settled;
      const events = readFileSync(marker, "utf8").trim().split("\n");
      expect(events).toEqual(["DISPOSER_STARTED", "DISPOSER_FINISHED"]);
      expect(outcome.quiescent).toBe(true);
      expect(settlementHealthy(outcome)).toBe(false);
      expect(() => process.kill(-leaf.pid!, 0)).toThrow();
    } finally {
      await scope.terminal().catch(() => undefined);
      if (signaler && signaler.exitCode === null && signaler.signalCode === null) await terminateOwnedChild(signaler, { label: `${signal} disposable signal`, gracefulMs: 100, hardMs: 100 }).catch(() => undefined);
      if (wrapper && wrapper.exitCode === null && wrapper.signalCode === null) await terminateOwnedChild(wrapper, { label: `${signal} disposable wrapper`, gracefulMs: 100, hardMs: 100 }).catch(() => undefined);
      if (leaf && leaf.exitCode === null && leaf.signalCode === null) await terminateOwnedChild(leaf, { label: `${signal} disposable leaf`, gracefulMs: 100, hardMs: 100 }).catch(() => undefined);
      removeOwnedDirectory(root, "enclavis-connect-disposable-wrapper-");
    }
  });

  it("settles a disposable wrapper when the real scope deadline cancels it", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-disposable-wrapper-deadline-"));
    const marker = join(root, "deadline.txt");
    const leaf = spawnOwnedChild(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore", label: "deadline disposable leaf" });
    const wrapper = spawnOwnedChild(process.execPath, ["-e", "const fs=require('node:fs'); const leaf=Number(process.argv[1]); const marker=process.argv[2]; fs.appendFileSync(marker,'READY\\n'); process.on('SIGTERM',()=>{fs.appendFileSync(marker,'DISPOSER_STARTED\\n'); setTimeout(function waitForLeaf(){try{process.kill(-leaf,0);setTimeout(waitForLeaf,10)}catch{fs.appendFileSync(marker,'DISPOSER_FINISHED\\n');process.exit(0)}},1500); try{process.kill(-leaf,'SIGTERM')}catch{}}); setInterval(()=>{},1000)", String(leaf.pid), marker], { stdio: "ignore", label: "deadline disposable wrapper" });
    const scope = createLifecycleScope({ label: "deadline disposable wrapper", deadlineMs: absoluteDeadline(undefined, 100, "deadline disposable wrapper"), cleanupMs: 2_000 });
    try {
      await new Promise<void>((resolve) => wrapper.once("spawn", () => resolve()));
      scope.register("deadline disposable leaf group", () => terminateOwnedChild(leaf, { label: "deadline disposable leaf", gracefulMs: 500, hardMs: 500 }));
      scope.register("deadline disposable wrapper", () => terminateOwnedChild(wrapper, { label: "deadline disposable wrapper", gracefulMs: 2_000, hardMs: 500 }));
      const outcome = await new Promise<Awaited<ReturnType<typeof scope.terminal>>>((resolve) => {
        const wait = () => scope.disposed ? void scope.terminal().then(resolve) : void setTimeout(wait, 10);
        wait();
      });
      expect(readFileSync(marker, "utf8")).toContain("DISPOSER_STARTED\nDISPOSER_FINISHED\n");
      expect(outcome.quiescent).toBe(true);
      expect(settlementHealthy(outcome)).toBe(false);
      expect(() => process.kill(-leaf.pid!, 0)).toThrow();
    } finally {
      await scope.terminal().catch(() => undefined);
      if (wrapper.exitCode === null && wrapper.signalCode === null) await terminateOwnedChild(wrapper, { label: "deadline disposable wrapper", gracefulMs: 100, hardMs: 100 }).catch(() => undefined);
      if (leaf.exitCode === null && leaf.signalCode === null) await terminateOwnedChild(leaf, { label: "deadline disposable leaf", gracefulMs: 100, hardMs: 100 }).catch(() => undefined);
      removeOwnedDirectory(root, "enclavis-connect-disposable-wrapper-deadline-");
    }
  }, 10_000);

  it("marks cleanup that needs SIGKILL as failed and non-clean", async () => {
    const scope = createLifecycleScope({ label: "SIGKILL escalation", deadlineMs: absoluteDeadline(undefined, 2_000, "SIGKILL escalation"), cleanupMs: 100, handleSignals: false });
    const child = spawnOwnedChild(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdio: "ignore", label: "SIGKILL escalation child" });
    try {
      await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 100));
      scope.register("SIGKILL escalation child", () => terminateOwnedChild(child, { label: "SIGKILL escalation child", gracefulMs: 25, hardMs: 100 }));
      const outcome = await scope.cancel(new Error("force cleanup"));
      expect(outcome.failures).toHaveLength(1);
      expect(outcome.quiescent).toBe(true);
      expect(settlementHealthy(outcome)).toBe(false);
    } finally {
      await terminateOwnedChild(child, { label: "SIGKILL escalation child", gracefulMs: 100, hardMs: 100 }).catch(() => undefined);
    }
  });

  it("converges a repeated signal during cleanup on the original terminal promise", async () => {
    const scope = createLifecycleScope({ label: "reentrant signal lifecycle", deadlineMs: absoluteDeadline(undefined, 2_000, "reentrant signal lifecycle"), cleanupMs: 500 });
    const events: string[] = [];
    scope.register("slow cleanup", async () => {
      process.emit("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 15));
      events.push("released");
    });
    const terminal = scope.dispose();
    await expect(terminal).resolves.toMatchObject({ quiescent: true, reason: expect.objectContaining({ message: expect.stringContaining("SIGTERM") }) });
    expect(events).toEqual(["released"]);
  });

  it("cancels a pending acquisition from the process signal owner", async () => {
    const scope = createLifecycleScope({ label: "signal acquisition lifecycle", deadlineMs: absoluteDeadline(undefined, 2_000, "signal acquisition lifecycle"), cleanupMs: 500 });
    const acquisition = scope.acquire(() => new Promise<string>((resolve) => setTimeout(() => resolve("late"), 30)), "signal resource", () => undefined);
    process.emit("SIGINT");
    await expect(acquisition).rejects.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
    await expect(scope.terminal()).resolves.toMatchObject({ quiescent: true });
  });

  it("propagates scope cancellation into a child process and settles its group", async () => {
    const marker = mkdtempSync(join(tmpdir(), "enclavis-connect-lifecycle-"));
    const signalMarker = join(marker, "signal.txt");
    const scope = createLifecycleScope({ label: "signal lifecycle", deadlineMs: absoluteDeadline(undefined, 2_000, "signal lifecycle"), cleanupMs: 500, handleSignals: false });
    try {
      const command = runOwnedCommand(process.execPath, ["-e", "process.on('SIGTERM',()=>require('node:fs').writeFileSync(process.argv[1],'term')); setInterval(()=>{},1000)", signalMarker], { label: "scope command", timeoutMs: 1_000, gracefulMs: 50, hardMs: 200, stdio: "ignore", scope }).catch((value) => value);
      await new Promise((resolve) => setTimeout(resolve, 25));
      await scope.cancel(new Error("synthetic SIGTERM"));
      const error = await command;
      expect(error).toMatchObject({ code: "ERR_BOUNDED_CANCELLED", label: "scope command" });
      expect(readFileSync(signalMarker, "utf8")).toBe("term");
      await expect(scope.terminal()).resolves.toMatchObject({ quiescent: true });
    } finally {
      removeOwnedDirectory(marker, "enclavis-connect-lifecycle-");
    }
  });

  it("cancels separately grouped registered descendants", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-groups-"));
    const firstMarker = join(root, "first.txt");
    const secondMarker = join(root, "second.txt");
    const childCode = "const fs=require('node:fs'); process.on('SIGTERM',()=>{fs.writeFileSync(process.argv[1],'term'); process.exit(0)}); setInterval(()=>{},1000);";
    const scope = createLifecycleScope({ label: "separate descendant groups", deadlineMs: absoluteDeadline(undefined, 2_000, "separate descendant groups"), cleanupMs: 500, handleSignals: false });
    try {
      const first = runOwnedCommand(process.execPath, ["-e", childCode, firstMarker], { label: "first descendant group", timeoutMs: 1_000, gracefulMs: 100, hardMs: 200, stdio: "ignore", scope }).catch((value) => value);
      const second = runOwnedCommand(process.execPath, ["-e", childCode, secondMarker], { label: "second descendant group", timeoutMs: 1_000, gracefulMs: 100, hardMs: 200, stdio: "ignore", scope }).catch((value) => value);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await scope.cancel(new Error("cancel separate groups"));
      await expect(first).resolves.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
      await expect(second).resolves.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
      expect(readFileSync(firstMarker, "utf8")).toBe("term");
      expect(readFileSync(secondMarker, "utf8")).toBe("term");
    } finally {
      removeOwnedDirectory(root, "enclavis-connect-groups-");
    }
  });

  it.each(["SIGTERM", "SIGINT"] as const)("converges %s on the shared terminal promise", async (signal) => {
    const scope = createLifecycleScope({ label: `${signal} lifecycle`, deadlineMs: absoluteDeadline(undefined, 2_000, `${signal} lifecycle`), cleanupMs: 500 });
    process.emit(signal);
    const terminal = scope.terminal();
    await expect(terminal).resolves.toMatchObject({ quiescent: true, reason: expect.any(Error) });
    expect(scope.disposed).toBe(true);
  });

  it("returns a truthful blocked result for a hanging command stage", async () => {
    const error = await runOwnedCommand(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { label: "command stage hang", timeoutMs: 50, gracefulMs: 10, hardMs: 50, stdio: "ignore" }).catch((value) => value);
    expect(error).toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "command stage hang" });
    expect(error.cleanupError).toEqual(expect.any(Error));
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
    const address = addressSchema.safeParse(server.address()).data;
    if (address === undefined) throw new Error("test HTTP server did not bind to a TCP port");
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
      expect(error.cleanupError).toEqual(expect.any(Error));
      const pid = Number(readFileSync(marker, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(-pid, 0)).toThrow();
    } finally {
      removeOwnedDirectory(acceptance, "enclavis-connect-npx-browser-");
    }
  });

  it.each([false, true])("rejects a successful child that leaves a %s TERM-resistant same-group descendant", async (termResistant) => {
    const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
    const pidMarker = join(acceptance, "pid.txt");
    const signalMarker = join(acceptance, "signal.txt");
    const descendantCode = termResistant
      ? "const fs=require('node:fs'); process.on('SIGTERM',()=>fs.writeFileSync(process.argv[1],'term')); setInterval(()=>{},1000)"
      : "const fs=require('node:fs'); process.on('SIGTERM',()=>{fs.writeFileSync(process.argv[1],'term'); setTimeout(()=>{fs.appendFileSync(process.argv[1],':graceful'); process.exit(0)},40)}); setInterval(()=>{},1000)";
    const childCode = `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(descendantCode)}, process.argv[2]], { detached: false, stdio: 'ignore' }); descendant.unref(); fs.writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => process.exit(0), 100);`;
    try {
      const error = await runOwnedCommand(process.execPath, ["-e", childCode, pidMarker, signalMarker], { label: "successful descendant child", timeoutMs: 1_000, gracefulMs: 120, hardMs: 250, stdio: "ignore" }).catch((value) => value);
      expect(error.message).toContain("owned process group remained");
      if (termResistant) expect(error.cleanupError).toEqual(expect.any(Error));
      else expect(error.cleanupError).toBeUndefined();
      expect(readFileSync(signalMarker, "utf8")).toBe(termResistant ? "term" : "term:graceful");
      const pid = Number(readFileSync(pidMarker, "utf8"));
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
    const address = addressSchema.safeParse(server.address()).data;
    if (address === undefined) throw new Error("test HTTP server did not bind to a TCP port");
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
