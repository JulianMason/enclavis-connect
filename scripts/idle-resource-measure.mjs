import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { runOwnedCommand } from "./bounded-io.mjs";
import { redactHostPaths } from "./host-path.mjs";

const profilePath = new URL("../docs/live-proof/resource-profile-v1.json", import.meta.url).pathname;
const profile = JSON.parse(readFileSync(profilePath, "utf8"));
const maxPlausibleFootprintBytes = 1 * 1024 ** 4;
const privateValues = [...new Set([process.env.HOME, process.env.USER, process.env.LOGNAME, userInfo().username].filter(Boolean))];
const redactText = (value) => redactHostPaths(privateValues.reduce((text, privateValue) => text.replaceAll(privateValue, "<private-redacted>"), value));
export const evidenceToolPaths = Object.freeze({ lsof: "/usr/sbin/lsof", ps: "/bin/ps", pgrep: "/usr/bin/pgrep", launchctl: "/bin/launchctl" });
export class EvidenceToolMissingError extends Error {
  constructor(name, path) {
    super(`required evidence tool ${name} is missing at ${path}`);
    this.name = "EvidenceToolMissingError";
    this.tool = name;
    this.expected_path = path;
  }
}
export const requireEvidenceTool = (name, isPresent = existsSync) => {
  const path = evidenceToolPaths[name];
  if (!path) throw new Error(`unknown evidence tool: ${name}`);
  if (!isPresent(path)) throw new EvidenceToolMissingError(name, path);
  return path;
};

export const command = async (file, args, options = {}) => {
  try {
    const { timeout = 10_000, killSignal: _killSignal, ...ownedOptions } = options;
    return { ok: true, stdout: await runOwnedCommand(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeoutMs: timeout, label: `resource command ${file} ${args.join(" ")}`, ...ownedOptions }), stderr: "", status: 0, signal: null, timed_out: false };
  } catch (error) {
    return { ok: false, stdout: error.stdout?.toString() ?? "", stderr: error.stderr?.toString() ?? "", status: error.status ?? null, signal: error.signal ?? null, timed_out: error.code === "ERR_BOUNDED_TIMEOUT" || error.signal === "SIGKILL", error: error.code ?? error.message };
  }
};
const diagnostic = (result) => ({ ok: result.ok, status: result.status, signal: result.signal, timed_out: result.timed_out, stderr: result.stderr.slice(0, 2000), error: result.error ?? null });
const redactedDiagnostic = (result) => {
  const value = diagnostic(result);
  return { ...value, stderr: redactText(value.stderr) };
};
const output = async (file, args, options = {}) => {
  const result = await command(file, args, options);
  if (!result.ok) throw new Error(`command failed: ${file} ${args.join(" ")}: ${JSON.stringify(diagnostic(result))}`);
  return result.stdout;
};

const childPids = async (pid) => {
  const result = await command(requireEvidenceTool("pgrep"), ["-P", String(pid)]);
  if (!result.ok && result.status !== 1) throw new Error(`command failed: pgrep -P ${pid}: ${JSON.stringify(diagnostic(result))}`);
  const children = result.stdout.split(/\s+/).filter(Boolean).map(Number);
  return (await Promise.all(children.map(async (child) => [child, ...(await childPids(child))]))).flat();
};
const allWebkitPids = async () => (await output(requireEvidenceTool("ps"), ["-axo", "pid=,comm="])).trim().split("\n").map((line) => line.trim().match(/^(\d+)\s+(.+)$/)).filter(Boolean).filter(([, , commandName]) => /WebKit\.(WebContent|Networking|GPU)/.test(commandName)).map(([, pid]) => Number(pid));
export const listWebkitPids = async () => await allWebkitPids();
export const validateRequiredCoverage = ({ appPid, daemonPid, webkitPids, observedPids }) => {
  if (!webkitPids.length) throw new Error("idle resource measurement blocked: newly owned WebKit process set is empty");
  const missing = [["tauri", appPid], ...webkitPids.map((pid) => ["webkit", pid]), ["connectd", daemonPid]].filter(([, pid]) => !Number.isInteger(pid) || pid <= 0 || !observedPids.includes(pid)).map(([role, pid]) => `${role}:${pid ?? "missing"}`);
  if (missing.length) throw new Error(`idle resource measurement blocked: required process coverage missing (${missing.join(", ")})`);
};
export const processIds = async (appPid, daemonPid, webkitPids = [], childPidLookup = childPids) => [...new Set([appPid, ...(await childPidLookup(appPid)), daemonPid, ...webkitPids].filter((pid) => Number.isInteger(pid) && pid > 0))];
const psSnapshot = async (pids) => {
  if (!pids.length) return [];
  return (await output(requireEvidenceTool("ps"), ["-o", "pid=,ppid=,rss=,%cpu=,lstart=,comm=", "-p", pids.join(",")])).trim().split("\n").filter(Boolean).map((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.{24})\s+(.+)$/);
    return match ? { pid: Number(match[1]), ppid: Number(match[2]), rss_bytes: Number(match[3]) * 1024, cpu_percent: Number(match[4]), process_start_identity: match[5].trim(), command: redactText(match[6].trim()) } : undefined;
  }).filter(Boolean);
};
export class ExecutableResolutionError extends Error {
  constructor({ pid, role, condition, diagnostic: commandDiagnostic, optional = false }) {
    super(`idle resource executable resolution failed: pid ${pid} role ${role} condition ${condition}`);
    this.name = optional ? "OptionalExecutableResolutionError" : "ExecutableResolutionError";
    this.pid = pid;
    this.role = role;
    this.condition = condition;
    this.required = !optional;
    this.resolver = "lsof";
    if (commandDiagnostic !== undefined) this.diagnostic = commandDiagnostic;
  }
}

export class OptionalExecutableResolutionError extends ExecutableResolutionError {
  constructor(options) { super({ ...options, optional: true }); }
}

const executablePathForPid = async (pid, { role = "unknown" } = {}) => {
  const result = await command(requireEvidenceTool("lsof"), ["-p", String(pid), "-a", "-d", "txt", "-Fn"]);
  const processGone = !result.ok && result.status === 1 && result.signal === null && !result.timed_out && result.stdout === "" && result.stderr === "";
  if (!result.ok) {
    if (processGone) return { path: undefined, condition: "process-disappeared", diagnostic: redactedDiagnostic(result) };
    throw new ExecutableResolutionError({ pid, role, condition: "lsof-command-failed", diagnostic: redactedDiagnostic(result) });
  }
  const text = result.stdout;
  const path = text.split("\n").find((line) => line.startsWith("n"))?.slice(1);
  if (!path?.startsWith("/")) throw new ExecutableResolutionError({ pid, role, condition: "no-absolute-executable-record" });
  return { path, condition: undefined };
};
export const resolveExecutableSha256 = async (pid, { required = true, role = "unknown" } = {}) => {
  try {
    const { path, condition, diagnostic: commandDiagnostic } = await executablePathForPid(pid, { role });
    if (!path) throw new ExecutableResolutionError({ pid, role, condition, diagnostic: commandDiagnostic });
    try {
      return createHash("sha256").update(readFileSync(path)).digest("hex");
    } catch {
      throw new ExecutableResolutionError({ pid, role, condition: "executable-read-failed" });
    }
  } catch (error) {
    if (error instanceof EvidenceToolMissingError) throw error;
    if (!(error instanceof ExecutableResolutionError)) throw new ExecutableResolutionError({ pid, role, condition: "resolution-failed", optional: !required });
    if (required || error instanceof OptionalExecutableResolutionError) throw error;
    throw new OptionalExecutableResolutionError({ pid: error.pid, role: error.role, condition: error.condition, diagnostic: error.diagnostic });
  }
};
export const executableHashes = async (pids, requiredPids = [], roles = {}) => {
  const required = new Set(requiredPids);
  return Object.fromEntries(await Promise.all(pids.map(async (pid) => [pid, await resolveExecutableSha256(pid, { required: required.has(pid), role: roles[pid] ?? (required.has(pid) ? "required" : "webkit") })])));
};
const publicProcesses = (processes) => processes.map(({ pid, ppid, rss_bytes, cpu_percent, process_start_identity, executable_sha256 }) => ({ pid, ppid, rss_bytes, cpu_percent, process_start_identity, executable_sha256 }));
const completeExecutableDigests = (samples) => samples.every((sample) => /^[0-9a-f]{64}$/i.test(sample.executable_sha256 ?? ""));
const roleMap = (pids, processes, appPid, daemonPid) => Object.fromEntries(pids.map((pid) => {
  const commandName = processes.find((process) => process.pid === pid)?.command ?? "";
  const role = pid === appPid ? "tauri" : pid === daemonPid ? "connectd" : /WebKit\.GPU/.test(commandName) ? "webkit-gpu" : /WebKit\.Networking/.test(commandName) ? "webkit-networking" : /WebKit\.WebContent/.test(commandName) ? "webkit-webcontent" : "webkit";
  return [pid, role];
}));
const launchLabel = () => process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL ?? "com.enclavis.connect.connectd";
const daemonPidFromLaunchd = async (label = launchLabel()) => Number((await output(requireEvidenceTool("launchctl"), ["print", `gui/${process.getuid?.() ?? ""}/${label}`])).match(/\bpid = (\d+)\b/)?.[1] ?? 0) || undefined;
export const parseNetworkConnection = (line) => ({ pid: Number(line.trim().match(/^\S+\s+(\d+)\s+/)?.[1] ?? 0), loopback: /127\.0\.0\.1|\[?::1\]?/.test(line), listening: /\(LISTEN\)/.test(line) });
export const isAllowedLoopbackListener = (observation, daemonPid) => observation.loopback && observation.listening && observation.pid === daemonPid;
export const networkConnections = async (pids, daemonPid) => {
  if (!pids.length) return { available: true, count: 0, lines: [] };
  const result = await command(requireEvidenceTool("lsof"), ["-nP", "-a", "-p", pids.join(","), "-i"]);
  const lines = result.stdout.split("\n").filter((line) => line && !/^COMMAND\s/.test(line));
  const observations = lines.map(parseNetworkConnection);
  const allowed = observations.filter((observation) => isAllowedLoopbackListener(observation, daemonPid));
  const unexpected = observations.filter((observation) => !isAllowedLoopbackListener(observation, daemonPid));
  return { available: result.ok, count: unexpected.length, observed_count: lines.length, allowed_loopback_count: allowed.length, connections: lines.map(redactText), observations, command: redactedDiagnostic(result) };
};
export const fileActivity = (before, after) => {
  if (!before.available || !after.available) return { available: false, count: 0, reason: "proc_pid_rusage unavailable", before: before.error ?? null, after: after.error ?? null };
  validateMeasurementWindow(before, after);
  const diskReadBytes = after.samples.reduce((sum, sample) => sum + Math.max(0, sample.disk_read_bytes - before.by_pid[sample.pid].disk_read_bytes), 0);
  const diskWriteBytes = after.samples.reduce((sum, sample) => sum + Math.max(0, sample.disk_write_bytes - before.by_pid[sample.pid].disk_write_bytes), 0);
  return { available: true, count: diskReadBytes + diskWriteBytes > 0 ? 1 : 0, disk_read_bytes: diskReadBytes, disk_write_bytes: diskWriteBytes, samples: after.samples.map(({ pid, disk_read_bytes, disk_write_bytes }) => ({ pid, disk_read_bytes, disk_write_bytes })) };
};
export const validateMeasurementWindow = (before, after) => {
  const beforePids = new Set(before.samples.map((sample) => sample.pid));
  const afterPids = new Set(after.samples.map((sample) => sample.pid));
  if (beforePids.size !== afterPids.size || [...beforePids].some((pid) => !afterPids.has(pid))) throw new Error("idle resource measurement process set changed during the measured window");
  for (const sample of after.samples) {
    const prior = before.samples.find((entry) => entry.pid === sample.pid) ?? before.by_pid?.[sample.pid];
    if (!prior || prior.process_start_identity !== sample.process_start_identity) throw new Error(`idle resource measurement process identity changed for pid ${sample.pid}`);
    if (!/^[0-9a-f]{64}$/i.test(prior.executable_sha256 ?? "") || !/^[0-9a-f]{64}$/i.test(sample.executable_sha256 ?? "")) throw new Error(`idle resource measurement executable digest missing for pid ${sample.pid}`);
    if (prior.executable_sha256 !== sample.executable_sha256) throw new Error(`idle resource measurement process identity changed for pid ${sample.pid}`);
  }
};
export const resourceDeltas = (before, after) => {
  const byPid = Object.fromEntries(before.samples.map((sample) => [sample.pid, sample]));
  return after.samples.map((sample) => ({ pid: sample.pid, process_start_identity_before: byPid[sample.pid]?.process_start_identity ?? null, process_start_identity_after: sample.process_start_identity ?? null, executable_sha256_before: byPid[sample.pid]?.executable_sha256 ?? null, executable_sha256_after: sample.executable_sha256 ?? null, disk_read_bytes_before: byPid[sample.pid]?.disk_read_bytes ?? null, disk_read_bytes_after: sample.disk_read_bytes, disk_read_bytes_delta: byPid[sample.pid] ? sample.disk_read_bytes - byPid[sample.pid].disk_read_bytes : null, disk_write_bytes_before: byPid[sample.pid]?.disk_write_bytes ?? null, disk_write_bytes_after: sample.disk_write_bytes, disk_write_bytes_delta: byPid[sample.pid] ? sample.disk_write_bytes - byPid[sample.pid].disk_write_bytes : null }));
};
export const nonGrowingQuiescenceSnapshot = (before, after) => {
  if (before.length !== after.length) return false;
  const prior = Object.fromEntries(before.map((sample) => [sample.pid, sample]));
  return after.every((sample) => prior[sample.pid] && prior[sample.pid].process_start_identity === sample.process_start_identity && prior[sample.pid].disk_read_bytes === sample.disk_read_bytes && prior[sample.pid].disk_write_bytes === sample.disk_write_bytes && sample.phys_footprint_bytes <= prior[sample.pid].phys_footprint_bytes);
};
export const sameProcessSnapshot = (before, after) => {
  if (before.length !== after.length) return false;
  if (!completeExecutableDigests(before) || !completeExecutableDigests(after)) return false;
  const prior = Object.fromEntries(before.map((sample) => [sample.pid, sample]));
  return after.every((sample) => prior[sample.pid]?.process_start_identity === sample.process_start_identity && prior[sample.pid]?.executable_sha256 === sample.executable_sha256);
};
export class IdleResourceBudgetError extends Error {
  constructor(report) {
    const violations = report.violations ?? {};
    super(`idle resource budget exceeded: ${JSON.stringify({ process_count: report.process_count ?? 0, total_rss_bytes: report.total_rss_bytes ?? 0, total_phys_footprint_bytes: report.footprint?.total_phys_footprint_bytes ?? report.total_phys_footprint_bytes ?? 0, max_total_footprint_bytes: profile.budgets.max_total_footprint_bytes, cpu_percent_sum_sample: report.cpu_percent_sum_sample ?? 0, network_connections: report.network?.count ?? 0, file_activity_events: report.file_activity?.count ?? 0, violations })}`);
    this.name = "IdleResourceBudgetError";
    this.report = report;
  }
}
export class IdleResourceQuiescenceError extends Error {
  constructor(report) {
    const summary = { outcome: report.settling.outcome, timeout_ms: report.settling.timeout_ms, quiescence_ms: report.settling.quiescence_ms, poll_ms: report.settling.poll_ms, snapshot_count: report.settling.snapshots.length, longest_stable_streak_ms: report.settling.longest_stable_streak_ms, readiness: report.settling.readiness };
    super(`idle resource quiescence not reached: ${JSON.stringify(summary)}`);
    this.name = "IdleResourceQuiescenceError";
    this.report = report;
  }
}
const rusageHelper = async () => {
  const source = new URL("./process-rusage.c", import.meta.url).pathname;
  const directory = mkdtempSync(join(tmpdir(), "enclavis-rusage-"));
  const binary = join(directory, "process-rusage");
  const result = await command("clang", ["-O2", source, "-o", binary]);
  if (!result.ok) return { available: false, error: redactedDiagnostic(result) };
  return { available: true, binary };
};
export const validateRusageSamples = (samples) => {
  for (const sample of samples) {
    if (!Number.isInteger(sample.phys_footprint_bytes) || sample.phys_footprint_bytes <= 0 || sample.phys_footprint_bytes > maxPlausibleFootprintBytes) {
      throw new Error(`idle resource measurement blocked: implausible phys_footprint_bytes for pid ${sample.pid}: ${sample.phys_footprint_bytes}`);
    }
  }
};
export const rusageSnapshot = async (pids, helper) => {
  if (!helper.available || !pids.length) return { available: false, samples: [], by_pid: {}, error: helper.error ?? "no process ids" };
  const result = await command(helper.binary, pids.map(String));
  if (!result.ok) return { available: false, samples: [], by_pid: {}, error: diagnostic(result) };
  try {
    const samples = result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse);
    validateRusageSamples(samples);
    const samplePids = new Set(samples.map((sample) => sample.pid));
    return { available: samplePids.size === pids.length && samplePids.size === samples.length && pids.every((pid) => samplePids.has(pid)), samples, by_pid: Object.fromEntries(samples.map((sample) => [sample.pid, sample])) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("idle resource measurement blocked: implausible phys_footprint_bytes")) throw error;
    return { available: false, samples: [], by_pid: {}, error: { parse: error.message, stdout: result.stdout.slice(0, 2000) } };
  }
};

export const loadResourceProfile = () => profile;
const budgetViolations = ({ processCount, totalRss, footprint, cpuSum, network, files }) => ({
  process_count: processCount > profile.budgets.max_process_count,
  total_rss_bytes: totalRss > profile.budgets.max_total_rss_bytes,
  total_phys_footprint_bytes: footprint > profile.budgets.max_total_footprint_bytes,
  cpu_percent_sum_sample: cpuSum > profile.budgets.max_cpu_percent_sum,
  network_connections: !network.available || network.count > profile.budgets.max_network_connections,
  file_activity_events: !files.available || files.count > profile.budgets.max_file_activity_events,
});
const hasViolations = (violations) => Object.values(violations).some(Boolean);
export const measureIdleResources = async ({ appPid, daemonPid, daemonLaunchLabel, webkitBaselinePids = [], durationMs = profile.idle_window_ms ?? 5000, settleTimeoutMs = 15_000, settlePollMs = 100, quiescenceMs = 5_000, adapters = {} }) => {
  daemonPid ??= await daemonPidFromLaunchd(daemonLaunchLabel);
  const listOwnedWebkitPids = async () => (await (adapters.listWebkitPids ?? allWebkitPids)()).filter((pid) => !webkitBaselinePids.includes(pid));
  const ids = adapters.processIds ?? processIds;
  const helper = adapters.helper ?? await rusageHelper();
  const sample = adapters.sample ?? (async (samplePids) => {
    const processes = await psSnapshot(samplePids);
    const rusage = await rusageSnapshot(samplePids, helper);
    const starts = Object.fromEntries(processes.map((process) => [process.pid, process.process_start_identity]));
    const hashes = await executableHashes(samplePids, [appPid, daemonPid], roleMap(samplePids, processes, appPid, daemonPid));
    const samples = rusage.samples.map((entry) => ({ ...entry, process_start_identity: starts[entry.pid] ?? null }));
    const observedProcesses = processes.map((process) => ({ ...process, executable_sha256: hashes[process.pid] }));
    const observedSamples = samples.map((sample) => ({ ...sample, executable_sha256: hashes[sample.pid] }));
    return { processes: observedProcesses, rusage: { ...rusage, samples: observedSamples, by_pid: Object.fromEntries(observedSamples.map((entry) => [entry.pid, entry])) } };
  });
  const sleep = adapters.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const monotonicNow = adapters.now ?? (() => performance.now());
  const settling = [];
  const settleStartedAt = monotonicNow();
  let previous;
  let baseline;
  let stableStartedAt;
  let observedQuiescenceMs;
  let longestStableStreakMs = 0;
  let currentPids = [];
  let webkitPids = [];
  const readinessPids = new Set([appPid, daemonPid]);
  const readinessSamples = (snapshot) => snapshot.rusage.samples.filter(({ pid }) => readinessPids.has(pid));
  const readiness = { pids: [...readinessPids], roles: { [appPid]: "tauri", [daemonPid]: "connectd" } };
  while (monotonicNow() - settleStartedAt < settleTimeoutMs) {
    webkitPids = await listOwnedWebkitPids();
    if (!webkitPids.length) {
      previous = undefined;
      stableStartedAt = undefined;
      await sleep(settlePollMs);
      continue;
    }
    currentPids = await ids(appPid, daemonPid, webkitPids);
    validateRequiredCoverage({ appPid, daemonPid, webkitPids, observedPids: currentPids });
    let current;
    try {
      current = await sample(currentPids);
    } catch (error) {
      if (!(error instanceof OptionalExecutableResolutionError)) throw error;
      settling.push({ at: new Date().toISOString(), executable_resolution: { resolver: error.resolver, pid: error.pid, role: error.role, condition: error.condition } });
      previous = undefined;
      stableStartedAt = undefined;
      await sleep(settlePollMs);
      continue;
    }
    settling.push({ at: new Date().toISOString(), processes: publicProcesses(current.processes), rusage: { available: current.rusage.available, samples: current.rusage.samples } });
    const stable = current.rusage.available && previous?.rusage?.available && sameProcessSnapshot(previous.processes, current.processes) && completeExecutableDigests(previous.rusage.samples) && completeExecutableDigests(current.rusage.samples) && [...readinessPids].every((pid) => previous.rusage.samples.some((sample) => sample.pid === pid) && current.rusage.samples.some((sample) => sample.pid === pid)) && nonGrowingQuiescenceSnapshot(readinessSamples(previous), readinessSamples(current));
    if (stable) {
      stableStartedAt ??= monotonicNow();
      longestStableStreakMs = Math.max(longestStableStreakMs, monotonicNow() - stableStartedAt);
    } else stableStartedAt = undefined;
    if (stableStartedAt !== undefined && monotonicNow() - stableStartedAt >= quiescenceMs) { observedQuiescenceMs = monotonicNow() - stableStartedAt; baseline = current; break; }
    previous = current;
    await sleep(settlePollMs);
  }
  if (!baseline) {
    webkitPids = await listOwnedWebkitPids();
    currentPids = await ids(appPid, daemonPid, webkitPids);
    validateRequiredCoverage({ appPid, daemonPid, webkitPids, observedPids: currentPids });
    readiness.missing_pids = [...readinessPids].filter((pid) => !previous?.rusage?.samples.some((sample) => sample.pid === pid));
    throw new IdleResourceQuiescenceError({ schema: "C0IdleResourceMeasurementV1", window_ms: durationMs, actual_window_ms: 0, process_ids: currentPids, roles: roleMap(currentPids, previous?.processes ?? [], appPid, daemonPid), settling: { timeout_ms: settleTimeoutMs, poll_ms: settlePollMs, quiescence_ms: quiescenceMs, snapshots: settling, readiness, longest_stable_streak_ms: longestStableStreakMs, outcome: "quiescence_not_reached" }, quiescence: { outcome: "blocked" }, budget_pass: false });
  }
  const before = baseline.processes;
  const rusageBefore = baseline.rusage;
  const baselineFootprint = rusageBefore.samples.reduce((sum, entry) => sum + entry.phys_footprint_bytes, 0);
  const baselineViolations = budgetViolations({ processCount: before.length, totalRss: before.reduce((sum, entry) => sum + entry.rss_bytes, 0), footprint: baselineFootprint, cpuSum: before.reduce((sum, entry) => sum + entry.cpu_percent, 0), network: { available: true, count: 0 }, files: { available: true, count: 0 } });
  if (baselineViolations.total_phys_footprint_bytes) throw new IdleResourceBudgetError({ schema: "C0IdleResourceMeasurementV1", window_ms: durationMs, actual_window_ms: 0, process_count: before.length, total_phys_footprint_bytes: baselineFootprint, max_total_footprint_bytes: profile.budgets.max_total_footprint_bytes, settling: { timeout_ms: settleTimeoutMs, poll_ms: settlePollMs, quiescence_ms: quiescenceMs, snapshots: settling, readiness, longest_stable_streak_ms: longestStableStreakMs, outcome: "quiescent" }, quiescence: { baseline_processes: publicProcesses(before), baseline_rusage: rusageBefore, streak_ms: observedQuiescenceMs, outcome: "accepted" }, budget_pass: false, violations: baselineViolations });
  const windowStartedAt = Date.now();
  await sleep(durationMs);
  webkitPids = await listOwnedWebkitPids();
  const measuredPids = await ids(appPid, daemonPid, webkitPids);
  const measured = await sample(measuredPids);
  const after = measured.processes;
  const rusageAfter = measured.rusage;
  try { validateRequiredCoverage({ appPid, daemonPid, webkitPids, observedPids: after.map((entry) => entry.pid) }); } catch (error) { throw new Error(`${error.message}; sampler=${JSON.stringify({ before_rusage: rusageBefore.error ?? null, after_rusage: rusageAfter.error ?? null })}`); }
  if (!rusageBefore.available || !rusageAfter.available) throw new Error(`idle resource measurement blocked: proc_pid_rusage unavailable; before=${JSON.stringify(rusageBefore.error ?? null)} after=${JSON.stringify(rusageAfter.error ?? null)}`);
  validateMeasurementWindow(rusageBefore, rusageAfter);
  const totalRss = after.reduce((sum, entry) => sum + entry.rss_bytes, 0);
  const cpuSum = after.reduce((sum, entry) => sum + entry.cpu_percent, 0);
  const footprintReport = { available: true, total_phys_footprint_bytes: rusageAfter.samples.reduce((sum, entry) => sum + entry.phys_footprint_bytes, 0), samples: rusageAfter.samples.map(({ pid, phys_footprint_bytes }) => ({ pid, phys_footprint_bytes })) };
   const network = await (adapters.networkConnections ?? networkConnections)(measuredPids, daemonPid);
  const files = fileActivity(rusageBefore, rusageAfter);
  const report = {
     schema: "C0IdleResourceMeasurementV1",
       window_ms: durationMs,
      actual_window_ms: Date.now() - windowStartedAt,
      app_pid: appPid,
      daemon_pid: daemonPid,
      pids: measuredPids,
      webkit_child_pids: webkitPids,
      roles: roleMap(measuredPids, before, appPid, daemonPid),
        settling: { timeout_ms: settleTimeoutMs, poll_ms: settlePollMs, quiescence_ms: quiescenceMs, snapshots: settling, readiness, longest_stable_streak_ms: longestStableStreakMs, outcome: "quiescent" },
        quiescence: { baseline_processes: publicProcesses(before), baseline_rusage: rusageBefore, streak_ms: observedQuiescenceMs, outcome: "accepted" },
      process_count: after.length,
      before: publicProcesses(before),
      after: publicProcesses(after),
      per_pid_deltas: resourceDeltas(rusageBefore, rusageAfter),
    total_rss_bytes: totalRss,
    cpu_percent_sum_sample: cpuSum,
      cpu_samples: after.map(({ pid, cpu_percent }) => ({ pid, cpu_percent })),
    footprint: footprintReport,
      network: { available: network.available, count: network.count, observed_count: network.observed_count ?? 0, allowed_loopback_count: network.allowed_loopback_count ?? 0, connections: network.connections ?? [], observations: network.observations ?? [] },
    file_activity: files,
    budgets: profile.budgets,
      budget_pass: !hasViolations(budgetViolations({ processCount: after.length, totalRss, footprint: footprintReport.total_phys_footprint_bytes, cpuSum, network, files })),
     wakeups: { available: false, reason: "powermetrics requires privileged sampling and is not run by the unprivileged C0 journey" },
  };
    if (!report.budget_pass) throw new IdleResourceBudgetError({ ...report, violations: budgetViolations({ processCount: after.length, totalRss, footprint: footprintReport.total_phys_footprint_bytes, cpuSum, network, files }) });
  return report;
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const appPid = Number(process.argv[2]);
  if (!appPid) throw new Error("usage: node scripts/idle-resource-measure.mjs <tauri-pid> [daemon-pid]");
  console.log(JSON.stringify(await measureIdleResources({ appPid, daemonPid: Number(process.argv[3]) || undefined }), null, 2));
}
