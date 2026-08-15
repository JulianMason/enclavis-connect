import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { runOwnedCommand } from "./bounded-io.mjs";

const profilePath = new URL("../docs/live-proof/resource-profile-v1.json", import.meta.url).pathname;
const profile = JSON.parse(readFileSync(profilePath, "utf8"));
const maxPlausibleFootprintBytes = 1 * 1024 ** 4;
const privateValues = [...new Set([process.env.HOME, process.env.USER, process.env.LOGNAME, userInfo().username].filter(Boolean))];
const redactText = (value) => privateValues.reduce((text, privateValue) => text.replaceAll(privateValue, "<private-redacted>"), value).replaceAll(/(?:^|[\s"'])\/(?:Users|private\/var|var\/folders|tmp)\S*/g, " <absolute-path-redacted>");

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
  const result = await command("pgrep", ["-P", String(pid)]);
  if (!result.ok && result.status !== 1) throw new Error(`command failed: pgrep -P ${pid}: ${JSON.stringify(diagnostic(result))}`);
  const children = result.stdout.split(/\s+/).filter(Boolean).map(Number);
  return (await Promise.all(children.map(async (child) => [child, ...(await childPids(child))]))).flat();
};
const allWebkitPids = async () => (await output("ps", ["-axo", "pid=,comm="])).trim().split("\n").map((line) => line.trim().match(/^(\d+)\s+(.+)$/)).filter(Boolean).filter(([, , commandName]) => /WebKit\.(WebContent|Networking|GPU)/.test(commandName)).map(([, pid]) => Number(pid));
export const listWebkitPids = async () => await allWebkitPids();
export const validateRequiredCoverage = ({ appPid, daemonPid, webkitPids, observedPids }) => {
  if (!webkitPids.length) throw new Error("idle resource measurement blocked: newly owned WebKit process set is empty");
  const missing = [["tauri", appPid], ...webkitPids.map((pid) => ["webkit", pid]), ["connectd", daemonPid]].filter(([, pid]) => !Number.isInteger(pid) || pid <= 0 || !observedPids.includes(pid)).map(([role, pid]) => `${role}:${pid ?? "missing"}`);
  if (missing.length) throw new Error(`idle resource measurement blocked: required process coverage missing (${missing.join(", ")})`);
};
export const processIds = async (appPid, daemonPid, webkitPids = [], childPidLookup = childPids) => [...new Set([appPid, ...(await childPidLookup(appPid)), daemonPid, ...webkitPids].filter((pid) => Number.isInteger(pid) && pid > 0))];
const psSnapshot = async (pids) => {
  if (!pids.length) return [];
  return (await output("ps", ["-o", "pid=,ppid=,rss=,%cpu=,comm=", "-p", pids.join(",")])).trim().split("\n").filter(Boolean).map((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/);
    return match ? { pid: Number(match[1]), ppid: Number(match[2]), rss_bytes: Number(match[3]) * 1024, cpu_percent: Number(match[4]), command: redactText(match[5].trim()) } : undefined;
  }).filter(Boolean);
};
const launchLabel = () => process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL ?? "com.enclavis.connect.connectd";
const daemonPidFromLaunchd = async () => Number((await output("launchctl", ["print", `gui/${process.getuid?.() ?? ""}/${launchLabel()}`])).match(/\bpid = (\d+)\b/)?.[1] ?? 0) || undefined;
const networkConnections = async (pids) => {
  if (!pids.length) return { available: true, count: 0, lines: [] };
  const result = await command("lsof", ["-nP", "-a", "-p", pids.join(","), "-i"]);
  const lines = result.stdout.split("\n").filter((line) => line && !/^COMMAND\s/.test(line));
  const localLoopback = lines.filter((line) => /127\.0\.0\.1|\[?::1\]?/.test(line));
  const unexpected = lines.filter((line) => !localLoopback.includes(line) && !/\(LISTEN\)/.test(line));
  return { available: result.ok, count: unexpected.length, observed_count: lines.length, allowed_loopback_count: localLoopback.length, lines: lines.slice(0, 20).map(redactText), command: redactedDiagnostic(result) };
};
export const fileActivity = (before, after) => {
  if (!before.available || !after.available) return { available: false, count: 0, reason: "proc_pid_rusage unavailable", before: before.error ?? null, after: after.error ?? null };
  const diskReadBytes = after.samples.reduce((sum, sample) => sum + Math.max(0, sample.disk_read_bytes - (before.by_pid[sample.pid]?.disk_read_bytes ?? sample.disk_read_bytes)), 0);
  const diskWriteBytes = after.samples.reduce((sum, sample) => sum + Math.max(0, sample.disk_write_bytes - (before.by_pid[sample.pid]?.disk_write_bytes ?? sample.disk_write_bytes)), 0);
  return { available: true, count: diskReadBytes + diskWriteBytes > 0 ? 1 : 0, disk_read_bytes: diskReadBytes, disk_write_bytes: diskWriteBytes, samples: after.samples.map(({ pid, disk_read_bytes, disk_write_bytes }) => ({ pid, disk_read_bytes, disk_write_bytes })) };
};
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
const rusageSnapshot = async (pids, helper) => {
  if (!helper.available || !pids.length) return { available: false, samples: [], by_pid: {}, error: helper.error ?? "no process ids" };
  const result = await command(helper.binary, pids.map(String));
  if (!result.ok) return { available: false, samples: [], by_pid: {}, error: diagnostic(result) };
  try {
    const samples = result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse);
    validateRusageSamples(samples);
    return { available: samples.length === pids.length, samples, by_pid: Object.fromEntries(samples.map((sample) => [sample.pid, sample])) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("idle resource measurement blocked: implausible phys_footprint_bytes")) throw error;
    return { available: false, samples: [], by_pid: {}, error: { parse: error.message, stdout: result.stdout.slice(0, 2000) } };
  }
};

export const loadResourceProfile = () => profile;
export const measureIdleResources = async ({ appPid, daemonPid, webkitBaselinePids = [], durationMs = profile.idle_window_ms ?? 5000 }) => {
  daemonPid ??= await daemonPidFromLaunchd();
  const webkitPids = (await allWebkitPids()).filter((pid) => !webkitBaselinePids.includes(pid));
  const pids = await processIds(appPid, daemonPid, webkitPids);
  validateRequiredCoverage({ appPid, daemonPid, webkitPids, observedPids: pids });
  const before = await psSnapshot(pids);
  const helper = await rusageHelper();
  const rusageBefore = await rusageSnapshot(pids, helper);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  const measuredPids = await processIds(appPid, daemonPid, webkitPids);
  const after = await psSnapshot(measuredPids);
  const rusageAfter = await rusageSnapshot(measuredPids, helper);
  try { validateRequiredCoverage({ appPid, daemonPid, webkitPids, observedPids: after.map((sample) => sample.pid) }); } catch (error) { throw new Error(`${error.message}; sampler=${JSON.stringify({ before_rusage: rusageBefore.error ?? null, after_rusage: rusageAfter.error ?? null })}`); }
  if (!rusageBefore.available || !rusageAfter.available) throw new Error(`idle resource measurement blocked: proc_pid_rusage unavailable; before=${JSON.stringify(rusageBefore.error ?? null)} after=${JSON.stringify(rusageAfter.error ?? null)}`);
  const totalRss = after.reduce((sum, entry) => sum + entry.rss_bytes, 0);
  const cpuSum = after.reduce((sum, entry) => sum + entry.cpu_percent, 0);
  const footprintReport = { available: true, total_phys_footprint_bytes: rusageAfter.samples.reduce((sum, entry) => sum + entry.phys_footprint_bytes, 0), samples: rusageAfter.samples.map(({ pid, phys_footprint_bytes }) => ({ pid, phys_footprint_bytes })) };
  const network = await networkConnections(measuredPids);
  const files = fileActivity(rusageBefore, rusageAfter);
  const report = {
     schema: "C0IdleResourceMeasurementV1",
     window_ms: durationMs,
     app_pid: appPid,
     daemon_pid: daemonPid,
     pids: await processIds(appPid, daemonPid, webkitPids),
    webkit_child_pids: webkitPids,
    process_count: after.length,
     before,
    after,
    total_rss_bytes: totalRss,
    cpu_percent_sum_sample: cpuSum,
    cpu_samples: after.map(({ pid, command, cpu_percent }) => ({ pid, command, cpu_percent })),
    footprint: footprintReport,
    network,
    file_activity: files,
    budgets: profile.budgets,
     budget_pass: after.length <= profile.budgets.max_process_count && totalRss <= profile.budgets.max_total_rss_bytes && cpuSum <= profile.budgets.max_cpu_percent_sum && footprintReport.available && footprintReport.total_phys_footprint_bytes <= profile.budgets.max_total_footprint_bytes && network.available && network.count <= profile.budgets.max_network_connections && files.available && files.count <= profile.budgets.max_file_activity_events,
     wakeups: { available: false, reason: "powermetrics requires privileged sampling and is not run by the unprivileged C0 journey" },
  };
  if (!report.budget_pass) throw new Error(`idle resource budget exceeded: ${JSON.stringify({ process_count: report.process_count, total_rss_bytes: report.total_rss_bytes, cpu_percent_sum_sample: report.cpu_percent_sum_sample, network_connections: network.count, file_activity_events: files.count })}`);
  return report;
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const appPid = Number(process.argv[2]);
  if (!appPid) throw new Error("usage: node scripts/idle-resource-measure.mjs <tauri-pid> [daemon-pid]");
  console.log(JSON.stringify(await measureIdleResources({ appPid, daemonPid: Number(process.argv[3]) || undefined }), null, 2));
}
