import { describe, expect, it } from "vitest";
import { lifecycleHandoffCommand } from "../../packages/connect/src/internal/host/lifecycle-actions.ts";

describe("browser lifecycle handoff", () => {
  it("uses the daemon-owned scheduled handoff contract for every public action", () => {
    expect(lifecycleHandoffCommand("stop")).toEqual(["lifecycle", "schedule", "stop"]);
    expect(lifecycleHandoffCommand("uninstall-preserve")).toEqual(["lifecycle", "schedule", "uninstall-preserve"]);
    expect(lifecycleHandoffCommand("uninstall-remove")).toEqual(["lifecycle", "schedule", "uninstall-remove"]);
    expect(() => lifecycleHandoffCommand("unknown")).toThrow("unsupported Connect lifecycle action");
  });
});
