import { describe, expect, it } from "vitest";
import { processIds } from "../../scripts/idle-resource-measure.mjs";
import { waitForNewPid, waitForStoppedWithState } from "../../scripts/live-async-observations.mjs";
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
