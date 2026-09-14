/**
 * Compose the independent C2-LIVE journeys into one ordered state run.
 *
 * This module deliberately does not know how to manufacture a Desktop session,
 * OAuth grant, or protocol result. Each supplied command must be a real runner
 * and must print one JSON object: { status: "pass", fact: {...} }. The runner
 * passes the admitted artifact bindings and raw-evidence location to that
 * process, then records only the fact it actually returned.
 */
import { rootSettlementBudget, childSettlementBudget, createLifecycleScope, runOwnedCommand, settlementHealthy } from "./bounded-io.mjs";
import { admitC2LiveRun, resumeC2LiveRun } from "./c2-live.mjs";
import { c2Legs } from "./validate-live-proof-c2.mjs";
import { isC2EvidenceOnlyRetry, recordC2Leg } from "./c2-live-state.mjs";

const commandLegs = c2Legs.slice(1);
const integrationRoot = new URL("..", import.meta.url).pathname;
const tag = (value) => Object.prototype.toString.call(value);
const isRecord = (value) => tag(value) === "[object Object]";
const isString = (value) => tag(value) === "[object String]";
const isCommit = (value) => isString(value) && /^[0-9a-f]{40}$/.test(value);
const isDigest = (value) => isString(value) && /^[0-9a-f]{64}$/.test(value);
const assert = (condition, message) => { if (!condition) throw new Error(`C2-LIVE runner ${message}`); };
const defaultRunnerTimeoutMs = 3 * 60 * 60 * 1_000;

class RunnerOutputError extends Error {}

const parseCommand = (value, leg) => {
  if (value === undefined) return undefined;
  let parsed;
  try { parsed = JSON.parse(value); } catch { throw new Error(`C2-LIVE runner ${leg} command must be a JSON array`); }
  assert(Array.isArray(parsed) && parsed.length > 0 && parsed.every(isString) && parsed[0].length > 0, `${leg} command must be a non-empty JSON string array`);
  return parsed;
};

const parseResultUnchecked = (stdout, leg) => {
  const line = stdout.trim().split("\n").reverse().find((candidate) => candidate.trim().length > 0);
  assert(line !== undefined, `${leg} runner returned no JSON result`);
  let result;
  try { result = JSON.parse(line); } catch { throw new Error(`${leg} runner returned invalid JSON`); }
  assert(isRecord(result) && ["pass", "blocked", "failed"].includes(result.status), `${leg} runner result status is invalid`);
  if (result.status === "pass") assert(isRecord(result.fact), `${leg} runner passed without an observed fact`);
  if (result.status !== "pass") assert(isString(result.reason) && result.reason.length > 0, `${leg} runner ${result.status} result needs a reason`);
  return result;
};

const parseResult = (stdout, leg) => {
  try { return parseResultUnchecked(stdout, leg); }
  catch (error) { throw new RunnerOutputError(error instanceof Error ? error.message : `${leg} runner returned an invalid result`); }
};

export const defaultExecute = async ({ command, env, leg, timeoutMs, scope, settlementBudget }) => {
  const [file, ...args] = command;
  try {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`${leg} runner deadline expired before spawn`);
    const stdout = await runOwnedCommand(file, args, { cwd: integrationRoot, env: { ...env, C2_LIVE_REPOSITORY_ROOT: integrationRoot }, timeoutMs, maxBuffer: 512 * 1024, label: `C2 ${leg} runner`, scope, settlementBudget });
    return parseResult(stdout, leg);
  } catch (error) {
    if (error instanceof RunnerOutputError) throw error;
    if (error?.code === "ETIMEDOUT") throw new Error(`${leg} runner exceeded ${timeoutMs}ms`);
    const stderr = isString(error?.stderr) ? error.stderr.trim().slice(-512) : "";
    throw new Error(`${leg} runner failed${stderr.length === 0 ? "" : `: ${stderr}`}`);
  }
};

/** Run the ordered C2 journey against exact admitted artifacts. */
export const runC2Live = async ({
  stateRoot,
  runId,
  c1ProofRoot,
  c1ArtifactRoot,
  c2InventoryPath,
  c2ArtifactRoot,
  commands = {},
  rawEvidenceRoot,
  timeoutMs = defaultRunnerTimeoutMs,
  admit = admitC2LiveRun,
  record = recordC2Leg,
  execute = defaultExecute,
  resume = false,
  resumeRun = resumeC2LiveRun,
  artifactPreDispatchRecovery = false,
  artifactEvidenceRecovery = false,
}) => {
  const cleanupAllowanceMs = 15_000;
  let scope;
  try {
    const rootBudget = rootSettlementBudget({ label: "C2-LIVE wrapper", timeoutMs, cleanupMs: cleanupAllowanceMs });
    scope = createLifecycleScope({ label: "C2-LIVE wrapper", settlementBudget: rootBudget, handleSignals: true });
    assert(isString(rawEvidenceRoot) && rawEvidenceRoot.startsWith("/"), "requires an absolute raw evidence root");
    const state = (resume ? resumeRun : admit)({ stateRoot, runId, c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot, rawEvidenceRoot, artifactPreDispatchRecovery, artifactEvidenceRecovery });
    assert(isCommit(state.commit_sha) && isDigest(state.predecessor_artifact_set_sha256) && isDigest(state.artifact_set_sha256) && isDigest(state.daemon_sidecar_sha256) && state.predecessor_artifact_set_sha256 !== state.artifact_set_sha256, "admission did not return exact release bindings");
    if (!resume) record({ stateRoot, runId, name: "preflight", status: "passed", fact: { clean_state: true, c1_live_accepted: true, predecessor_artifact_set_sha256: state.predecessor_artifact_set_sha256 } });
    const workDeadline = scope.deadlineMs;
    for (const leg of commandLegs) {
      const priorStatus = state.legs?.[leg]?.status ?? "pending";
      if (resume && priorStatus === "passed") continue;
      const recovery = resume && leg === "artifact_lifecycle" && (artifactPreDispatchRecovery || artifactEvidenceRecovery) ? state.recovery?.artifact_lifecycle : undefined;
      const recoveryClass = recovery?.class;
      const retry = resume && isC2EvidenceOnlyRetry(leg, priorStatus, recoveryClass);
      assert(priorStatus === "pending" || retry, `cannot resume from ${leg}:${priorStatus}`);
      if (recoveryClass === "SEALED_ARTIFACT_LIFECYCLE_RECOVERY") {
        assert(isRecord(recovery.fact), "sealed artifact recovery has no adapted fact");
        record({ stateRoot, runId, name: leg, status: "passed", fact: recovery.fact, retry, recoveryClass });
        continue;
      }
      const command = commands[leg];
      if (!Array.isArray(command) || command.length === 0) {
        const reason = leg === "oauth_lifecycle"
          ? "external Google/Microsoft system-browser OAuth runner is not configured"
          : `real ${leg} runner is not configured`;
        record({ stateRoot, runId, name: leg, status: "blocked", fact: { reason }, retry, recoveryClass });
        const blockedResult = { status: "blocked", runId, blocked_leg: leg, reason };
        const settled = await scope.dispose();
        return settlementHealthy(settled) ? blockedResult : { status: "failed", runId, reason: "RUNNER_CLEANUP_FAILED" };
      }
      const remaining = workDeadline - Date.now();
      if (remaining <= 0) throw new Error(`C2-LIVE runner overall timeout before ${leg}`);
      const childBudget = childSettlementBudget(scope, { label: `C2 ${leg} runner`, workMs: remaining, cleanupMs: Math.max(1, Math.floor(scope.cleanupMs * 0.75)) });
      scope.throwIfCancelled();
      const env = {
        ...process.env,
        C2_LIVE_REPOSITORY_ROOT: integrationRoot,
        C2_LIVE_ADMITTED_COMMIT_SHA: state.commit_sha,
        C2_LIVE_ADMITTED_C1_ARTIFACT_SET_SHA256: state.predecessor_artifact_set_sha256,
        C2_LIVE_ADMITTED_C2_ARTIFACT_SET_SHA256: state.artifact_set_sha256,
        C2_LIVE_STATE_ROOT: stateRoot,
        C2_LIVE_RUN_ID: runId,
        C2_LIVE_EVIDENCE_DIR: rawEvidenceRoot,
        C2_LIVE_C1_PROOF_ROOT: c1ProofRoot,
        C2_LIVE_C1_ARTIFACT_ROOT: c1ArtifactRoot,
        C2_LIVE_C1_INVENTORY_PATH: `${c1ProofRoot}/artifact_inventory.json`,
        C2_LIVE_C2_INVENTORY_PATH: c2InventoryPath,
        C2_LIVE_C2_ARTIFACT_ROOT: c2ArtifactRoot,
        C2_LIVE_ADMITTED_C2_DAEMON_SHA256: state.daemon_sidecar_sha256,
        C2_LIVE_DEADLINE_MS: String(childBudget.workDeadlineMs),
        C2_LIVE_SETTLEMENT_DEADLINE_MS: String(childBudget.settlementDeadlineMs),
        C2_LIVE_HARD_ESCALATION_DEADLINE_MS: String(childBudget.hardEscalationDeadlineMs),
        C2_LIVE_TERMINAL_DEADLINE_MS: String(childBudget.terminalDeadlineMs),
        C2_LIVE_CLEANUP_MS: String(childBudget.cleanupMs),
      };
      let result;
      let executionFailure;
      const childTimeoutMs = childBudget.workDeadlineMs - Date.now();
      if (!Number.isSafeInteger(childTimeoutMs) || childTimeoutMs <= 0) throw new Error(`C2 ${leg} runner deadline expired before spawn`);
      try { result = await execute({ command, env, leg, timeoutMs: childTimeoutMs, scope, settlementBudget: childBudget }); }
      catch (error) { executionFailure = error; }
      if (executionFailure !== undefined) {
        record({ stateRoot, runId, name: leg, status: "failed", fact: { reason: "RUNNER_EXECUTION_FAILED" }, retry, recoveryClass });
        const failedResult = { status: "failed", runId, settled_leg: leg, reason: "RUNNER_EXECUTION_FAILED" };
        const settled = await scope.dispose();
        return settlementHealthy(settled) ? failedResult : { status: "failed", runId, settled_leg: leg, reason: "RUNNER_CLEANUP_FAILED" };
      }
      if (result.status === "pass") record({ stateRoot, runId, name: leg, status: "passed", fact: result.fact, retry, recoveryClass });
      else {
        record({ stateRoot, runId, name: leg, status: result.status, fact: { reason: result.status === "blocked" ? "RUNNER_BLOCKED" : "RUNNER_FAILED" }, retry, recoveryClass });
        const terminalResult = { status: result.status, runId, settled_leg: leg, reason: result.status === "blocked" ? "RUNNER_BLOCKED" : "RUNNER_FAILED" };
        const settled = await scope.dispose();
        return settlementHealthy(settled) ? terminalResult : { status: "failed", runId, settled_leg: leg, reason: "RUNNER_CLEANUP_FAILED" };
      }
    }
    const settled = await scope.dispose();
    return settlementHealthy(settled) ? { status: "pass", runId } : { status: "failed", runId, reason: "RUNNER_CLEANUP_FAILED" };
  } catch {
    const settled = await scope?.dispose();
    return { status: "failed", runId, reason: settled === undefined || settlementHealthy(settled) ? "RUNNER_BOUNDARY_FAILURE" : "RUNNER_CLEANUP_FAILED" };
  }
};

export const commandFromEnvironment = (leg) => parseCommand(process.env[`C2_LIVE_${leg.toUpperCase()}_COMMAND`], leg);
export const runnerTimeoutFromEnvironment = (environment = process.env) => {
  const timeoutMs = Number(environment.C2_LIVE_RUNNER_TIMEOUT_MS ?? defaultRunnerTimeoutMs);
  assert(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, "C2_LIVE_RUNNER_TIMEOUT_MS must be a positive safe integer");
  return timeoutMs;
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  let result;
  try {
    const commands = Object.fromEntries(commandLegs.map((leg) => [leg, commandFromEnvironment(leg)]));
    result = await runC2Live({ stateRoot: process.env.C2_LIVE_STATE_ROOT, runId: process.env.C2_LIVE_RUN_ID, c1ProofRoot: process.env.C2_LIVE_C1_PROOF_ROOT, c1ArtifactRoot: process.env.C2_LIVE_C1_ARTIFACT_ROOT, c2InventoryPath: process.env.C2_LIVE_C2_INVENTORY_PATH, c2ArtifactRoot: process.env.C2_LIVE_C2_ARTIFACT_ROOT, rawEvidenceRoot: process.env.C2_LIVE_EVIDENCE_DIR, commands, timeoutMs: runnerTimeoutFromEnvironment(process.env), resume: process.env.C2_LIVE_RESUME === "1", artifactPreDispatchRecovery: process.env.C2_LIVE_ARTIFACT_PREFLIGHT_RECOVERY === "1", artifactEvidenceRecovery: process.env.C2_LIVE_ARTIFACT_EVIDENCE_RECOVERY === "1" });
  } catch {
    result = { status: "failed", reason: "RUNNER_TERMINAL_FAILURE" };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status === "failed") process.exitCode = 1;
}
