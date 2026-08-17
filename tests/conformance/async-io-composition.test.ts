import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ExecutableResolutionError, processIds } from "../../scripts/idle-resource-measure.mjs";
import { waitForReadyPid, waitForStoppedWithState } from "../../scripts/live-async-observations.mjs";
import { serializeLiveFailure } from "../../scripts/c0-live-blocked.mjs";

describe("async I/O composition", () => {
  it("awaits the real process tree lookup at the command boundary", async () => {
    const pids = await processIds(10, 12, [13], async (pid) => {
      expect(pid).toBe(10);
      return [11, 10];
    });
    expect(pids).toEqual([10, 11, 12, 13]);
  });

  it.each([
    ["initial", undefined],
    ["recovered", 41],
  ] as const)("does not hash the %s daemon until socket readiness and PID reconfirmation", async (_phase, beforePid) => {
    const observed = [100, 101, 101, 101];
    let connectCalls = 0;
    let hashCalls = 0;
    const readyPid = await waitForReadyPid(async () => observed.shift(), beforePid, "connectd.sock", 100, `${_phase} connectd`, async () => {
      connectCalls += 1;
      expect(hashCalls).toBe(0);
    }, async () => undefined);
    hashCalls += 1;
    expect(readyPid).toBe(101);
    expect(connectCalls).toBe(2);
    expect(hashCalls).toBe(1);
  });

  it("fails closed when a daemon candidate never becomes ready", async () => {
    await expect(waitForReadyPid(async () => 100, undefined, "connectd.sock", 10, "connectd", async () => { throw new Error("not ready"); }, async () => undefined)).rejects.toThrow("timed out waiting for connectd");
  });

  it("wires both daemon hash sites after the shared causal readiness helper", () => {
    const source = readFileSync(new URL("../../scripts/c0-live.mjs", import.meta.url), "utf8");
    expect(source.indexOf("beforePid = await waitForReadyPid")).toBeLessThan(source.indexOf("resolveExecutableSha256(beforePid"));
    expect(source.indexOf("recoveredPid = await waitForReadyPid")).toBeLessThan(source.indexOf("resolveExecutableSha256(recoveredPid"));
  });

  it("waits for an async stopped observation before checking preserved state", async () => {
    let calls = 0;
    const state = await waitForStoppedWithState(async () => calls++ === 0 ? 9 : undefined, async () => ({ ready: true }), (observed) => observed.ready, 100, "stopped", async () => undefined);
    expect(state).toEqual({ ready: true });
  });

  it("retains the last state", async () => {
    const error = await waitForStoppedWithState(async () => 1, async () => ({ observed: "last" }), () => false, 1, "stopped", async () => undefined).catch((value) => value);
    expect(error.last_observed_state).toEqual({ observed: "last" });
  });

  it("rejects a non-zero lifecycle result before the filesystem deadline", async () => {
    const outcome = { stage: "lifecycle", action: "uninstall --remove", status: 1, signal: null, stderr: "refused", deadline_fired: false };
    const error = await waitForStoppedWithState(async () => undefined, async () => ({ data_directory_exists: true }), () => false, 10_000, "Tauri uninstall-remove", async () => undefined, async () => outcome).catch((value) => value);
    expect(error.message).toBe("lifecycle action failed while waiting for Tauri uninstall-remove");
    expect(error.last_observed_state).toEqual({ data_directory_exists: true });
    expect(error.last_lifecycle_outcome).toBe(outcome);
  });

  it("keeps a zero lifecycle result insufficient and retains it on timeout", async () => {
    const outcome = { stage: "lifecycle", action: "uninstall --remove", status: 0, signal: null, stderr: "", deadline_fired: false };
    const error = await waitForStoppedWithState(async () => undefined, async () => ({ data_directory_exists: true }), () => false, 1, "Tauri uninstall-remove", async () => undefined, async () => outcome).catch((value) => value);
    expect(error.message).toBe("timed out waiting for Tauri uninstall-remove");
    expect(error.last_observed_state).toEqual({ data_directory_exists: true });
    expect(error.last_lifecycle_outcome).toBe(outcome);
  });

  it("does not treat a stale socket refusal as readiness", async () => {
    const refusal = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    const error = await waitForReadyPid(async () => 42, undefined, "stale.sock", 10, "control socket", async () => { throw refusal; }, async () => undefined).catch((value) => value);
    expect(error.message).toBe("timed out waiting for control socket");
    expect(error.last_observed_pid).toBe(42);
  });

  it("waits for a refused socket to become connectable before returning the confirmed pid", async () => {
    const observed = [42, 43, 44, 44, 44];
    let attempts = 0;
    const connected = await waitForReadyPid(async () => observed.shift(), undefined, "eventual.sock", 100, "control socket", async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("socket absent"), { code: "ENOENT" });
    }, async () => undefined);
    expect(connected).toBe(44);
    expect(attempts).toBe(3);
  });

  it("does not return a pid for a socket path that does not exist", async () => {
    const error = await waitForReadyPid(async () => 42, undefined, "missing.sock", 10, "control socket", async () => {
      throw Object.assign(new Error("socket absent"), { code: "ENOENT" });
    }, async () => undefined).catch((value) => value);
    expect(error.message).toBe("timed out waiting for control socket");
    expect(error.last_observed_pid).toBe(42);
  });

  it("terminates cyclic causes in failure evidence", () => {
    const first = new Error("first");
    const second = new Error("second", { cause: first });
    first.cause = second;
    expect(serializeLiveFailure(first)).toEqual({ chain: [
      { name: "Error", message: "first" },
      { name: "Error", message: "second" },
    ] });
  });

  it("serializes executable resolver attribution without retaining host paths", () => {
    const error = new ExecutableResolutionError({ pid: 73441, role: "connectd", condition: "no-absolute-executable-record" });
    expect(serializeLiveFailure(error)).toEqual({ chain: [{ name: "ExecutableResolutionError", message: "idle resource executable resolution failed: pid 73441 role connectd condition no-absolute-executable-record", pid: 73441, role: "connectd", condition: "no-absolute-executable-record", resolver: "lsof", required: true }] });
  });

});
