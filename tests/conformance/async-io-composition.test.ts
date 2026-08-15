import { describe, expect, it } from "vitest";
import { processIds } from "../../scripts/idle-resource-measure.mjs";
import { waitForNewPid, waitForStoppedWithState } from "../../scripts/live-async-observations.mjs";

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
    const state = await waitForStoppedWithState(async () => calls++ === 0 ? 9 : undefined, () => true, 100, "stopped", async () => undefined);
    expect(state).toBe(true);
  });

});
