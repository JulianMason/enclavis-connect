import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { absoluteDeadline, assertOwnedDirectory, createLifecycleScope, removeOwnedDirectory, runBounded, runOwnedCommand, settlementHealthy, spawnOwnedChild, terminateOwnedChild } from "../../scripts/bounded-io.mjs";

/** Waits for a child to write READY to its marker, for at most `boundMs`. */
const waitForMarker = (marker: string, boundMs: number): Promise<void> => new Promise<void>((resolve, reject) => {
  const until = Date.now() + boundMs;
  const wait = () => existsSync(marker) && readFileSync(marker, "utf8").includes("READY\n") ? resolve() : Date.now() > until ? reject(new Error(`the child did not write READY within ${boundMs} ms`)) : void setTimeout(wait, 10);
  wait();
});

describe("bounded observer and owned-process I/O", () => {
  it.skipIf(process.platform === "win32")("keeps real OS signal handlers through acquisition, work, and cleanup (a child signals this test process, and on Windows that ends it)", async () => {
    const signalChild = (signal: "SIGTERM" | "SIGINT", delays: number[], label: string) => {
      const code = "const signal=process.argv[1]; const delays=process.argv.slice(2).map(Number); for (const delay of delays) setTimeout(() => process.kill(process.ppid, signal), delay); setTimeout(() => process.exit(0), Math.max(...delays) + 50);";
      const child = spawnOwnedChild(process.execPath, ["-e", code, signal, ...delays.map(String)], { stdio: "ignore", label });
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      return { child, closed };
    };

    const acquisitionScope = createLifecycleScope({ label: "real signal acquisition", deadlineMs: absoluteDeadline(undefined, 2_000, "real signal acquisition"), cleanupMs: 500 });
    const acquisitionSignals = signalChild("SIGTERM", [10, 35], "real acquisition signal child");
    // The resource arrives only after the child has sent its signals and exited. A fixed delay loses
    // the race on a runner where starting the child alone takes longer than that delay.
    const acquisition = acquisitionScope.acquire(() => acquisitionSignals.closed.then(() => "acquired"), "acquired resource", () => undefined);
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

  it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGINT"] as const)("settles a real %s through a disposable wrapper and separate leaf group (a child signals this test process, and on Windows that ends it)", async (signal) => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-disposable-wrapper-"));
    const marker = join(root, `${signal}.txt`);
    const leafCode = "setInterval(() => {}, 1_000)";
    // The disposer waits for the leaf group to go and no longer. A slow disposer inside its allowance is the nested settlement test's to prove, with no child scheduling in the margin.
    const wrapperCode = "const fs=require('node:fs'); const leaf=Number(process.argv[1]); const marker=process.argv[2]; let started=false; const append=(value)=>fs.appendFileSync(marker, value+'\\n'); const dispose=()=>{ if(started)return; started=true; append('DISPOSER_STARTED'); try { process.kill(-leaf, 'SIGTERM'); } catch {} (function waitForLeaf(){ try { process.kill(-leaf, 0); setTimeout(waitForLeaf, 10); } catch { append('DISPOSER_FINISHED'); process.exit(0); } })(); }; process.on('SIGTERM', dispose); process.on('SIGINT', dispose); append('READY'); setInterval(() => {}, 1_000);";
    const scope = createLifecycleScope({ label: `real ${signal} disposable wrapper`, deadlineMs: absoluteDeadline(undefined, 4_000, `real ${signal} disposable wrapper`), cleanupMs: 2_000 });
    let leaf;
    let wrapper;
    let signaler;
    try {
      leaf = spawnOwnedChild(process.execPath, ["-e", leafCode], { stdio: "ignore", label: `${signal} disposable leaf` });
      await new Promise<void>((resolve) => leaf.once("spawn", () => resolve()));
      wrapper = spawnOwnedChild(process.execPath, ["-e", wrapperCode, String(leaf.pid), marker], { stdio: "ignore", label: `${signal} disposable wrapper` });
      await new Promise<void>((resolve) => wrapper.once("spawn", () => resolve()));
      // The signal goes out only once the wrapper's disposer is in place.
      await waitForMarker(marker, 5_000);
      scope.register(`${signal} disposable leaf group`, () => terminateOwnedChild(leaf!, { label: `${signal} disposable leaf`, gracefulMs: 500, hardMs: 500 }));
      scope.register(`${signal} disposable wrapper`, () => terminateOwnedChild(wrapper!, { label: `${signal} disposable wrapper`, gracefulMs: 2_000, hardMs: 500 }));
      signaler = spawnOwnedChild(process.execPath, ["-e", `setTimeout(() => process.kill(process.ppid, ${JSON.stringify(signal)}), 25)`], { stdio: "ignore", label: `${signal} disposable signal` });
      const settled = new Promise<Awaited<ReturnType<typeof scope.terminal>>>((resolve) => {
        const wait = () => scope.disposed ? void scope.terminal().then(resolve) : void setTimeout(wait, 10);
        wait();
      });
      const outcome = await settled;
      const events = readFileSync(marker, "utf8").trim().split("\n");
      expect(events).toEqual(["READY", "DISPOSER_STARTED", "DISPOSER_FINISHED"]);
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

  it.skipIf(process.platform === "win32")("settles a disposable wrapper when the real scope deadline cancels it (POSIX process groups, so not on Windows)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-disposable-wrapper-deadline-"));
    const marker = join(root, "deadline.txt");
    const leaf = spawnOwnedChild(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore", label: "deadline disposable leaf" });
    // The disposer waits for the leaf group to go and no longer. A slow disposer inside its allowance is the nested settlement test's to prove, with no child scheduling in the margin.
    const wrapper = spawnOwnedChild(process.execPath, ["-e", "const fs=require('node:fs'); const leaf=Number(process.argv[1]); const marker=process.argv[2]; process.on('SIGTERM',()=>{fs.appendFileSync(marker,'DISPOSER_STARTED\\n'); try{process.kill(-leaf,'SIGTERM')}catch{} (function waitForLeaf(){try{process.kill(-leaf,0);setTimeout(waitForLeaf,10)}catch{fs.appendFileSync(marker,'DISPOSER_FINISHED\\n');process.exit(0)}})();}); fs.appendFileSync(marker,'READY\\n'); setInterval(()=>{},1000)", String(leaf.pid), marker], { stdio: "ignore", label: "deadline disposable wrapper" });
    // READY is written only once the disposer is in place, so the deadline cannot reach a wrapper that would die on SIGTERM without it.
    await waitForMarker(marker, 5_000);
    const scope = createLifecycleScope({ label: "deadline disposable wrapper", deadlineMs: absoluteDeadline(undefined, 100, "deadline disposable wrapper"), cleanupMs: 2_000 });
    try {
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

  it.skipIf(process.platform === "win32")("marks cleanup that needs SIGKILL as failed and non-clean (a child that catches SIGTERM, and on Windows SIGTERM ends a process at once)", async () => {
    const scope = createLifecycleScope({ label: "SIGKILL escalation", deadlineMs: absoluteDeadline(undefined, 2_000, "SIGKILL escalation"), cleanupMs: 100, handleSignals: false });
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-lifecycle-"));
    const ready = join(root, "ready.txt");
    const child = spawnOwnedChild(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1],'READY\\n'); setInterval(()=>{},1000)", ready], { stdio: "ignore", label: "SIGKILL escalation child" });
    try {
      await waitForMarker(ready, 5_000);
      scope.register("SIGKILL escalation child", () => terminateOwnedChild(child, { label: "SIGKILL escalation child", gracefulMs: 25, hardMs: 100 }));
      const outcome = await scope.cancel(new Error("force cleanup"));
      expect(outcome.failures).toHaveLength(1);
      expect(outcome.quiescent).toBe(true);
      expect(settlementHealthy(outcome)).toBe(false);
    } finally {
      await terminateOwnedChild(child, { label: "SIGKILL escalation child", gracefulMs: 100, hardMs: 100 }).catch(() => undefined);
      removeOwnedDirectory(root, "enclavis-connect-lifecycle-");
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

  it.skipIf(process.platform === "win32")("propagates scope cancellation into a child process and settles its group (a child that catches SIGTERM, and on Windows SIGTERM ends a process at once)", async () => {
    const marker = mkdtempSync(join(tmpdir(), "enclavis-connect-lifecycle-"));
    const signalMarker = join(marker, "signal.txt");
    const scope = createLifecycleScope({ label: "signal lifecycle", deadlineMs: absoluteDeadline(undefined, 2_000, "signal lifecycle"), cleanupMs: 500, handleSignals: false });
    try {
      const command = runOwnedCommand(process.execPath, ["-e", "const fs=require('node:fs'); process.on('SIGTERM',()=>fs.writeFileSync(process.argv[1],'term')); fs.writeFileSync(process.argv[1],'READY\\n'); setInterval(()=>{},1000)", signalMarker], { label: "scope command", timeoutMs: 1_000, gracefulMs: 50, hardMs: 200, stdio: "ignore", scope }).catch((value) => value);
      await waitForMarker(signalMarker, 5_000);
      await scope.cancel(new Error("synthetic SIGTERM"));
      const error = await command;
      expect(error).toMatchObject({ code: "ERR_BOUNDED_CANCELLED", label: "scope command" });
      expect(readFileSync(signalMarker, "utf8")).toBe("term");
      await expect(scope.terminal()).resolves.toMatchObject({ quiescent: true });
    } finally {
      removeOwnedDirectory(marker, "enclavis-connect-lifecycle-");
    }
  });

  it.skipIf(process.platform === "win32")("cancels separately grouped registered descendants (a child that catches SIGTERM, and on Windows SIGTERM ends a process at once)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-groups-"));
    const firstMarker = join(root, "first.txt");
    const secondMarker = join(root, "second.txt");
    const childCode = "const fs=require('node:fs'); process.on('SIGTERM',()=>{fs.writeFileSync(process.argv[1],'term'); process.exit(0)}); fs.writeFileSync(process.argv[1],'READY\\n'); setInterval(()=>{},1000);";
    const scope = createLifecycleScope({ label: "separate descendant groups", deadlineMs: absoluteDeadline(undefined, 2_000, "separate descendant groups"), cleanupMs: 500, handleSignals: false });
    try {
      const first = runOwnedCommand(process.execPath, ["-e", childCode, firstMarker], { label: "first descendant group", timeoutMs: 1_000, gracefulMs: 100, hardMs: 200, stdio: "ignore", scope }).catch((value) => value);
      const second = runOwnedCommand(process.execPath, ["-e", childCode, secondMarker], { label: "second descendant group", timeoutMs: 1_000, gracefulMs: 100, hardMs: 200, stdio: "ignore", scope }).catch((value) => value);
      await Promise.all([waitForMarker(firstMarker, 5_000), waitForMarker(secondMarker, 5_000)]);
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


  it.skipIf(process.platform === "win32")("shuts down an owned Chrome observer child with SIGTERM then SIGKILL (a child that catches SIGTERM, and on Windows SIGTERM ends a process at once)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-lifecycle-"));
    const ready = join(root, "ready.txt");
    const child = spawnOwnedChild(process.execPath, ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], 'READY\\n'); setInterval(() => {}, 1000)", ready], { stdio: "ignore", label: "Chrome observer test child" });
    try {
      await waitForMarker(ready, 5_000);
      const result = await terminateOwnedChild(child, { label: "Chrome observer test child", gracefulMs: 25, hardMs: 100 });
      expect(result.escalated).toBe(true);
      expect(child.exitCode === null && child.signalCode === null).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) await terminateOwnedChild(child, { label: "Chrome observer test child", gracefulMs: 100, hardMs: 100 }).catch(() => undefined);
      removeOwnedDirectory(root, "enclavis-connect-lifecycle-");
    }
  });

  it("enforces the npx smoke hard deadline and cleans its owned acceptance root", async () => {
    const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
    const marker = join(acceptance, "started.txt");
    const childCode = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    try {
      await expect(runOwnedCommand(process.execPath, ["-e", childCode, marker], { label: "npx smoke child", timeoutMs: 3_000, gracefulMs: 20, hardMs: 100, stdio: "ignore" })).rejects.toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "npx smoke child" });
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

  it.skipIf(process.platform === "win32")("terminates the owned process group exactly once when the deadline and the child outcome race (POSIX process groups, so not on Windows)", async () => {
    const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
    const marker = join(acceptance, "pid.txt");
    const childCode = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    try {
      const error = await runOwnedCommand(process.execPath, ["-e", childCode, marker], { label: "racing child", timeoutMs: 3_000, gracefulMs: 20, hardMs: 1_000, stdio: "ignore" }).catch((value) => value);
      expect(error.code).toBe("ERR_BOUNDED_TIMEOUT");
      expect(error.cleanupError).toEqual(expect.any(Error));
      const pid = Number(readFileSync(marker, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(-pid, 0)).toThrow();
    } finally {
      removeOwnedDirectory(acceptance, "enclavis-connect-npx-browser-");
    }
  });

  it.skipIf(process.platform === "win32").each([false, true])("rejects a successful child that leaves a %s TERM-resistant same-group descendant (POSIX process groups, so not on Windows)", async (termResistant) => {
    const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
    const pidMarker = join(acceptance, "pid.txt");
    const signalMarker = join(acceptance, "signal.txt");
    const descendantCode = termResistant
      ? "const fs=require('node:fs'); process.on('SIGTERM',()=>fs.writeFileSync(process.argv[1],'term')); fs.writeFileSync(process.argv[1],'READY\\n'); setInterval(()=>{},1000)"
      : "const fs=require('node:fs'); process.on('SIGTERM',()=>{fs.writeFileSync(process.argv[1],'term'); setTimeout(()=>{fs.appendFileSync(process.argv[1],':graceful'); process.exit(0)},40)}); fs.writeFileSync(process.argv[1],'READY\\n'); setInterval(()=>{},1000)";
    // The child exits once the descendant's SIGTERM handler is in place; the command's 1-second timeout bounds that wait.
    const childCode = `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(descendantCode)}, process.argv[2]], { detached: false, stdio: 'ignore' }); descendant.unref(); fs.writeFileSync(process.argv[1], String(process.pid)); (function waitForDescendant() { fs.existsSync(process.argv[2]) && fs.readFileSync(process.argv[2], 'utf8').includes('READY') ? process.exit(0) : setTimeout(waitForDescendant, 10); })();`;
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
});
