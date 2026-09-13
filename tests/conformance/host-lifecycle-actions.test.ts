import { describe, expect, it } from "vitest";
import { lifecycleHandoffCommand } from "../../packages/connect/src/internal/host/lifecycle-actions.ts";

describe("browser lifecycle handoff", () => {
  it("uses the daemon-owned handoff contract for every public action", () => {
    expect(lifecycleHandoffCommand("stop")).toEqual(["lifecycle", "handoff", "stop"]);
    expect(lifecycleHandoffCommand("uninstall-preserve")).toEqual(["lifecycle", "handoff", "uninstall-preserve"]);
    expect(lifecycleHandoffCommand("uninstall-remove")).toEqual(["lifecycle", "handoff", "uninstall-remove"]);
    expect(() => lifecycleHandoffCommand("unknown")).toThrow("unsupported Connect lifecycle action");
  });
});
