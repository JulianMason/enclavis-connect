/**
 * Compose the independent C2-LIVE journeys into one ordered state run.
 *
 * This module deliberately does not know how to manufacture a Desktop session,
 * OAuth grant, or protocol result. Each supplied command must be a real runner
 * and must print one JSON object: { status: "pass", fact: {...} }. The runner
 * passes the admitted artifact bindings and raw-evidence location to that
 * process, then records only the fact it actually returned.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { admitC2LiveRun } from "./c2-live.mjs";
import { c2Legs } from "./validate-live-proof-c2.mjs";
import { recordC2Leg } from "./c2-live-state.mjs";

const execFileAsync = promisify(execFile);
const commandLegs = c2Legs.slice(1);
const integrationRoot = new URL("..", import.meta.url).pathname;
const tag = (value) => Object.prototype.toString.call(value);
const isRecord = (value) => tag(value) === "[object Object]";
const isString = (value) => tag(value) === "[object String]";
const isCommit = (value) => isString(value) && /^[0-9a-f]{40}$/.test(value);
const isDigest = (value) => isString(value) && /^[0-9a-f]{64}$/.test(value);
const assert = (condition, message) => { if (!condition) throw new Error(`C2-LIVE runner ${message}`); };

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

export const defaultExecute = async ({ command, env, leg, timeoutMs }) => {
  const [file, ...args] = command;
  try {
    const result = await execFileAsync(file, args, { cwd: integrationRoot, env: { ...env, C2_LIVE_REPOSITORY_ROOT: integrationRoot }, timeout: timeoutMs, maxBuffer: 512 * 1024 });
    return parseResult(result.stdout, leg);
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
  timeoutMs = 30 * 60 * 1000,
  admit = admitC2LiveRun,
  record = recordC2Leg,
  execute = defaultExecute,
}) => {
  try {
    assert(isString(rawEvidenceRoot) && rawEvidenceRoot.startsWith("/"), "requires an absolute raw evidence root");
    const state = admit({ stateRoot, runId, c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot });
    assert(isCommit(state.commit_sha) && isDigest(state.predecessor_artifact_set_sha256) && isDigest(state.artifact_set_sha256) && isDigest(state.daemon_sidecar_sha256) && state.predecessor_artifact_set_sha256 !== state.artifact_set_sha256, "admission did not return exact release bindings");
    record({ stateRoot, runId, name: "preflight", status: "passed", fact: { clean_state: true, c1_live_accepted: true, predecessor_artifact_set_sha256: state.predecessor_artifact_set_sha256 } });
    const deadline = Date.now() + timeoutMs;
    for (const leg of commandLegs) {
      const command = commands[leg];
      if (!Array.isArray(command) || command.length === 0) {
        const reason = leg === "oauth_lifecycle"
          ? "external Google/Microsoft system-browser OAuth runner is not configured"
          : `real ${leg} runner is not configured`;
        record({ stateRoot, runId, name: leg, status: "blocked", fact: { reason } });
        return { status: "blocked", runId, blocked_leg: leg, reason };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`C2-LIVE runner overall timeout before ${leg}`);
      const env = {
        ...process.env,
        C2_LIVE_REPOSITORY_ROOT: integrationRoot,
        C2_LIVE_ADMITTED_COMMIT_SHA: state.commit_sha,
        C2_LIVE_ADMITTED_C1_ARTIFACT_SET_SHA256: state.predecessor_artifact_set_sha256,
        C2_LIVE_ADMITTED_C2_ARTIFACT_SET_SHA256: state.artifact_set_sha256,
        C2_LIVE_ADMITTED_C2_DAEMON_SHA256: state.daemon_sidecar_sha256,
        C2_LIVE_STATE_ROOT: stateRoot,
        C2_LIVE_RUN_ID: runId,
        C2_LIVE_EVIDENCE_DIR: rawEvidenceRoot,
        C2_LIVE_C1_PROOF_ROOT: c1ProofRoot,
        C2_LIVE_C1_ARTIFACT_ROOT: c1ArtifactRoot,
        C2_LIVE_C1_INVENTORY_PATH: `${c1ProofRoot}/artifact_inventory.json`,
        C2_LIVE_C2_INVENTORY_PATH: c2InventoryPath,
        C2_LIVE_C2_ARTIFACT_ROOT: c2ArtifactRoot,
      };
      let result;
      try { result = await execute({ command, env, leg, timeoutMs: remaining }); }
      catch {
        record({ stateRoot, runId, name: leg, status: "failed", fact: { reason: "RUNNER_EXECUTION_FAILED" } });
        return { status: "failed", runId, settled_leg: leg, reason: "RUNNER_EXECUTION_FAILED" };
      }
      if (result.status === "pass") record({ stateRoot, runId, name: leg, status: "passed", fact: result.fact });
      else { record({ stateRoot, runId, name: leg, status: result.status, fact: { reason: result.status === "blocked" ? "RUNNER_BLOCKED" : "RUNNER_FAILED" } }); return { status: result.status, runId, settled_leg: leg, reason: result.status === "blocked" ? "RUNNER_BLOCKED" : "RUNNER_FAILED" }; }
    }
    return { status: "pass", runId };
  } catch {
    return { status: "failed", runId, reason: "RUNNER_BOUNDARY_FAILURE" };
  }
};

export const commandFromEnvironment = (leg) => parseCommand(process.env[`C2_LIVE_${leg.toUpperCase()}_COMMAND`], leg);

if (process.argv[1] === new URL(import.meta.url).pathname) {
  let result;
  try {
    const commands = Object.fromEntries(commandLegs.map((leg) => [leg, commandFromEnvironment(leg)]));
    result = await runC2Live({ stateRoot: process.env.C2_LIVE_STATE_ROOT, runId: process.env.C2_LIVE_RUN_ID, c1ProofRoot: process.env.C2_LIVE_C1_PROOF_ROOT, c1ArtifactRoot: process.env.C2_LIVE_C1_ARTIFACT_ROOT, c2InventoryPath: process.env.C2_LIVE_C2_INVENTORY_PATH, c2ArtifactRoot: process.env.C2_LIVE_C2_ARTIFACT_ROOT, rawEvidenceRoot: process.env.C2_LIVE_EVIDENCE_DIR, commands });
  } catch {
    result = { status: "failed", reason: "RUNNER_TERMINAL_FAILURE" };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status === "failed") process.exitCode = 1;
}
