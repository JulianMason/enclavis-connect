import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ExecutableResolutionError, processIds, roleMap, WebkitAttributionError } from "../../scripts/idle-resource-measure.mjs";
import { parseC0LifecycleSidecarResult, waitForReadyPid, waitForStoppedWithState } from "../../scripts/live-async-observations.mjs";
import { serializeLiveFailure } from "../../scripts/c0-live-blocked.mjs";

describe("async I/O composition", () => {
  const lifecycleOutcome = (overrides: Record<string, unknown> = {}) => ({ schema: "C0LifecycleSidecarResultV1", stage: "lifecycle", action: "uninstall --remove", status: 0, signal: null, stderr: "", stderr_truncated: false, deadline_fired: false, ...overrides });

  it.each([
    ["missing schema", { stage: "lifecycle" }],
    ["wrong schema", lifecycleOutcome({ schema: "Other" })],
    ["wrong stage", lifecycleOutcome({ stage: "render" })],
    ["wrong action", lifecycleOutcome({ action: "uninstall --preserve" })],
    ["wrong status type", lifecycleOutcome({ status: "0" })],
    ["wrong signal type", lifecycleOutcome({ signal: "none" })],
    ["wrong stderr type", lifecycleOutcome({ stderr: null })],
    ["wrong truncation type", lifecycleOutcome({ stderr_truncated: 0 })],
    ["wrong deadline type", lifecycleOutcome({ deadline_fired: "false" })],
  ])("rejects %s lifecycle envelopes", (_label, value) => {
    expect(() => parseC0LifecycleSidecarResult(value, "uninstall --remove")).toThrow();
  });

  it("accepts null terminal fields structurally but the waiter fails them closed", async () => {
    const result = parseC0LifecycleSidecarResult(lifecycleOutcome({ status: null }), "uninstall --remove");
    expect(result.status).toBeNull();
    const error = await waitForStoppedWithState(async () => undefined, async () => ({ data_directory_exists: false }), () => true, 100, "Tauri uninstall-remove", async () => undefined, async () => result, "uninstall --remove").catch((value) => value);
    expect(error.message).toBe("lifecycle action failed while waiting for Tauri uninstall-remove");
  });

  it("awaits the real process tree lookup at the command boundary", async () => {
    const pids = await processIds(10, 12, [13], async (pid) => {
      expect(pid).toBe(10);
      return [11, 10];
    });
    expect(pids).toEqual([10, 11, 12, 13]);
  });

  it("keeps Tauri descendants distinct from attributed WebKit services in the process union", () => {
    const membership = { tauri_descendant_pids: [13], owned_webkit_services: [{ pid: 12, role: "WebContent" }] };
    expect(roleMap([10, 11, 12, 13], [
      { pid: 10, command: "enclavis-connect-desktop" },
      { pid: 11, command: "connectd" },
      { pid: 12, command: "WebKit.WebContent" },
      { pid: 13, command: "helper" },
    ], 10, 11, membership)).toEqual({ 10: "tauri", 11: "connectd", 12: "webkit-webcontent", 13: "tauri-child" });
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
    const outcome = lifecycleOutcome({ status: 1, stderr: "refused" });
    const error = await waitForStoppedWithState(async () => undefined, async () => ({ data_directory_exists: true }), () => false, 10_000, "Tauri uninstall-remove", async () => undefined, async () => outcome, "uninstall --remove").catch((value) => value);
    expect(error.message).toBe("lifecycle action failed while waiting for Tauri uninstall-remove");
    expect(error.last_observed_state).toEqual({ data_directory_exists: true });
    expect(error.last_lifecycle_outcome).toBe(outcome);
  });

  it("keeps a zero lifecycle result insufficient and retains it on timeout", async () => {
    const outcome = lifecycleOutcome();
    const error = await waitForStoppedWithState(async () => undefined, async () => ({ data_directory_exists: true }), () => false, 1, "Tauri uninstall-remove", async () => undefined, async () => outcome, "uninstall --remove").catch((value) => value);
    expect(error.message).toContain("timed out waiting for Tauri uninstall-remove");
    expect(error.last_observed_state).toEqual({ data_directory_exists: true });
    expect(error.last_lifecycle_outcome).toBe(outcome);
  });

  it("completes only when the current zero envelope and cleanup predicate both hold", async () => {
    const outcome = lifecycleOutcome();
    await expect(waitForStoppedWithState(async () => undefined, async () => ({ data_directory_exists: false }), () => true, 100, "Tauri uninstall-remove", async () => undefined, async () => outcome, "uninstall --remove")).resolves.toEqual({ data_directory_exists: false });
  });

  it("times out when no valid current lifecycle envelope arrives", async () => {
    await expect(waitForStoppedWithState(async () => undefined, async () => ({ data_directory_exists: false }), () => true, 1, "Tauri uninstall-remove", async () => undefined, async () => undefined, "uninstall --remove")).rejects.toThrow("timed out waiting for Tauri uninstall-remove");
  });

  it("does not treat a stale socket refusal as readiness", async () => {
    const refusal = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    const error = await waitForReadyPid(async () => 42, undefined, "stale.sock", 10, "control socket", async () => { throw refusal; }, async () => undefined).catch((value) => value);
    expect(error.message).toContain("timed out waiting for control socket");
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
    expect(error.message).toContain("timed out waiting for control socket");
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

  it("retains redacted WebKit attribution details and bounded membership evidence", () => {
    const privateHome = process.env.HOME ?? ["/", "Users", "private"].join("");
    const privateUser = process.env.USER ?? "private";
    const privatePath = `${privateHome}/Library/Logs/${privateUser}/webkit.log`;
    const error = new WebkitAttributionError("ps_role_mismatch", { pid: 24300, expected_role: "WebContent", observed_role: "Networking", diagnostic_path: privatePath });
    error.membership = {
      global_before: [24300, 73186],
      global_after: [24300, 73186, 73197],
      owned_webkit_services: [{ pid: 24300, role: "WebContent" }],
      tauri_descendant_pids: [73186],
      foreign_webkit_pids: Array.from({ length: 257 }, (_, index) => index + 90000),
      capture_comparison: { stable: false, violations: [{ code: "foreign_webkit_pid_set_changed", pid: 90000, path: privatePath }] },
    };

    const serialized = serializeLiveFailure(error);
    const entry = serialized.chain[0];
    expect(entry).toMatchObject({
      details: { pid: 24300, expected_role: "WebContent", observed_role: "Networking" },
      membership: {
        global_before: [24300, 73186],
        global_after: [24300, 73186, 73197],
        foreign_webkit_pids: expect.arrayContaining([90000, 90255]),
        membership_capped: true,
        membership_pid_array_limit: 256,
      },
    });
    expect(entry.membership.foreign_webkit_pids).toHaveLength(256);
    const text = JSON.stringify(serialized);
    expect(text).not.toContain(privateHome);
    expect(text).not.toContain(privateUser);
  });

});
