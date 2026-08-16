import { describe, expect, it } from "vitest";
import { processIds } from "../../scripts/idle-resource-measure.mjs";
import { waitForControlSocket, waitForNewPid, waitForStoppedWithState } from "../../scripts/live-async-observations.mjs";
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

});
