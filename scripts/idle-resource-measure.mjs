import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { runOwnedCommand } from "./bounded-io.mjs";
import { redactHostPaths } from "./host-path.mjs";
import { classifyOwnershipFacts, deriveOwnershipObservation, parseWebkitCommandBasename, parseWebkitServiceLabel, pidDomainCommandKind } from "./live-proof-ownership.mjs";

const profilePath = new URL("../docs/live-proof/resource-profile-v1.json", import.meta.url).pathname;
const profile = JSON.parse(readFileSync(profilePath, "utf8"));
const maxPlausibleFootprintBytes = 1 * 1024 ** 4;
const privateValues = [...new Set([process.env.HOME, process.env.USER, process.env.LOGNAME, userInfo().username].filter(Boolean))];
export const redactText = (value) => redactHostPaths(privateValues.reduce((text, privateValue) => text.replaceAll(privateValue, "<private-redacted>"), String(value)).slice(0, 2000));
export const evidenceToolPaths = Object.freeze({ lsof: "/usr/sbin/lsof", ps: "/bin/ps", pgrep: "/usr/bin/pgrep", launchctl: "/bin/launchctl", sqlite3: "/usr/bin/sqlite3", sample: "/usr/bin/sample", sw_vers: "/usr/bin/sw_vers" });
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
  if (!result.ok) throw new Error(`command failed: ${file} ${args.join(" ")}: ${JSON.stringify(redactedDiagnostic(result))}`);
  return result.stdout;
};

const childPids = async (pid) => {
  const result = await command(requireEvidenceTool("pgrep"), ["-P", String(pid)]);
  if (!result.ok && result.status !== 1) throw new Error(`command failed: pgrep -P ${pid}: ${JSON.stringify(diagnostic(result))}`);
  const children = result.stdout.split(/\s+/).filter(Boolean).map(Number);
  return (await Promise.all(children.map(async (child) => [child, ...(await childPids(child))]))).flat();
};
const processStartIdentitySource = new URL("./process-start-identity.c", import.meta.url).pathname;
const webkitServicePattern = /^\s*(\d+)\s+-\s+(com\.apple\.WebKit\.(WebContent|Networking|GPU)\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\s*$/;
export const parseLaunchctlWebkitServices = (text) => {
  const services = [];
  const lines = String(text).split(/\r?\n/);
  const serviceBlockStart = lines.findIndex((line) => /^\s*services = \{\s*$/.test(line));
  const serviceBlockEnd = serviceBlockStart < 0 ? -1 : lines.findIndex((line, index) => index > serviceBlockStart && /^\s*}\s*$/.test(line));
  if (serviceBlockStart >= 0 && serviceBlockEnd < 0) throw new Error("launchctl WebKit service block is incomplete");
  const candidateLines = serviceBlockStart < 0 ? lines : lines.slice(serviceBlockStart + 1, serviceBlockEnd);
  for (const line of candidateLines) {
    const match = line.match(webkitServicePattern);
    if (!match) {
      if (/^\s*0\s+(?:[-M D]+\s+)?com\.apple\.WebKit\.(?:WebContent|Networking|GPU)\s*$/.test(line)) continue;
      if (/WebKit\./.test(line)) throw new Error("launchctl WebKit service candidate is not an exact allowlisted row");
      continue;
    }
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const role = parseWebkitServiceLabel(match[2]).role;
    services.push({ pid, role, label: match[2] });
  }
  const byPid = new Map();
  for (const service of services) {
    const prior = byPid.get(service.pid);
    if (prior && prior.role !== service.role) throw new Error(`launchctl WebKit service parser ambiguity for pid ${service.pid}`);
    byPid.set(service.pid, service);
  }
  return [...byPid.values()].sort((left, right) => left.pid - right.pid || left.role.localeCompare(right.role));
};
export const parseWebkitCommandRole = (text) => {
  const lines = String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return undefined;
  const commandName = lines[0].split("/").at(-1);
  return commandName.match(/^(?:com\.apple\.)?WebKit\.(WebContent|Networking|GPU)$/)?.[1];
};
export const crossCheckWebkitService = (service, commandOutput) => {
  const observedRole = parseWebkitCommandRole(commandOutput);
  if (observedRole !== service.role) throw new WebkitAttributionError("ps_role_mismatch", { pid: service.pid, expected_role: service.role, observed_role: observedRole ?? "unrecognized" });
  return service;
};
export class WebkitAttributionError extends Error {
  constructor(code, details = {}) {
    super(`WebKit client-domain attribution unavailable: ${code}`);
    this.name = "WebkitAttributionError";
    this.code = code;
    this.details = Object.fromEntries(Object.entries(details).map(([key, value]) => [key, typeof value === "string" ? redactText(value) : value]));
  }
}
export const listClientWebkitServices = async (appPid) => {
  if (!Number.isInteger(appPid) || appPid <= 0) throw new WebkitAttributionError("invalid_app_pid", { app_pid: appPid });
  const launchctlResult = await command(requireEvidenceTool("launchctl"), ["print", `pid/${appPid}`]);
  if (!launchctlResult.ok) throw new WebkitAttributionError("launchctl_print_failed", { app_pid: appPid, diagnostic: redactedDiagnostic(launchctlResult) });
  let services;
  try { services = parseLaunchctlWebkitServices(launchctlResult.stdout); } catch (error) { throw new WebkitAttributionError("parser_ambiguity", { app_pid: appPid, error: error instanceof Error ? error.message : String(error) }); }
  if (!services.length) throw new WebkitAttributionError("parser_drift_or_empty_domain", { app_pid: appPid });
  const checked = [];
  for (const service of services) {
    const psResult = await command(requireEvidenceTool("ps"), ["-o", "comm=", "-p", String(service.pid)]);
    if (!psResult.ok) throw new WebkitAttributionError("ps_cross_check_failed", { pid: service.pid, role: service.role, diagnostic: redactedDiagnostic(psResult) });
    crossCheckWebkitService(service, psResult.stdout);
    checked.push(service);
  }
  return checked;
};
const captureClientWebkitServices = async (appPid) => {
  if (!Number.isInteger(appPid) || appPid <= 0) throw new WebkitAttributionError("invalid_app_pid", { app_pid: appPid });
  const launchctlResult = await command(requireEvidenceTool("launchctl"), ["print", `pid/${appPid}`]);
  if (!launchctlResult.ok) throw new WebkitAttributionError("launchctl_print_failed", { app_pid: appPid, diagnostic: redactedDiagnostic(launchctlResult) });
  let services;
  try { services = parseLaunchctlWebkitServices(launchctlResult.stdout); } catch (error) { throw new WebkitAttributionError("parser_ambiguity", { app_pid: appPid, error: error instanceof Error ? error.message : String(error) }); }
  if (!services.length) throw new WebkitAttributionError("parser_drift_or_empty_domain", { app_pid: appPid });
  const checked = [];
  for (const service of services) {
    const psResult = await command(requireEvidenceTool("ps"), ["-o", "comm=", "-p", String(service.pid)]);
    if (!psResult.ok) throw new WebkitAttributionError("ps_cross_check_failed", { pid: service.pid, role: service.role, diagnostic: redactedDiagnostic(psResult) });
    crossCheckWebkitService(service, psResult.stdout);
    checked.push(service);
  }
  return { services: checked, command_exit_status: 0 };
};
const startIdentityHelper = async () => {
  const directory = mkdtempSync(join(tmpdir(), "enclavis-process-identity-"));
  const binary = join(directory, "process-start-identity");
  const result = await command("clang", ["-O2", processStartIdentitySource, "-o", binary]);
  if (!result.ok) throw new WebkitAttributionError("process_identity_helper_unavailable", { diagnostic: redactedDiagnostic(result) });
  return binary;
};
const captureGlobalWebkit = async () => {
  const psResult = await command(requireEvidenceTool("ps"), ["-axo", "pid=,comm="]);
  if (!psResult.ok) throw new WebkitAttributionError("global_capture_failed", { diagnostic: redactedDiagnostic(psResult) });
  const candidates = [];
  for (const line of psResult.stdout.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)) {
    const match = line.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const commandBasename = match[2].split("/").at(-1);
    if (!commandBasename.includes("WebKit.")) continue;
    try { parseWebkitCommandBasename(commandBasename); } catch (error) { throw new WebkitAttributionError("global_process_candidate_unparseable", { pid, error: error instanceof Error ? error.message : String(error) }); }
    candidates.push({ pid, command_basename: commandBasename });
  }
  const helper = await startIdentityHelper();
  const identityResult = await command(helper, candidates.map(({ pid }) => String(pid)));
  if (!identityResult.ok) throw new WebkitAttributionError("global_process_identity_unavailable", { diagnostic: redactedDiagnostic(identityResult) });
  let identities;
  try { identities = identityResult.stdout.trim() ? identityResult.stdout.trim().split("\n").map(JSON.parse) : []; } catch (error) { throw new WebkitAttributionError("global_process_identity_unparseable", { error: error instanceof Error ? error.message : String(error) }); }
  const byPidIdentity = new Map(identities.map((entry) => [entry.pid, entry.process_start_identity]));
  const processes = candidates.map((candidate) => ({ ...candidate, process_start_identity: byPidIdentity.get(candidate.pid) }));
  if (processes.some((process) => !Number.isInteger(process.process_start_identity) || process.process_start_identity <= 0)) throw new WebkitAttributionError("global_process_identity_incomplete");
  return { processes: processes.sort((left, right) => left.pid - right.pid), command_exit_status: 0 };
};
export const listWebkitPids = async () => (await captureGlobalWebkit()).processes.map(({ pid }) => pid);
const macOsVersion = async () => {
  const product = await command(requireEvidenceTool("sw_vers"), ["-productVersion"]);
  const build = await command(requireEvidenceTool("sw_vers"), ["-buildVersion"]);
  if (!product.ok || !build.ok) throw new WebkitAttributionError("macos_version_unavailable");
  const productVersion = product.stdout.trim();
  const buildVersion = build.stdout.trim();
  if (!/^\d+(?:\.\d+){1,2}$/.test(productVersion) || !/^[A-Za-z0-9.()-]+$/.test(buildVersion)) throw new WebkitAttributionError("macos_version_unparseable");
  return { product_version: productVersion, build: buildVersion };
};
const syntheticGlobalObservation = (pids) => sortedPids(pids).map((pid) => ({ pid, command_basename: "WebKit.WebContent", process_start_identity: 1 }));
const syntheticServiceLabel = ({ pid, role }) => `com.apple.WebKit.${role}.${String(pid).padStart(8, "0")}-0000-0000-0000-000000000000`;
const globalCapture = async (adapters) => {
  if (adapters.captureGlobalWebkit) return await adapters.captureGlobalWebkit();
  if (adapters.listGlobalWebkitPids || adapters.listWebkitPids) return { processes: syntheticGlobalObservation(await (adapters.listGlobalWebkitPids ?? adapters.listWebkitPids)()), command_exit_status: 0, synthetic: true };
  return await captureGlobalWebkit();
};
const captureClient = async (appPid, adapters) => {
  if (adapters.captureClientWebkitServices) return await adapters.captureClientWebkitServices(appPid);
  if (adapters.listClientWebkitServices) return { services: await adapters.listClientWebkitServices(appPid), command_exit_status: 0 };
  return await captureClientWebkitServices(appPid);
};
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
export const roleMap = (pids, processes, appPid, daemonPid, membership = {}) => Object.fromEntries(pids.map((pid) => {
  const commandName = processes.find((process) => process.pid === pid)?.command ?? "";
  const service = (membership.owned_webkit_services ?? []).find((entry) => entry.pid === pid);
  const role = pid === appPid ? "tauri" : pid === daemonPid ? "connectd" : (membership.tauri_descendant_pids ?? []).includes(pid) ? "tauri-child" : service ? `webkit-${service.role.toLowerCase()}` : commandName.match(/WebKit\.(WebContent|Networking|GPU)/)?.[0]?.replace("WebKit.", "webkit-").toLowerCase();
  if (!role) throw new Error(`idle resource measurement role attribution unavailable for pid ${pid}`);
  return [pid, role];
}));
const launchLabel = () => process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL ?? "com.enclavis.connect.connectd";
const daemonPidFromLaunchd = async (label = launchLabel()) => Number((await output(requireEvidenceTool("launchctl"), ["print", `gui/${process.getuid?.() ?? ""}/${label}`])).match(/\bpid = (\d+)\b/)?.[1] ?? 0) || undefined;
export const parseNetworkConnection = (line) => {
  const canonical = String(line).match(/^pid=(\d+)\s+loopback=(true|false)\s+listening=(true|false)$/);
  if (canonical) return { pid: Number(canonical[1]), loopback: canonical[2] === "true", listening: canonical[3] === "true" };
  return { pid: Number(String(line).trim().match(/^\S+\s+(\d+)\s+/)?.[1] ?? 0), loopback: /127\.0\.0\.1|\[?::1\]?/.test(line), listening: /\(LISTEN\)/.test(line) };
};
export const isAllowedLoopbackListener = (observation, daemonPid) => observation.loopback && observation.listening && observation.pid === daemonPid;
export const networkConnections = async (pids, daemonPid) => {
  if (!pids.length) return { available: true, count: 0, lines: [] };
  const result = await command(requireEvidenceTool("lsof"), ["-nP", "-a", "-p", pids.join(","), "-i"]);
  const lines = result.stdout.split("\n").filter((line) => line && !/^COMMAND\s/.test(line));
  const observations = lines.map(parseNetworkConnection);
  const allowed = observations.filter((observation) => isAllowedLoopbackListener(observation, daemonPid));
  const unexpected = observations.filter((observation) => !isAllowedLoopbackListener(observation, daemonPid));
  return { available: result.ok, count: unexpected.length, observed_count: lines.length, allowed_loopback_count: allowed.length, connections: observations.map(({ pid, loopback, listening }) => `pid=${pid} loopback=${loopback} listening=${listening}`), observations };
};
export const fileActivity = (before, after) => {
  if (!before.available || !after.available) return { available: false, count: 0, reason: "proc_pid_rusage unavailable", before: before.error ?? null, after: after.error ?? null };
  validateMeasurementWindow(before, after);
  const diskReadBytes = after.samples.reduce((sum, sample) => sum + Math.max(0, sample.disk_read_bytes - before.by_pid[sample.pid].disk_read_bytes), 0);
  const diskWriteBytes = after.samples.reduce((sum, sample) => sum + Math.max(0, sample.disk_write_bytes - before.by_pid[sample.pid].disk_write_bytes), 0);
  return { available: true, count: diskReadBytes + diskWriteBytes > 0 ? 1 : 0, disk_read_bytes: diskReadBytes, disk_write_bytes: diskWriteBytes, samples: after.samples.map(({ pid, disk_read_bytes, disk_write_bytes }) => ({ pid, disk_read_bytes, disk_write_bytes })) };
};
export class MeasurementWindowError extends Error {
  constructor(violations) {
    super("idle resource measurement measured-window comparison failed");
    this.name = "MeasurementWindowError";
    this.violations = violations;
    this.code = violations[0]?.code ?? "process_set_changed";
    this.stage = "measured_window";
  }
}
export const validateMeasurementWindow = (before, after) => {
  const comparison = processSnapshotComparison(before.samples, after.samples);
  if (!comparison.stable) throw new MeasurementWindowError(comparison.violations);
  return comparison;
};
export const resourceDeltas = (before, after) => {
  const byPid = Object.fromEntries(before.samples.map((sample) => [sample.pid, sample]));
  return after.samples.map((sample) => ({ pid: sample.pid, process_start_identity_before: byPid[sample.pid]?.process_start_identity ?? null, process_start_identity_after: sample.process_start_identity ?? null, executable_sha256_before: byPid[sample.pid]?.executable_sha256 ?? null, executable_sha256_after: sample.executable_sha256 ?? null, disk_read_bytes_before: byPid[sample.pid]?.disk_read_bytes ?? null, disk_read_bytes_after: sample.disk_read_bytes, disk_read_bytes_delta: byPid[sample.pid] ? sample.disk_read_bytes - byPid[sample.pid].disk_read_bytes : null, disk_write_bytes_before: byPid[sample.pid]?.disk_write_bytes ?? null, disk_write_bytes_after: sample.disk_write_bytes, disk_write_bytes_delta: byPid[sample.pid] ? sample.disk_write_bytes - byPid[sample.pid].disk_write_bytes : null }));
};
const boundedViolationValue = (value) => {
  if (typeof value === "string") return redactText(value).slice(0, 128);
  if (Array.isArray(value)) return value.slice(0, 32).map(boundedViolationValue);
  return value;
};
const violation = (code, details = {}) => Object.fromEntries(Object.entries({ code, ...details }).map(([key, value]) => [key, boundedViolationValue(value)]));
const roleForPid = (pid, appPid, daemonPid, processes = [], membership = {}) => roleMap([pid], processes, appPid, daemonPid, membership)[pid];
const sortedPids = (pids) => [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))].sort((left, right) => left - right);
const membershipSamples = (pids, roles = {}) => sortedPids(pids).map((pid) => ({ pid, ...(roles[pid] ? { role: roles[pid] } : {}) }));
export const processSnapshotComparison = (before, after, { membershipCode = "process_set_changed", compareIdentity = true } = {}) => {
  const prior = Object.fromEntries(before.map((sample) => [sample.pid, sample]));
  const current = Object.fromEntries(after.map((sample) => [sample.pid, sample]));
  const pids = [...new Set([...before.map((sample) => sample.pid), ...after.map((sample) => sample.pid)])].sort((left, right) => left - right);
  const violations = [];
  if (before.length !== after.length || pids.some((pid) => !prior[pid] || !current[pid])) {
    for (const pid of pids.filter((value) => !prior[value] || !current[value])) violations.push(violation(membershipCode, { pid, field: "pid_set", before: Boolean(prior[pid]), after: Boolean(current[pid]) }));
  }
  if (!compareIdentity) {
    for (const pid of pids.filter((value) => prior[value] && current[value])) {
      if (prior[pid].role === undefined && current[pid].role === undefined) continue;
      if (prior[pid].role !== current[pid].role) violations.push(violation(membershipCode, { pid, field: "role", before: prior[pid].role ?? null, after: current[pid].role ?? null }));
    }
    return { stable: violations.length === 0, violations };
  }
  for (const pid of pids.filter((value) => prior[value] && current[value])) {
    const beforeSample = prior[pid];
    const afterSample = current[pid];
    if (beforeSample.process_start_identity !== afterSample.process_start_identity) violations.push(violation("process_start_identity_changed", { pid, field: "process_start_identity", before: beforeSample.process_start_identity ?? null, after: afterSample.process_start_identity ?? null }));
    const beforeDigestValid = /^[0-9a-f]{64}$/i.test(beforeSample.executable_sha256 ?? "");
    const afterDigestValid = /^[0-9a-f]{64}$/i.test(afterSample.executable_sha256 ?? "");
    if (!beforeDigestValid || !afterDigestValid) violations.push(violation("executable_sha256_missing", { pid, field: "executable_sha256", before: beforeSample.executable_sha256 ?? null, after: afterSample.executable_sha256 ?? null }));
    else if (beforeSample.executable_sha256 !== afterSample.executable_sha256) violations.push(violation("executable_sha256_changed", { pid, field: "executable_sha256", before: beforeSample.executable_sha256, after: afterSample.executable_sha256 }));
  }
  for (const sample of [...before, ...after]) {
    if (!/^[0-9a-f]{64}$/i.test(sample.executable_sha256 ?? "") && !pids.some((pid) => pid === sample.pid && prior[pid] && current[pid])) violations.push(violation("executable_sha256_missing", { pid: sample.pid, field: "executable_sha256", before: prior[sample.pid]?.executable_sha256 ?? null, after: current[sample.pid]?.executable_sha256 ?? null }));
  }
  return { stable: violations.length === 0, violations };
};
export const processMembershipComparison = (before, after, code = "process_set_changed") => processSnapshotComparison(membershipSamples(before), membershipSamples(after), { membershipCode: code, compareIdentity: false });
const nonGrowingSnapshotComparison = (before, after) => {
  const processComparison = processSnapshotComparison(before, after);
  const prior = Object.fromEntries(before.map((sample) => [sample.pid, sample]));
  const current = Object.fromEntries(after.map((sample) => [sample.pid, sample]));
  const pids = [...new Set([...before.map((sample) => sample.pid), ...after.map((sample) => sample.pid)])].sort((left, right) => left - right);
  const violations = [...processComparison.violations];
  for (const pid of pids.filter((value) => prior[value] && current[value])) {
    const beforeSample = prior[pid];
    const afterSample = current[pid];
    if (beforeSample.disk_read_bytes !== afterSample.disk_read_bytes) violations.push(violation("disk_read_bytes_changed", { pid, field: "disk_read_bytes", before: beforeSample.disk_read_bytes ?? null, after: afterSample.disk_read_bytes ?? null }));
    if (beforeSample.disk_write_bytes !== afterSample.disk_write_bytes) violations.push(violation("disk_write_bytes_changed", { pid, field: "disk_write_bytes", before: beforeSample.disk_write_bytes ?? null, after: afterSample.disk_write_bytes ?? null }));
    if (afterSample.phys_footprint_bytes > beforeSample.phys_footprint_bytes) violations.push(violation("phys_footprint_bytes_grew", { pid, field: "phys_footprint_bytes", before: beforeSample.phys_footprint_bytes ?? null, after: afterSample.phys_footprint_bytes ?? null }));
  }
  return { stable: violations.length === 0, violations };
};
export const nonGrowingQuiescenceSnapshot = (before, after) => nonGrowingSnapshotComparison(before, after).stable;
export const sameProcessSnapshot = (before, after) => processSnapshotComparison(before, after).stable;
export const evaluateQuiescenceTransition = ({ previous, current, readinessPids, appPid, daemonPid }) => {
  const violations = [];
  if (!previous) violations.push(violation("previous_snapshot_missing"));
  if (!current?.rusage?.available || (previous && !previous.rusage?.available)) violations.push(violation("rusage_unavailable", { field: "rusage.available", before: Boolean(previous?.rusage?.available), after: Boolean(current?.rusage?.available) }));
  if (previous && current) {
    const processComparison = processSnapshotComparison(previous.processes, current.processes);
    violations.push(...processComparison.violations.map((entry) => ({ ...entry, role: entry.pid === undefined ? undefined : roleForPid(entry.pid, appPid, daemonPid, current.processes, current.membership) })).filter((entry) => entry.role !== undefined || entry.pid === undefined));
    const previousReadiness = Object.fromEntries(previous.rusage.samples.map((sample) => [sample.pid, sample]));
    const currentReadiness = Object.fromEntries(current.rusage.samples.map((sample) => [sample.pid, sample]));
    for (const pid of readinessPids) {
      const beforePresent = Boolean(previousReadiness[pid]);
      const afterPresent = Boolean(currentReadiness[pid]);
      if (!beforePresent || !afterPresent) violations.push(violation("readiness_pid_missing", { role: pid === appPid ? "tauri" : pid === daemonPid ? "connectd" : "readiness", pid, field: "rusage.samples", before: beforePresent, after: afterPresent }));
    }
    const quiescenceComparison = nonGrowingSnapshotComparison([...readinessPids].map((pid) => previousReadiness[pid]).filter(Boolean), [...readinessPids].map((pid) => currentReadiness[pid]).filter(Boolean));
    violations.push(...quiescenceComparison.violations.map((entry) => ({ ...entry, role: entry.pid === undefined ? undefined : pidRole(entry.pid, appPid, daemonPid) })).filter((entry) => entry.role !== undefined || entry.pid === undefined));
  }
  return { stable: violations.length === 0, violations };
};
const pidRole = (pid, appPid, daemonPid) => pid === appPid ? "tauri" : pid === daemonPid ? "connectd" : "readiness";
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
  if (!result.ok) return { available: false, samples: [], by_pid: {}, error: redactedDiagnostic(result) };
  try {
    const samples = result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse);
    validateRusageSamples(samples);
    const samplePids = new Set(samples.map((sample) => sample.pid));
    return { available: samplePids.size === pids.length && samplePids.size === samples.length && pids.every((pid) => samplePids.has(pid)), samples, by_pid: Object.fromEntries(samples.map((sample) => [sample.pid, sample])) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("idle resource measurement blocked: implausible phys_footprint_bytes")) throw error;
    return { available: false, samples: [], by_pid: {}, error: { parse: redactText(error.message), stdout: redactText(result.stdout) } };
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
const membershipEndpoint = (membership) => ({ observation: membership.observation, global_before: sortedPids(membership.global_before), global_after: sortedPids(membership.global_after), owned_webkit_services: membership.owned_webkit_services.map((service) => ({ pid: service.pid, role: service.role })), tauri_descendant_pids: sortedPids(membership.tauri_descendant_pids), foreign_webkit_pids: sortedPids(membership.foreign_webkit_pids), capture_comparison: membership.capture_comparison });
const globalRowsWithRoles = (membership) => membership?.observation?.global_after?.map((row) => ({ ...row, role: parseWebkitCommandBasename(row.command_basename) })) ?? [];
const ownedMembershipPids = (membership, appPid, daemonPid) => sortedPids([appPid, daemonPid, ...membership.tauri_descendant_pids, ...membership.owned_webkit_services.map(({ pid }) => pid)]);
const membershipViolations = (before, after, appPid, daemonPid) => ({
  owned: processMembershipComparison(ownedMembershipPids(before, appPid, daemonPid), ownedMembershipPids(after, appPid, daemonPid)),
  foreign: processMembershipComparison(before.foreign_webkit_pids, after.foreign_webkit_pids, "foreign_webkit_process_set_changed"),
});
const emptyComparison = (stable = false, violations = []) => ({ stable, violations });
const initialMeasurementReport = ({ appPid, daemonPid, durationMs, settleTimeoutMs, settlePollMs, quiescenceMs }) => ({ schema: "C0IdleResourceMeasurementV2", window_ms: durationMs, actual_window_ms: 0, app_pid: appPid, ...(Number.isInteger(daemonPid) && daemonPid > 0 ? { daemon_pid: daemonPid } : {}), pids: [], owned_webkit_pids: [], tauri_descendant_pids: [], roles: {}, settling: { timeout_ms: settleTimeoutMs, poll_ms: settlePollMs, quiescence_ms: quiescenceMs, snapshots: [], readiness: { pids: [appPid, daemonPid].filter((pid) => Number.isInteger(pid) && pid > 0), roles: { ...(Number.isInteger(appPid) && appPid > 0 ? { [appPid]: "tauri" } : {}), ...(Number.isInteger(daemonPid) && daemonPid > 0 ? { [daemonPid]: "connectd" } : {}) } }, longest_stable_streak_ms: 0, outcome: "blocked" }, process_attribution: { method: "launchd_pid_domain", status: "unavailable", before: null, after: null, owned_comparison: emptyComparison(), foreign_comparison: emptyComparison(), outcome: "environment_blocked" }, window_comparison: emptyComparison() });
const measurementViolationList = (values) => values.flat().filter(Boolean).sort((left, right) => (left.pid ?? Number.MAX_SAFE_INTEGER) - (right.pid ?? Number.MAX_SAFE_INTEGER) || String(left.code).localeCompare(String(right.code)) || String(left.field ?? "").localeCompare(String(right.field ?? "")));
const diagnosticForReport = ({ report, verdict, stage, code, message, violations }) => ({ schema: "C0IdleResourceDiagnosticV2", stage, classification: verdict === "fail" ? "product_failure" : "environment_blocked", code, message, window_ms: report.window_ms, actual_window_ms: report.actual_window_ms ?? 0, ...(Number.isInteger(report.app_pid) && report.app_pid > 0 ? { app_pid: report.app_pid } : {}), ...(Number.isInteger(report.daemon_pid) && report.daemon_pid > 0 ? { daemon_pid: report.daemon_pid } : {}), ...(Array.isArray(report.pids) ? { pids: report.pids } : {}), ...(Array.isArray(report.before) ? { before: report.before } : {}), ...(Array.isArray(report.after) ? { after: report.after } : {}), ...(report.roles ? { roles: report.roles } : {}), ...(report.footprint ? { footprint: report.footprint } : {}), ...(Number.isInteger(report.total_phys_footprint_bytes) ? { total_phys_footprint_bytes: report.total_phys_footprint_bytes } : {}), ...(Number.isInteger(report.max_total_footprint_bytes) ? { max_total_footprint_bytes: report.max_total_footprint_bytes } : {}), violations, settling: report.settling, process_attribution: report.process_attribution, window_comparison: report.window_comparison ?? { stable: false, violations } });
export class IdleResourceMeasurementError extends Error {
  constructor({ verdict, stage, code, violations, report }) {
    const orderedViolations = measurementViolationList([violations]);
    const message = `idle resource measurement ${verdict === "fail" ? "failed" : "blocked"}: ${JSON.stringify({ stage, violations: orderedViolations })}`;
    super(message);
    this.name = "IdleResourceMeasurementError";
    this.verdict = verdict;
    this.stage = stage;
    this.code = code;
    this.violations = orderedViolations;
    this.report = report;
    this.diagnostic = diagnosticForReport({ report, verdict, stage, code, message, violations: orderedViolations });
  }
}
export class IdleResourceBudgetError extends IdleResourceMeasurementError {
  constructor(report, stage = "measured_window") {
    const violations = Object.entries(report.violations ?? {}).filter(([, failed]) => failed).map(([field]) => violation("resource_budget_exceeded", { field, before: false, after: true }));
    super({ verdict: "fail", stage, code: "resource_budget_exceeded", violations, report });
    this.name = "IdleResourceBudgetError";
  }
}
export class IdleResourceQuiescenceError extends IdleResourceMeasurementError {
  constructor(report, { verdict = "blocked", code = "quiescence_not_reached", violations = [] } = {}) {
    super({ verdict, stage: "settling", code, violations: violations.length ? violations : [violation(code)], report });
    this.name = "IdleResourceQuiescenceError";
  }
}
const measurementMembership = async (appPid, adapters) => {
  const listDescendants = adapters.tauriDescendantPids ?? childPids;
  let globalBeforeCapture;
  try { globalBeforeCapture = await globalCapture(adapters); } catch (error) { throw error instanceof WebkitAttributionError ? error : new WebkitAttributionError("global_capture_before_failed", { error: error instanceof Error ? error.message : String(error) }); }
  let clientObservation;
  let attributionError;
  try { clientObservation = await captureClient(appPid, adapters); } catch (error) {
    attributionError = error instanceof WebkitAttributionError ? error : new WebkitAttributionError("client_domain_lookup_failed", { error: error instanceof Error ? error.message : String(error) });
    clientObservation = { services: [], command_exit_status: null };
  }
  const services = clientObservation?.services ?? [];
  if (!attributionError && (!Array.isArray(services) || services.some((service) => !service || !Number.isInteger(service.pid) || service.pid <= 0 || !["WebContent", "Networking", "GPU"].includes(service.role)))) {
    attributionError = new WebkitAttributionError("client_domain_shape_invalid");
    clientObservation = { services: [], command_exit_status: null };
  }
  let tauri_descendant_pids;
  let descendantError;
  try { tauri_descendant_pids = sortedPids(await listDescendants(appPid)); } catch (error) {
    descendantError = error instanceof WebkitAttributionError ? error : new WebkitAttributionError("tauri_descendant_lookup_failed", { error: error instanceof Error ? error.message : String(error) });
    tauri_descendant_pids = [];
  }
  let globalAfterCapture;
  try { globalAfterCapture = await globalCapture(adapters); } catch (error) { throw error instanceof WebkitAttributionError ? error : new WebkitAttributionError("global_capture_after_failed", { error: error instanceof Error ? error.message : String(error) }); }
  let macos;
  try {
    const versionAdapter = adapters.macOsVersion ?? adapters.macosVersion;
    macos = versionAdapter ? await versionAdapter() : (adapters.listGlobalWebkitPids || adapters.listWebkitPids || adapters.listClientWebkitServices || adapters.captureGlobalWebkit || adapters.captureClientWebkitServices ? { product_version: "14.0", build: "test" } : await macOsVersion());
  } catch (error) { throw error instanceof WebkitAttributionError ? error : new WebkitAttributionError("macos_version_unavailable", { error: error instanceof Error ? error.message : String(error) }); }
  const serviceRoles = new Map(services.map((service) => [service.pid, service.role]));
  const roleAdjustedGlobal = (capture) => capture.processes.map((process) => capture.synthetic && serviceRoles.has(process.pid) ? { ...process, command_basename: `WebKit.${serviceRoles.get(process.pid)}` } : process);
  const observation = { capture_id: randomUUID(), captured_at: new Date().toISOString(), app_pid: appPid, command_kind: pidDomainCommandKind, command_exit_status: clientObservation?.command_exit_status ?? null, service_rows: services.map((service) => ({ pid: service.pid, label: service.label ?? syntheticServiceLabel(service) })), global_before: roleAdjustedGlobal(globalBeforeCapture), global_after: roleAdjustedGlobal(globalAfterCapture), macos };
  let derived;
  try { derived = deriveOwnershipObservation({ ...observation, command_exit_status: observation.command_exit_status ?? 0 }); } catch (error) {
    const invalidError = new WebkitAttributionError("observation_unparseable", { error: error instanceof Error ? error.message : String(error) });
    invalidError.membership = { observation: { ...observation, command_exit_status: null }, global_before: sortedPids(globalBeforeCapture.processes?.map(({ pid }) => pid) ?? []), global_after: sortedPids(globalAfterCapture.processes?.map(({ pid }) => pid) ?? []), owned_webkit_services: [], tauri_descendant_pids, foreign_webkit_pids: [], capture_comparison: { stable: false, violations: [] }, owned_details: [] };
    throw invalidError;
  }
  const membership = { ...derived, observation: { ...observation, service_rows: observation.service_rows, command_exit_status: observation.command_exit_status }, tauri_descendant_pids };
  const capture_comparison = membership.capture_comparison;
  if (!attributionError && !membership.owned_webkit_services.length) attributionError = new WebkitAttributionError("parser_drift_or_empty_domain");
  if (attributionError) { attributionError.membership = membership; throw attributionError; }
  if (descendantError) { descendantError.membership = membership; throw descendantError; }
  if (!capture_comparison.stable) {
    const error = new WebkitAttributionError("global_capture_changed", { violations: capture_comparison.violations });
    error.membership = membership;
    throw error;
  }
  const missingOwned = membership.owned_webkit_services.map(({ pid }) => pid).filter((pid) => !membership.global_after.includes(pid));
  if (missingOwned.length) {
    const error = new WebkitAttributionError("owned_pid_missing_from_global_set", { pids: missingOwned });
    error.membership = membership;
    throw error;
  }
  return membership;
};
const buildSettlingReport = ({ appPid, daemonPid, durationMs, settleTimeoutMs, settlePollMs, quiescenceMs, settling, readiness, longestStableStreakMs, current, baseline, observedQuiescenceMs, membership }) => {
  const report = initialMeasurementReport({ appPid, daemonPid, durationMs, settleTimeoutMs, settlePollMs, quiescenceMs });
  report.settling = { timeout_ms: settleTimeoutMs, poll_ms: settlePollMs, quiescence_ms: quiescenceMs, snapshots: settling, readiness, longest_stable_streak_ms: longestStableStreakMs, outcome: baseline ? "quiescent" : "quiescence_not_reached" };
  if (baseline) {
    report.app_pid = appPid;
    report.daemon_pid = daemonPid;
    report.pids = ownedMembershipPids(membership ?? baseline.membership, appPid, daemonPid);
    report.owned_webkit_pids = (membership ?? baseline.membership).owned_webkit_services.map(({ pid }) => pid);
    report.tauri_descendant_pids = (membership ?? baseline.membership).tauri_descendant_pids;
    report.roles = roleMap(report.pids, baseline.processes, appPid, daemonPid, membership ?? baseline.membership);
    report.quiescence = { baseline_processes: publicProcesses(baseline.processes), baseline_rusage: baseline.rusage, streak_ms: observedQuiescenceMs ?? 0, outcome: "accepted" };
    report.process_attribution = { method: "launchd_pid_domain", status: "attributed", before: membershipEndpoint(baseline.membership), after: null, owned_comparison: emptyComparison(true), foreign_comparison: emptyComparison(true), outcome: "accepted" };
  } else if (current?.membership) {
    report.app_pid = appPid;
    report.daemon_pid = daemonPid;
    report.pids = ownedMembershipPids(current.membership, appPid, daemonPid);
    report.owned_webkit_pids = current.membership.owned_webkit_services.map(({ pid }) => pid);
    report.tauri_descendant_pids = current.membership.tauri_descendant_pids;
    report.roles = roleMap(report.pids, current.processes ?? [], appPid, daemonPid, current.membership);
    report.process_attribution = { method: "launchd_pid_domain", status: "attributed", before: membershipEndpoint(current.membership), after: null, owned_comparison: emptyComparison(), foreign_comparison: emptyComparison(), outcome: "environment_blocked" };
  }
  return report;
};
const throwMeasurementError = ({ verdict, stage, code, violations, report }) => { throw new IdleResourceMeasurementError({ verdict, stage, code, violations: measurementViolationList([violations]), report }); };
const measureIdleResourcesInternal = async ({ appPid, daemonPid, daemonLaunchLabel, durationMs = profile.idle_window_ms ?? 5000, settleTimeoutMs = 30_000, settlePollMs = 100, quiescenceMs = 5_000, adapters = {} }) => {
  daemonPid ??= await daemonPidFromLaunchd(daemonLaunchLabel);
  const ids = adapters.processIds ?? ((pid, daemon, webkitPids, childLookup) => processIds(pid, daemon, webkitPids, childLookup));
  const helper = adapters.helper ?? await rusageHelper();
  let currentMembership;
  const sample = adapters.sample ?? (async (samplePids, membership) => {
    const processes = await psSnapshot(samplePids);
    const rusage = await rusageSnapshot(samplePids, helper);
    const starts = Object.fromEntries(processes.map((process) => [process.pid, process.process_start_identity]));
    const hashes = await executableHashes(samplePids, [appPid, daemonPid], roleMap(samplePids, processes, appPid, daemonPid, membership));
    const samples = rusage.samples.map((entry) => ({ ...entry, process_start_identity: entry.process_start_identity ?? null }));
    const observedProcesses = processes.map((process) => ({ ...process, process_start_identity: rusage.by_pid?.[process.pid]?.process_start_identity ?? process.process_start_identity, executable_sha256: hashes[process.pid] }));
    const observedSamples = samples.map((entry) => ({ ...entry, executable_sha256: hashes[entry.pid] }));
    return { processes: observedProcesses, rusage: { ...rusage, samples: observedSamples, by_pid: Object.fromEntries(observedSamples.map((entry) => [entry.pid, entry])) } };
  });
  const sleep = adapters.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const monotonicNow = adapters.now ?? (() => performance.now());
  const settling = [];
  const settleStartedAt = monotonicNow();
  let previous;
  let previousMembership;
  let baseline;
  let baselineMembership;
  let stableStartedAt;
  let observedQuiescenceMs;
  let longestStableStreakMs = 0;
  let currentPids = [];
  const readinessPids = new Set([appPid, daemonPid]);
  const readiness = { pids: [...readinessPids].filter((pid) => Number.isInteger(pid) && pid > 0), roles: { ...(Number.isInteger(appPid) ? { [appPid]: "tauri" } : {}), ...(Number.isInteger(daemonPid) ? { [daemonPid]: "connectd" } : {}) } };
  const recordSettlingSnapshot = ({ current, membership, completedAt, violations, streakMsAfterSample = 0, executableResolution, attributionError, classification }) => {
    settling.push({ at: new Date().toISOString(), elapsed_ms: Math.max(0, completedAt - settleStartedAt), streak_ms_after_sample: Math.max(0, streakMsAfterSample), ...(current ? { processes: publicProcesses(current.processes), rusage: { available: current.rusage.available, samples: current.rusage.samples, ...(current.rusage.error ? { error: current.rusage.error } : {}) } } : {}), ...(membership ? { membership: membershipEndpoint(membership) } : {}), ...(executableResolution ? { executable_resolution: executableResolution } : {}), ...(attributionError ? { attribution: { code: attributionError.code } } : {}), ...(classification ? { classification: classification.classification } : {}), violations: measurementViolationList([violations]) });
  };
  while (monotonicNow() - settleStartedAt < settleTimeoutMs) {
    let membership;
    try { membership = await measurementMembership(appPid, adapters); currentMembership = membership; } catch (error) {
      const attributionError = error instanceof WebkitAttributionError ? error : new WebkitAttributionError("client_domain_lookup_failed", { error: error instanceof Error ? error.message : String(error) });
      currentMembership = attributionError.membership;
      const current = attributionError.membership;
      const classification = classifyOwnershipFacts({ baselineOwned: previousMembership?.owned_details ?? [], baselineGlobal: previousMembership?.observation?.global_after ?? [], currentGlobal: current?.observation?.global_after ?? [], currentOwned: current?.owned_details ?? [], globalAvailable: Boolean(current), clientAvailable: false });
      const details = classification.violations.length ? classification.violations : [violation(classification.code ?? "webkit_attribution_unavailable", { field: "process_attribution", before: null, after: false })];
      previous = undefined; previousMembership = undefined; stableStartedAt = undefined;
      recordSettlingSnapshot({ completedAt: monotonicNow(), membership: attributionError.membership, violations: details, attributionError, classification });
      if (monotonicNow() - settleStartedAt >= settleTimeoutMs) break;
      await sleep(settlePollMs);
      continue;
    }
    const webkitPids = membership.owned_webkit_services.map(({ pid }) => pid);
    if (!webkitPids.length) {
      previous = undefined; previousMembership = undefined; stableStartedAt = undefined;
      const classification = classifyOwnershipFacts({ baselineOwned: previousMembership?.owned_details ?? [], baselineGlobal: previousMembership?.observation?.global_after ?? [], currentGlobal: globalRowsWithRoles(membership), currentOwned: membership.owned_details, globalAvailable: true, clientAvailable: true });
      const details = classification.violations.length ? classification.violations : [violation("webkit_attribution_unavailable", { field: "owned_webkit_services", before: true, after: false })];
      recordSettlingSnapshot({ completedAt: monotonicNow(), membership, violations: details, classification });
      await sleep(settlePollMs);
      continue;
    }
    currentPids = sortedPids(await ids(appPid, daemonPid, webkitPids, async () => membership.tauri_descendant_pids));
    validateRequiredCoverage({ appPid, daemonPid, webkitPids, observedPids: currentPids });
    let current;
    try { current = await sample(currentPids, membership); } catch (error) {
      if (!(error instanceof OptionalExecutableResolutionError)) throw error;
      const completedAt = monotonicNow();
      recordSettlingSnapshot({ completedAt, membership, violations: [violation("optional_executable_resolution_failed", { role: error.role, pid: error.pid, field: "condition", before: null, after: error.condition })], executableResolution: { resolver: error.resolver, pid: error.pid, role: error.role, condition: error.condition } });
      previous = undefined; previousMembership = undefined; stableStartedAt = undefined;
      if (completedAt - settleStartedAt >= settleTimeoutMs) break;
      await sleep(settlePollMs);
      continue;
    }
    current.membership = membership;
    const completedAt = monotonicNow();
    const transition = evaluateQuiescenceTransition({ previous, current, readinessPids, appPid, daemonPid });
    const membershipComparison = previousMembership ? membershipViolations(previousMembership, membership, appPid, daemonPid) : { owned: emptyComparison(true), foreign: emptyComparison(true) };
    const ownershipClassification = classifyOwnershipFacts({ baselineOwned: previousMembership?.owned_details ?? [], baselineGlobal: previousMembership?.observation?.global_after ?? [], currentGlobal: globalRowsWithRoles(membership), currentOwned: membership.owned_details, globalAvailable: true, clientAvailable: true, productViolations: transition.violations });
    const violations = [...transition.violations, ...membershipComparison.owned.violations, ...membershipComparison.foreign.violations];
    let streakMsAfterSample = 0;
    if (violations.length === 0) {
      stableStartedAt ??= completedAt;
      streakMsAfterSample = completedAt - stableStartedAt;
      longestStableStreakMs = Math.max(longestStableStreakMs, streakMsAfterSample);
    } else stableStartedAt = undefined;
    recordSettlingSnapshot({ current, membership, completedAt, violations, streakMsAfterSample, classification: ownershipClassification });
    const deadlineReached = completedAt - settleStartedAt >= settleTimeoutMs;
    if (!deadlineReached && stableStartedAt !== undefined && streakMsAfterSample >= quiescenceMs) { observedQuiescenceMs = streakMsAfterSample; baseline = current; baselineMembership = membership; break; }
    previous = current; previousMembership = membership;
    if (deadlineReached) break;
    await sleep(settlePollMs);
  }
  const settlingReport = buildSettlingReport({ appPid, daemonPid, durationMs, settleTimeoutMs, settlePollMs, quiescenceMs, settling, readiness, longestStableStreakMs, current: previous, baseline, observedQuiescenceMs, membership: baselineMembership ?? currentMembership });
  if (!baseline) {
    readiness.missing_pids = [...readinessPids].filter((pid) => !previous?.rusage?.samples.some((entry) => entry.pid === pid));
    const violations = measurementViolationList([settling.flatMap((snapshot) => snapshot.violations ?? [])]);
    const failedClassification = settling.findLast((snapshot) => snapshot.classification === "product_failure");
    const verdict = failedClassification ? "fail" : "blocked";
    settlingReport.quiescence = { outcome: "blocked" };
    settlingReport.budget_pass = false;
    settlingReport.settling.readiness = readiness;
    settlingReport.process_attribution.outcome = verdict === "fail" ? "product_failure" : "environment_blocked";
    throw new IdleResourceQuiescenceError(settlingReport, { verdict, code: failedClassification?.violations?.[0]?.code ?? violations[0]?.code ?? "webkit_attribution_unavailable", violations: violations.length ? violations : [violation("webkit_attribution_unavailable")] });
  }
  const before = baseline.processes;
  const rusageBefore = baseline.rusage;
  const baselineFootprint = rusageBefore.samples.reduce((sum, entry) => sum + entry.phys_footprint_bytes, 0);
  const baselineViolations = budgetViolations({ processCount: before.length, totalRss: before.reduce((sum, entry) => sum + entry.rss_bytes, 0), footprint: baselineFootprint, cpuSum: before.reduce((sum, entry) => sum + entry.cpu_percent, 0), network: { available: true, count: 0 }, files: { available: true, count: 0 } });
  if (baselineViolations.total_phys_footprint_bytes) {
    const baselineReport = { ...settlingReport, stage: "baseline", process_count: before.length, total_phys_footprint_bytes: baselineFootprint, max_total_footprint_bytes: profile.budgets.max_total_footprint_bytes, roles: roleMap(currentPids, before, appPid, daemonPid, baselineMembership), footprint: { available: true, total_phys_footprint_bytes: baselineFootprint, per_pid: rusageBefore.samples.map(({ pid, process_start_identity, phys_footprint_bytes }) => ({ pid, process_start_identity, phys_footprint_bytes })) }, quiescence: { baseline_processes: publicProcesses(before), baseline_rusage: rusageBefore, streak_ms: observedQuiescenceMs, outcome: "accepted" }, budget_pass: false, violations: baselineViolations };
    settlingReport.process_attribution.outcome = "product_failure";
    throw new IdleResourceBudgetError(baselineReport, "baseline");
  }
  const windowStartedAt = Date.now();
  await sleep(durationMs);
  let afterMembership;
  try { afterMembership = await measurementMembership(appPid, adapters); } catch (error) {
    const attributionError = error instanceof WebkitAttributionError ? error : new WebkitAttributionError("client_domain_lookup_failed", { error: error instanceof Error ? error.message : String(error) });
    const failedMembership = attributionError.membership;
    const attributionComparisons = failedMembership ? membershipViolations(baselineMembership, failedMembership, appPid, daemonPid) : { owned: emptyComparison(), foreign: emptyComparison() };
    const classification = classifyOwnershipFacts({ baselineOwned: baselineMembership.owned_details, baselineGlobal: baselineMembership.observation.global_after, currentGlobal: globalRowsWithRoles(failedMembership), currentOwned: failedMembership?.owned_details ?? [], globalAvailable: Boolean(failedMembership), clientAvailable: false });
    const attributionViolation = violation(classification.code ?? "webkit_attribution_unavailable", { field: "process_attribution", before: true, after: false });
    const report = { ...settlingReport, actual_window_ms: Date.now() - windowStartedAt, process_attribution: { method: "launchd_pid_domain", status: "unavailable", before: membershipEndpoint(baselineMembership), ...(failedMembership ? { after: membershipEndpoint(failedMembership) } : {}), owned_comparison: attributionComparisons.owned, foreign_comparison: attributionComparisons.foreign, outcome: classification.outcome }, window_comparison: emptyComparison() };
    throwMeasurementError({ verdict: classification.verdict, stage: "measured_window", code: classification.code ?? attributionViolation.code, violations: [attributionViolation, ...classification.violations, ...attributionComparisons.foreign.violations, ...(failedMembership?.capture_comparison?.violations ?? [])], report });
  }
  const measuredPids = sortedPids(await ids(appPid, daemonPid, afterMembership.owned_webkit_services.map(({ pid }) => pid), async () => afterMembership.tauri_descendant_pids));
  let measured;
  try { measured = await sample(measuredPids, afterMembership); } catch (error) {
    const report = { ...settlingReport, actual_window_ms: Date.now() - windowStartedAt, app_pid: appPid, daemon_pid: daemonPid, pids: measuredPids, owned_webkit_pids: afterMembership.owned_webkit_services.map(({ pid }) => pid), tauri_descendant_pids: afterMembership.tauri_descendant_pids, process_attribution: { method: "launchd_pid_domain", status: "attributed", before: membershipEndpoint(baselineMembership), after: membershipEndpoint(afterMembership), owned_comparison: emptyComparison(true), foreign_comparison: emptyComparison(true), outcome: "environment_blocked" }, window_comparison: emptyComparison() };
    throwMeasurementError({ verdict: "blocked", stage: "measured_window", code: "measurement_observation_unavailable", violations: [violation("measurement_observation_unavailable", { field: "sample", before: true, after: false })], report });
  }
  const after = measured.processes;
  const rusageAfter = measured.rusage;
  try { validateRequiredCoverage({ appPid, daemonPid, webkitPids: afterMembership.owned_webkit_services.map(({ pid }) => pid), observedPids: after.map((entry) => entry.pid) }); } catch (error) {
    const expectedOwned = ownedMembershipPids(baselineMembership, appPid, daemonPid);
    const observedOwned = after.map((entry) => entry.pid).filter((pid) => expectedOwned.includes(pid));
    const windowComparison = processMembershipComparison(expectedOwned, observedOwned);
    throwMeasurementError({ verdict: "fail", stage: "measured_window", code: "process_set_changed", violations: windowComparison.violations, report: { ...settlingReport, actual_window_ms: Date.now() - windowStartedAt, process_attribution: { method: "launchd_pid_domain", status: "attributed", before: membershipEndpoint(baselineMembership), after: membershipEndpoint(afterMembership), owned_comparison: emptyComparison(true), foreign_comparison: emptyComparison(true), outcome: "product_failure" }, window_comparison: windowComparison } });
  }
  const ownedComparison = membershipViolations(baselineMembership, afterMembership, appPid, daemonPid).owned;
  const foreignComparison = membershipViolations(baselineMembership, afterMembership, appPid, daemonPid).foreign;
  let windowComparison;
  try { windowComparison = processSnapshotComparison(before, after); } catch (error) { windowComparison = { stable: false, violations: [violation("process_set_changed", { field: "pid_set", before: true, after: false })] }; }
  const ownershipClassification = classifyOwnershipFacts({ baselineOwned: baselineMembership.owned_details, baselineGlobal: baselineMembership.observation.global_after, currentGlobal: globalRowsWithRoles(afterMembership), currentOwned: afterMembership.owned_details, globalAvailable: true, clientAvailable: true, productViolations: windowComparison.violations });
  const processAttribution = { method: "launchd_pid_domain", status: "attributed", before: membershipEndpoint(baselineMembership), after: membershipEndpoint(afterMembership), owned_comparison: ownedComparison, foreign_comparison: foreignComparison, outcome: ownershipClassification.outcome };
  const partialReport = { ...settlingReport, actual_window_ms: Date.now() - windowStartedAt, app_pid: appPid, daemon_pid: daemonPid, pids: measuredPids, owned_webkit_pids: afterMembership.owned_webkit_services.map(({ pid }) => pid), tauri_descendant_pids: afterMembership.tauri_descendant_pids, roles: roleMap(measuredPids, before, appPid, daemonPid, afterMembership), process_attribution: processAttribution, window_comparison: windowComparison, process_count: after.length, before: publicProcesses(before), after: publicProcesses(after), quiescence: { baseline_processes: publicProcesses(before), baseline_rusage: rusageBefore, streak_ms: observedQuiescenceMs, outcome: "accepted" } };
  if (ownershipClassification.verdict === "fail") throwMeasurementError({ verdict: "fail", stage: "measured_window", code: ownershipClassification.code, violations: [...ownershipClassification.violations, ...foreignComparison.violations], report: partialReport });
  if (ownershipClassification.verdict === "blocked") throwMeasurementError({ verdict: "blocked", stage: "measured_window", code: ownershipClassification.code, violations: [...ownershipClassification.violations, ...foreignComparison.violations], report: partialReport });
  if (!rusageBefore.available || !rusageAfter.available) throwMeasurementError({ verdict: "blocked", stage: "measured_window", code: "rusage_unavailable", violations: [violation("rusage_unavailable", { field: "rusage.available", before: Boolean(rusageBefore.available), after: Boolean(rusageAfter.available) })], report: partialReport });
  try { validateMeasurementWindow(rusageBefore, rusageAfter); } catch (error) {
    const violations = error instanceof MeasurementWindowError ? error.violations : [violation("measurement_observation_unavailable", { field: "rusage", before: true, after: false })];
    throwMeasurementError({ verdict: "fail", stage: "measured_window", code: violations[0]?.code ?? "process_set_changed", violations, report: { ...partialReport, window_comparison: { stable: false, violations } } });
  }
  const totalRss = after.reduce((sum, entry) => sum + entry.rss_bytes, 0);
  const cpuSum = after.reduce((sum, entry) => sum + entry.cpu_percent, 0);
  const footprintReport = { available: true, total_phys_footprint_bytes: rusageAfter.samples.reduce((sum, entry) => sum + entry.phys_footprint_bytes, 0), samples: rusageAfter.samples.map(({ pid, process_start_identity, phys_footprint_bytes }) => ({ pid, process_start_identity, phys_footprint_bytes })) };
  let network;
  try { network = await (adapters.networkConnections ?? networkConnections)(measuredPids, daemonPid); } catch (error) {
    throwMeasurementError({ verdict: "blocked", stage: "measured_window", code: "measurement_observation_unavailable", violations: [violation("measurement_observation_unavailable", { field: "network", before: true, after: false })], report: partialReport });
  }
  let files;
  try { files = fileActivity(rusageBefore, rusageAfter); } catch (error) {
    const violations = error instanceof MeasurementWindowError ? error.violations : [violation("measurement_observation_unavailable", { field: "file_activity", before: true, after: false })];
    throwMeasurementError({ verdict: "fail", stage: "measured_window", code: violations[0]?.code ?? "process_set_changed", violations, report: { ...partialReport, window_comparison: { stable: false, violations } } });
  }
  const reportNetwork = { available: network.available, count: network.count, observed_count: network.observed_count ?? 0, allowed_loopback_count: network.allowed_loopback_count ?? 0, connections: (network.connections ?? []).map((line) => { const parsed = parseNetworkConnection(line); return `pid=${parsed.pid} loopback=${parsed.loopback} listening=${parsed.listening}`; }), observations: network.observations ?? [] };
  const report = { ...partialReport, actual_window_ms: Date.now() - windowStartedAt, per_pid_deltas: resourceDeltas(rusageBefore, rusageAfter), total_rss_bytes: totalRss, cpu_percent_sum_sample: cpuSum, cpu_samples: after.map(({ pid, cpu_percent }) => ({ pid, cpu_percent })), footprint: footprintReport, network: reportNetwork, file_activity: files, budgets: profile.budgets, budget_pass: !hasViolations(budgetViolations({ processCount: after.length, totalRss, footprint: footprintReport.total_phys_footprint_bytes, cpuSum, network: reportNetwork, files })), wakeups: { available: false, reason: "powermetrics requires privileged sampling and is not run by the unprivileged C0 journey" } };
  const budgetResult = budgetViolations({ processCount: after.length, totalRss, footprint: footprintReport.total_phys_footprint_bytes, cpuSum, network, files });
  if (!report.budget_pass) throw new IdleResourceBudgetError({ ...report, stage: "measured_window", violations: budgetResult });
  return report;
};
export const measureIdleResources = async (options) => {
  const durationMs = options.durationMs ?? profile.idle_window_ms ?? 5000;
  const settleTimeoutMs = options.settleTimeoutMs ?? 30_000;
  const settlePollMs = options.settlePollMs ?? 100;
  const quiescenceMs = options.quiescenceMs ?? 5_000;
  try { return await measureIdleResourcesInternal(options); } catch (error) {
    if (error instanceof IdleResourceMeasurementError) throw error;
    const report = error?.report ?? initialMeasurementReport({ appPid: options.appPid, daemonPid: options.daemonPid, durationMs, settleTimeoutMs, settlePollMs, quiescenceMs });
    const fallbackClassification = error instanceof WebkitAttributionError ? classifyOwnershipFacts({ baselineOwned: report.process_attribution?.before?.owned_webkit_services ?? [], baselineGlobal: report.process_attribution?.before?.observation?.global_after ?? [], currentGlobal: error.membership?.observation?.global_after ?? [], currentOwned: error.membership?.owned_details ?? [], globalAvailable: Boolean(error.membership), clientAvailable: false }) : undefined;
    const violationCode = error instanceof MeasurementWindowError ? error.code : fallbackClassification?.code ?? (error instanceof WebkitAttributionError ? "webkit_attribution_unavailable" : "measurement_observation_unavailable");
    const violations = error instanceof MeasurementWindowError ? error.violations : [violation(violationCode, { field: "measurement", before: null, after: false })];
    throw new IdleResourceMeasurementError({ verdict: fallbackClassification?.verdict ?? "blocked", stage: report.before ? "measured_window" : "settling", code: violationCode, violations: fallbackClassification?.violations?.length ? fallbackClassification.violations : violations, report });
  }
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const appPid = Number(process.argv[2]);
  if (!appPid) throw new Error("usage: node scripts/idle-resource-measure.mjs <tauri-pid> [daemon-pid]");
  console.log(JSON.stringify(await measureIdleResources({ appPid, daemonPid: Number(process.argv[3]) || undefined }), null, 2));
}
