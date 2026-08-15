import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const profilePath = new URL("../docs/live-proof/resource-profile-v1.json", import.meta.url).pathname;
const profile = JSON.parse(readFileSync(profilePath, "utf8"));

const command = (file, args, options = {}) => {
  try { return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, killSignal: "SIGKILL", ...options }); }
  catch { return ""; }
};

const childPids = (pid) => {
  const children = command("pgrep", ["-P", String(pid)]).split(/\s+/).filter(Boolean).map(Number);
  return children.flatMap((child) => [child, ...childPids(child)]);
};
const allWebkitPids = () => command("ps", ["-axo", "pid=,comm="]).trim().split("\n").map((line) => line.trim().match(/^(\d+)\s+(.+)$/)).filter(Boolean).filter(([, , commandName]) => /WebKit\.(WebContent|Networking|GPU)/.test(commandName)).map(([, pid]) => Number(pid));
export const listWebkitPids = () => allWebkitPids();
const processIds = (appPid, daemonPid, webkitPids = []) => [...new Set([appPid, ...childPids(appPid), daemonPid, ...webkitPids].filter((pid) => Number.isInteger(pid) && pid > 0))];
const psSnapshot = (pids) => {
  if (!pids.length) return [];
  return command("ps", ["-o", "pid=,ppid=,rss=,%cpu=,comm=", "-p", pids.join(",")]).trim().split("\n").filter(Boolean).map((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/);
    return match ? { pid: Number(match[1]), ppid: Number(match[2]), rss_bytes: Number(match[3]) * 1024, cpu_percent: Number(match[4]), command: match[5].trim() } : undefined;
  }).filter(Boolean);
};
const launchLabel = () => process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL ?? "com.enclavis.connect.connectd";
const daemonPidFromLaunchd = () => Number(command("launchctl", ["print", `gui/${process.getuid?.() ?? ""}/${launchLabel()}`]).match(/\bpid = (\d+)\b/)?.[1] ?? 0) || undefined;
const networkConnections = (pids) => {
  if (!pids.length) return { available: true, count: 0, lines: [] };
  const output = command("lsof", ["-nP", "-a", "-p", pids.join(","), "-i"]);
  const lines = output.split("\n").filter((line) => line && !/^COMMAND\s/.test(line));
  const localLoopback = lines.filter((line) => /127\.0\.0\.1|\[?::1\]?/.test(line));
  const unexpected = lines.filter((line) => !localLoopback.includes(line) && !/\(LISTEN\)/.test(line));
  return { available: Boolean(command("sh", ["-lc", "command -v lsof"])), count: unexpected.length, observed_count: lines.length, allowed_loopback_count: localLoopback.length, lines: lines.slice(0, 20) };
};
const fileActivity = (durationMs, pids) => {
  const output = command("fs_usage", ["-w", "-f", "filesys", "-t", String(Math.max(1, Math.ceil(durationMs / 1000)))], { timeout: durationMs + 3000 });
  const lines = output.split("\n").filter((line) => line && (pids.some((pid) => line.includes(String(pid))) || /connectd|enclavis-connect|WebKit/i.test(line)));
  return { available: Boolean(command("sh", ["-lc", "command -v fs_usage"])), count: lines.length, lines: lines.slice(0, 20) };
};
const footprint = (pids) => {
  const tool = command("sh", ["-lc", "command -v footprint"]);
  if (!tool.trim() || !pids.length) return { available: false, reason: "footprint command unavailable" };
  const values = pids.map((pid) => ({ pid, output: command("footprint", ["-p", String(pid)], { timeout: 3000 }).slice(0, 4000) })).filter((entry) => entry.output);
  const bytes = (value, unit) => Number(value) * ({ KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[unit] ?? 1);
  const parsed = values.map((entry) => ({ ...entry, phys_footprint_bytes: bytes(entry.output.match(/phys_footprint:\s+([\d.]+)\s+(KB|MB|GB)/)?.[1] ?? 0, entry.output.match(/phys_footprint:\s+[\d.]+\s+(KB|MB|GB)/)?.[1]) }));
  return { available: parsed.length > 0, total_phys_footprint_bytes: parsed.reduce((sum, entry) => sum + entry.phys_footprint_bytes, 0), values: parsed };
};

export const loadResourceProfile = () => profile;
export const measureIdleResources = async ({ appPid, daemonPid = daemonPidFromLaunchd(), webkitBaselinePids = [], durationMs = profile.idle_window_ms ?? 5000 }) => {
  const webkitPids = allWebkitPids().filter((pid) => !webkitBaselinePids.includes(pid));
  const pids = processIds(appPid, daemonPid, webkitPids);
  const before = psSnapshot(pids);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  const after = psSnapshot(processIds(appPid, daemonPid, webkitPids));
  const totalRss = after.reduce((sum, entry) => sum + entry.rss_bytes, 0);
  const cpuSum = after.reduce((sum, entry) => sum + entry.cpu_percent, 0);
  const measuredPids = processIds(appPid, daemonPid, webkitPids);
  const footprintReport = footprint(measuredPids);
  const network = networkConnections(measuredPids);
  const files = fileActivity(durationMs, measuredPids);
  const report = {
    schema: "C0IdleResourceMeasurementV1",
    window_ms: durationMs,
    pids: processIds(appPid, daemonPid, webkitPids),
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
    budget_pass: after.length <= profile.budgets.max_process_count && totalRss <= profile.budgets.max_total_rss_bytes && cpuSum <= profile.budgets.max_cpu_percent_sum && (!footprintReport.available || footprintReport.total_phys_footprint_bytes <= profile.budgets.max_total_footprint_bytes) && network.count <= profile.budgets.max_network_connections && (!files.available || files.count <= profile.budgets.max_file_activity_events),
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
