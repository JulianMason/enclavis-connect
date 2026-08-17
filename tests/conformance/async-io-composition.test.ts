import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ExecutableResolutionError, processIds } from "../../scripts/idle-resource-measure.mjs";
import { waitForControlSocket, waitForNewPid, waitForReadyPid, waitForStoppedWithState } from "../../scripts/live-async-observations.mjs";
import { serializeLiveFailure } from "../../scripts/c0-live-blocked.mjs";

describe("async I/O composition", () => {
  it("awaits the real process tree lookup at the command boundary", async () => {
    const pids = await processIds(10, 12, [13], async (pid) => {
      expect(pid).toBe(10);
      return [11, 10];
    });
    expect(pids).toEqual([10, 11, 12, 13]);
  });

  it("rejects the pre-kill pid and accepts only a recovered pid", async () => {
    const observed = [41, 41, 42];
    const recovered = await waitForNewPid(async () => observed.shift(), 41, 100, "recovery", async () => undefined);
    expect(recovered).toBe(42);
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

  it("does not treat a stale socket refusal as readiness", async () => {
    const refusal = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    const error = await waitForControlSocket("stale.sock", 10, "control socket", async () => { throw refusal; }, async () => undefined).catch((value) => value);
    expect(error.message).toBe("timed out waiting for control socket");
  });

  it("waits for an absent socket to become connectable", async () => {
    let attempts = 0;
    const connected = await waitForControlSocket("eventual.sock", 100, "control socket", async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("socket absent"), { code: "ENOENT" });
    }, async () => undefined);
    expect(connected).toBe(true);
    expect(attempts).toBe(2);
  });

  it("times out when a socket never becomes connectable", async () => {
    const error = await waitForControlSocket("missing.sock", 10, "control socket", async () => {
      throw Object.assign(new Error("socket absent"), { code: "ENOENT" });
    }, async () => undefined).catch((value) => value);
    expect(error.message).toBe("timed out waiting for control socket");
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
