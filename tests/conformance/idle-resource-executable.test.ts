import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { executableHashes, measureIdleResources } from "../../scripts/idle-resource-measure.mjs";

const withFakeLsof = async (outcome: string, operation: () => Promise<unknown>) => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-lsof-test-"));
  const fakeLsof = join(temporaryRoot, "lsof");
  writeFileSync(fakeLsof, "#!/bin/sh\nif [ \"$TEST_LSOF_OUTCOME\" = \"helper\" ] && [ \"$2\" = \"12\" ]; then exit 1; fi\nif [ \"$TEST_LSOF_OUTCOME\" = \"tauri\" ] && [ \"$2\" = \"10\" ]; then exit 1; fi\nif [ \"$TEST_LSOF_OUTCOME\" = \"connectd\" ] && [ \"$2\" = \"11\" ]; then exit 1; fi\nif [ \"$TEST_LSOF_OUTCOME\" = \"error\" ]; then echo \"permission denied\" >&2; exit 1; fi\nprintf 'p%s\\nftxt\\nn%s\\n' \"$2\" \"$TEST_LSOF_EXECUTABLE\"\n");
  chmodSync(fakeLsof, 0o755);
  const previousPath = process.env.PATH;
  const previousOutcome = process.env.TEST_LSOF_OUTCOME;
  const previousExecutable = process.env.TEST_LSOF_EXECUTABLE;
  process.env.PATH = `${temporaryRoot}:${previousPath ?? ""}`;
  process.env.TEST_LSOF_OUTCOME = outcome;
  process.env.TEST_LSOF_EXECUTABLE = process.execPath;
  try { return await operation(); } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousOutcome === undefined) delete process.env.TEST_LSOF_OUTCOME; else process.env.TEST_LSOF_OUTCOME = previousOutcome;
    if (previousExecutable === undefined) delete process.env.TEST_LSOF_EXECUTABLE; else process.env.TEST_LSOF_EXECUTABLE = previousExecutable;
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
};

const disappearingMeasurementAdapters = (disappearingPid: number) => {
  let phase: "settling" | "window" = "settling";
  let clock = 0;
  const samplePids = () => [10, 11, 12, 13].filter((pid) => phase === "settling" || pid !== disappearingPid);
  const sample = async (pids: number[]) => {
    const samples = pids.map((pid) => ({ pid, process_start_identity: "start", phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }));
    return { processes: pids.map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start" })), rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((entry) => [entry.pid, entry])) } };
  };
  return { listWebkitPids: async () => [12], processIds: async () => samplePids(), helper: { available: true }, sample, sleep: async (milliseconds: number) => { if (milliseconds === 5) phase = "window"; clock += milliseconds; }, now: () => (clock += 100), networkConnections: async () => ({ available: true, count: 0 }) };
};

describe("idle resource executable sampling", () => {
  it.each([
    { name: "helper PID vanishes during sampling", outcome: "helper", pids: [10, 11, 12], requiredPids: [10, 11], expected: "helper" },
    { name: "Tauri PID vanishes during sampling", outcome: "tauri", pids: [10, 11, 12], requiredPids: [10, 11], expected: "tauri" },
    { name: "connectd PID vanishes during sampling", outcome: "connectd", pids: [10, 11, 12], requiredPids: [10, 11], expected: "connectd" },
    { name: "lsof reports a non-process-gone failure", outcome: "error", pids: [12], requiredPids: [], expected: "error" },
  ])("keeps executable sampling fail-closed: $name", async ({ outcome, pids, requiredPids, expected }) => {
    await withFakeLsof(outcome, async () => {
      const result = executableHashes(pids, requiredPids);
      if (expected === "helper") {
        await expect(result).resolves.toMatchObject({ 10: expect.any(String), 11: expect.any(String), 12: undefined });
      } else {
        const pid = expected === "tauri" ? 10 : expected === "connectd" ? 11 : 12;
        await expect(result).rejects.toThrow(expected === "error" ? `command failed: lsof -p ${pid} -a -d txt -Fn` : `idle resource measurement could not resolve executable for pid ${pid}`);
      }
    });
  });

  it.each([
    { name: "helper PID", pid: 13, expected: "process set changed" },
    { name: "Tauri PID", pid: 10, expected: "required process coverage missing (tauri:10)" },
    { name: "connectd PID", pid: 11, expected: "required process coverage missing (connectd:11)" },
  ])("routes a vanished $name to its named measurement check", async ({ pid, expected }) => {
    await expect(measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settlePollMs: 0, quiescenceMs: 500, adapters: disappearingMeasurementAdapters(pid) })).rejects.toThrow(expected);
  });
});
