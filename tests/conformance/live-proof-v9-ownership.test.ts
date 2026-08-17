import { describe, expect, it } from "vitest";
import { measureIdleResources } from "../../scripts/idle-resource-measure.mjs";
import { parseJsonWithoutDuplicateKeys } from "../../scripts/strict-json.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { syntheticSample } from "./live-proof.test";

describe("C0-LIVE V9 ownership binding", () => {
  it("fails when an owned WebKit PID is reused with a different start identity", async () => {
    let clock = 0; let measuring = false;
    const label = "com.apple.WebKit.WebContent.0000000c-0000-0000-0000-000000000000";
    const capture = (start: number) => ({ processes: [{ pid: 12, command_basename: "WebKit.WebContent", process_start_identity: start }, { pid: 90, command_basename: "WebKit.WebContent", process_start_identity: 1 }], command_exit_status: 0 });
    const error = await measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5000, settlePollMs: 100, quiescenceMs: 100, adapters: { captureGlobalWebkit: async () => capture(measuring ? 2 : 1), captureClientWebkitServices: async () => ({ services: [{ pid: 12, role: "WebContent", label }], command_exit_status: 0 }), tauriDescendantPids: async () => [], processIds: async (_appPid: number, _daemonPid: number, webkitPids: number[]) => [10, 11, ...webkitPids], helper: { available: true }, sample: async () => syntheticSample(1), sleep: async (milliseconds: number) => { measuring ||= milliseconds === 5000; clock += milliseconds; }, now: () => clock, networkConnections: async () => ({ available: true, count: 0 }) } }).catch((value) => value);
    expect(error).toMatchObject({ verdict: "fail", code: "owned_process_start_identity_changed", diagnostic: { classification: "product_failure" }, report: { process_attribution: { outcome: "product_failure" } } });
    expect(error.violations).toContainEqual(expect.objectContaining({ code: "owned_process_start_identity_changed", pid: 12 }));
  });

  it("rejects duplicate object keys when loading the shipped V9 schema", () => {
    expect(() => parseJsonWithoutDuplicateKeys('{"before":1,"before":2}', "duplicate-key fixture")).toThrow(/duplicate object key/);
    expect(() => parseJsonWithoutDuplicateKeys(readFileSync(join(new URL("../..", import.meta.url).pathname, "docs/live-proof/schema/live-proof-v9.schema.json"), "utf8"), "live-proof-v9.schema.json")).not.toThrow();
  });
});
