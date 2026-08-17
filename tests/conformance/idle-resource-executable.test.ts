import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { serializeLiveFailure } from "../../scripts/c0-live-blocked.mjs";
import { evidenceToolPaths, executableHashes, IdleResourceQuiescenceError, measureIdleResources, OptionalExecutableResolutionError, requireEvidenceTool, resolveExecutableSha256, sameProcessSnapshot, validateMeasurementWindow } from "../../scripts/idle-resource-measure.mjs";
import { containsHostPath } from "../../scripts/host-path.mjs";

vi.mock("../../scripts/bounded-io.mjs", async () => {
  const actual = await vi.importActual<typeof import("../../scripts/bounded-io.mjs")>("../../scripts/bounded-io.mjs");
  const runOwnedCommand = async (file: string, args: string[], options = {}) => {
    if (file === evidenceToolPaths.lsof && process.env.TEST_LSOF_OUTCOME && ["helper", "tauri", "connectd", "error", "missing"].includes(process.env.TEST_LSOF_OUTCOME)) {
      const outcome = process.env.TEST_LSOF_OUTCOME;
      const pid = args[1];
      if (outcome === "helper" && pid === "12" || outcome === "tauri" && pid === "10" || outcome === "connectd" && pid === "11") throw Object.assign(new Error("fake lsof failure"), { status: 1, signal: null, stdout: "", stderr: "" });
      if (outcome === "error") throw Object.assign(new Error("fake lsof failure"), { status: 1, signal: null, stdout: "", stderr: process.env.TEST_LSOF_STDERR ?? "permission denied" });
      if (outcome === "missing") return `p${pid}\nftxt\n`;
      return `p${pid}\nftxt\nn${process.env.TEST_LSOF_EXECUTABLE}\n`;
    }
    return actual.runOwnedCommand(file, args, options);
  };
  return { ...actual, runOwnedCommand };
});

const withFakeLsof = async (outcome: string, operation: () => Promise<unknown>) => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-lsof-test-"));
  const fakeLsof = join(temporaryRoot, "lsof");
  writeFileSync(fakeLsof, "#!/bin/sh\nif [ \"$TEST_LSOF_OUTCOME\" = \"helper\" ] && [ \"$2\" = \"12\" ]; then exit 1; fi\nif [ \"$TEST_LSOF_OUTCOME\" = \"tauri\" ] && [ \"$2\" = \"10\" ]; then exit 1; fi\nif [ \"$TEST_LSOF_OUTCOME\" = \"connectd\" ] && [ \"$2\" = \"11\" ]; then exit 1; fi\nif [ \"$TEST_LSOF_OUTCOME\" = \"error\" ]; then echo \"permission denied\" >&2; exit 1; fi\nif [ \"$TEST_LSOF_OUTCOME\" = \"missing\" ]; then printf 'p%s\\nftxt\\n' \"$2\"; exit 0; fi\nprintf 'p%s\\nftxt\\nn%s\\n' \"$2\" \"$TEST_LSOF_EXECUTABLE\"\n");
  chmodSync(fakeLsof, 0o755);
  const previousPath = process.env.PATH;
  const previousOutcome = process.env.TEST_LSOF_OUTCOME;
  const previousExecutable = process.env.TEST_LSOF_EXECUTABLE;
  const previousStderr = process.env.TEST_LSOF_STDERR;
  process.env.PATH = `${temporaryRoot}:${previousPath ?? ""}`;
  process.env.TEST_LSOF_OUTCOME = outcome;
  process.env.TEST_LSOF_EXECUTABLE = outcome === "shadow" ? "/private/attacker-chosen" : process.execPath;
  try { return await operation(); } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousOutcome === undefined) delete process.env.TEST_LSOF_OUTCOME; else process.env.TEST_LSOF_OUTCOME = previousOutcome;
    if (previousExecutable === undefined) delete process.env.TEST_LSOF_EXECUTABLE; else process.env.TEST_LSOF_EXECUTABLE = previousExecutable;
    if (previousStderr === undefined) delete process.env.TEST_LSOF_STDERR; else process.env.TEST_LSOF_STDERR = previousStderr;
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
};

const disappearingMeasurementAdapters = (disappearingPid: number) => {
  let phase: "settling" | "window" = "settling";
  let clock = 0;
  const samplePids = () => [10, 11, 12, 13].filter((pid) => phase === "settling" || pid !== disappearingPid);
  const sample = async (pids: number[]) => {
    const digest = "a".repeat(64);
    const samples = pids.map((pid) => ({ pid, process_start_identity: "start", executable_sha256: digest, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }));
    return { processes: pids.map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: digest })), rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((entry) => [entry.pid, entry])) } };
  };
  return { listGlobalWebkitPids: async () => [12], listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }], tauriDescendantPids: async () => [], processIds: async () => samplePids(), helper: { available: true }, sample, sleep: async (milliseconds: number) => { if (milliseconds === 5) phase = "window"; clock += milliseconds; }, now: () => (clock += 100), networkConnections: async () => ({ available: true, count: 0 }) };
};

describe("idle resource executable sampling", () => {
  it.each([
    { name: "helper PID vanishes during sampling", outcome: "helper", pids: [10, 11, 12], requiredPids: [10, 11], expected: "helper" },
    { name: "Tauri PID vanishes during sampling", outcome: "tauri", pids: [10, 11, 12], requiredPids: [10, 11], expected: "tauri" },
    { name: "connectd PID vanishes during sampling", outcome: "connectd", pids: [10, 11, 12], requiredPids: [10, 11], expected: "connectd" },
    { name: "required lsof reports a non-process-gone failure", outcome: "error", pids: [12], requiredPids: [12], expected: "error" },
    { name: "required lsof has no absolute executable record", outcome: "missing", pids: [12], requiredPids: [12], expected: "missing" },
  ])("keeps executable sampling fail-closed: $name", async ({ outcome, pids, requiredPids, expected }) => {
    await withFakeLsof(outcome, async () => {
      const result = executableHashes(pids, requiredPids);
      const pid = expected === "helper" ? 12 : expected === "tauri" ? 10 : expected === "connectd" ? 11 : 12;
      await expect(result).rejects.toMatchObject({ pid, role: expected === "helper" ? "webkit" : expected === "tauri" ? "required" : expected === "connectd" ? "required" : "required" });
      await expect(result).rejects.toThrow(expected === "error" ? `pid ${pid} role required condition lsof-command-failed` : expected === "missing" ? `pid ${pid} role required condition no-absolute-executable-record` : `pid ${pid} role ${expected === "helper" ? "webkit" : expected === "tauri" ? "required" : "required"} condition process-disappeared`);
    });
  });

  it("fails closed with the canonical path when an evidence tool is missing", () => {
    const [lsof, ps, pgrep, serviceTool, sqlite3, sample, swVers] = Object.values(evidenceToolPaths);
    expect(Object.values(evidenceToolPaths)).toEqual([lsof, ps, pgrep, serviceTool, sqlite3, sample, swVers]);
    expect(() => requireEvidenceTool("lsof", () => false)).toThrow(`required evidence tool lsof is missing at ${evidenceToolPaths.lsof}`);
  });

  it("does not resolve a shadowing lsof from PATH", async () => {
    await withFakeLsof("shadow", async () => {
      const expected = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
      await expect(resolveExecutableSha256(process.pid, { role: "test" })).resolves.toBe(expected);
    });
  });

  it("serializes a redacted command diagnostic for resolver failures", async () => {
    await withFakeLsof("error", async () => {
      process.env.TEST_LSOF_STDERR = `${process.env.HOME}/Library/Logs/${process.env.USER}/lsof.log`;
      const error = await executableHashes([12], [12]).catch((value) => value);
      const serialized = serializeLiveFailure(error);
      expect(serialized.chain[0]).toMatchObject({ diagnostic: { ok: false, status: 1, signal: null, timed_out: false } });
      expect(serialized.chain[0].diagnostic.stderr).toContain("<absolute-path-redacted>");
      const text = JSON.stringify(serialized);
      expect(text).not.toContain(process.env.HOME || "__missing_home__");
      expect(text).not.toContain(process.env.USER || "__missing_user__");
      expect(containsHostPath(text)).toBe(false);
    });
  });

  it("distinguishes process disappearance from an unresolved executable record", async () => {
    const messages: string[] = [];
    await withFakeLsof("helper", async () => { messages.push(await executableHashes([12], [12]).catch((error) => error.message)); });
    await withFakeLsof("missing", async () => { messages.push(await executableHashes([12], [12]).catch((error) => error.message)); });
    expect(messages[0]).toContain("condition process-disappeared");
    expect(messages[1]).toContain("condition no-absolute-executable-record");
    expect(messages[0]).not.toBe(messages[1]);
  });

  const digest = createHash("sha256").update("executable").digest("hex");
  const stableSample = () => {
    const processes = [10, 11, 12].map((pid) => ({ pid, ppid: 1, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: digest }));
    const samples = processes.map(({ pid, process_start_identity, executable_sha256 }) => ({ pid, process_start_identity, executable_sha256, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }));
    return { processes, rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((sample) => [sample.pid, sample])) } };
  };

  it("resets the stability streak and re-polls after an optional PID is caught mid-exec", async () => {
    let clock = 0;
    let calls = 0;
    const report = await measureIdleResources({
      appPid: 10,
      daemonPid: 11,
      durationMs: 5,
      settleTimeoutMs: 5_000,
      settlePollMs: 0,
      quiescenceMs: 200,
      adapters: {
        listGlobalWebkitPids: async () => [12],
        listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }],
        tauriDescendantPids: async () => [],
        processIds: async () => [10, 11, 12],
        helper: { available: true },
        sample: async () => { calls += 1; if (calls === 1) throw new OptionalExecutableResolutionError({ pid: 12, role: "webkit", condition: "no-absolute-executable-record" }); return stableSample(); },
        sleep: async () => undefined,
        now: () => (clock += 100),
        networkConnections: async () => ({ available: true, count: 0 }),
      },
    });
    expect(calls).toBeGreaterThan(2);
    expect(report.quiescence.outcome).toBe("accepted");
    expect(report.settling.snapshots.some((snapshot) => snapshot.executable_resolution?.pid === 12)).toBe(true);
    expect(report.settling.snapshots.flatMap((snapshot) => snapshot.violations ?? [])).toContainEqual(expect.objectContaining({ code: "optional_executable_resolution_failed", role: "webkit", pid: 12, field: "condition", before: null, after: "no-absolute-executable-record" }));
  });

  it("fails closed when an optional PID never resolves within the settling bound", async () => {
    let clock = 0;
    await expect(measureIdleResources({
      appPid: 10,
      daemonPid: 11,
      settleTimeoutMs: 500,
      settlePollMs: 0,
      quiescenceMs: 200,
      adapters: {
        listGlobalWebkitPids: async () => [12],
        listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }],
        tauriDescendantPids: async () => [],
        processIds: async () => [10, 11, 12],
        helper: { available: true },
        sample: async () => { throw new OptionalExecutableResolutionError({ pid: 12, role: "webkit", condition: "process-disappeared" }); },
        sleep: async () => undefined,
        now: () => (clock += 100),
      },
    })).rejects.toMatchObject({ name: "IdleResourceQuiescenceError", report: { settling: { outcome: "quiescence_not_reached" } } });
  });

  it("requires a complete executable digest for stable and measured samples", () => {
    const complete = [{ pid: 10, process_start_identity: "start", executable_sha256: digest }];
    const missing = [{ pid: 10, process_start_identity: "start" }];
    expect(sameProcessSnapshot(complete, missing)).toBe(false);
    expect(sameProcessSnapshot(missing, missing)).toBe(false);
    expect(() => validateMeasurementWindow({ samples: missing }, { samples: missing })).toThrowError(expect.objectContaining({ violations: [expect.objectContaining({ code: "executable_sha256_missing", pid: 10, field: "executable_sha256", before: null, after: null })] }));
    expect(() => validateMeasurementWindow({ samples: complete }, { samples: missing })).toThrowError(expect.objectContaining({ violations: [expect.objectContaining({ code: "executable_sha256_missing", pid: 10, field: "executable_sha256", after: null })] }));
  });

  it.each([
    { name: "helper PID", pid: 13 },
    { name: "Tauri PID", pid: 10 },
    { name: "connectd PID", pid: 11 },
  ])("routes a vanished $name to its named measurement check", async ({ pid }) => {
    const error = await measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settlePollMs: 0, quiescenceMs: 500, adapters: disappearingMeasurementAdapters(pid) }).catch((value) => value);
    expect(error.violations).toContainEqual(expect.objectContaining({ code: "process_set_changed", pid, field: "pid_set", before: true, after: false }));
  });
});
