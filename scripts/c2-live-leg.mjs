/** Execute one raw C2 runner and adapt its observed output to C2-LIVE shape. */
import { childSettlementBudget, settlementBudgetFromEnvironment, createLifecycleScope, runOwnedCommand, settlementHealthy } from "./bounded-io.mjs";
import { adaptC2LegResult } from "./c2-live-adapters.mjs";

const integrationRoot = new URL("..", import.meta.url).pathname;
const string = (value) => Object.prototype.toString.call(value) === "[object String]";
const record = (value) => Object.prototype.toString.call(value) === "[object Object]";
const rawResult = (stdout) => {
  const line = stdout.trim().split("\n").reverse().find((candidate) => candidate.trim().length > 0);
  if (line === undefined) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
};

const args = process.argv.slice(2); const leg = args.shift();
const separator = args.indexOf("--"); const command = separator < 0 ? args : args.slice(separator + 1);
if (!string(leg) || command.length === 0) {
  process.stdout.write(`${JSON.stringify({ status: "blocked", reason: "C2 leg wrapper requires <leg> -- <raw runner command>" })}\n`);
} else {
  const deadlineValue = Number(process.env.C2_LIVE_DEADLINE_MS ?? Date.now() + Number(process.env.C2_LIVE_LEG_TIMEOUT_MS ?? 30 * 60 * 1_000));
  const cleanupMs = Number(process.env.C2_LIVE_CLEANUP_MS ?? 10_000);
  let scope;
  let output;
  let failure;
  try {
    const inherited = settlementBudgetFromEnvironment({ ...process.env, C2_LIVE_DEADLINE_MS: String(deadlineValue), C2_LIVE_CLEANUP_MS: String(cleanupMs) }, { label: `C2 ${leg} wrapper`, fallbackMs: 30 * 60 * 1_000, cleanupMs });
    scope = createLifecycleScope({ label: `C2 ${leg} wrapper`, settlementBudget: inherited });
    const childBudget = childSettlementBudget(scope, { label: `C2 ${leg} raw runner`, workMs: scope.remainingMs(), cleanupMs: Math.max(1, Math.floor(scope.cleanupMs * 0.75)) });
    const [file, ...childArgs] = command;
    const timeoutMs = childBudget.workDeadlineMs - Date.now();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("C2 leg deadline expired");
    const stdout = await runOwnedCommand(file, childArgs, { cwd: integrationRoot, env: { ...process.env, C2_LIVE_REPOSITORY_ROOT: integrationRoot, C2_LIVE_DEADLINE_MS: String(childBudget.workDeadlineMs), C2_LIVE_SETTLEMENT_DEADLINE_MS: String(childBudget.settlementDeadlineMs), C2_LIVE_HARD_ESCALATION_DEADLINE_MS: String(childBudget.hardEscalationDeadlineMs), C2_LIVE_TERMINAL_DEADLINE_MS: String(childBudget.terminalDeadlineMs), C2_LIVE_CLEANUP_MS: String(childBudget.cleanupMs) }, timeoutMs, maxBuffer: 512 * 1024, label: `C2 ${leg} raw runner`, scope, settlementBudget: childBudget });
    const raw = rawResult(stdout);
    if (!record(raw)) {
      output = { status: "failed", reason: "C2_LEG_OUTPUT_INVALID" };
    } else {
      const adapted = adaptC2LegResult(leg, raw, { rawEvidenceRoot: process.env.C2_LIVE_EVIDENCE_DIR, runId: process.env.C2_LIVE_RUN_ID, admittedCommitSha: process.env.C2_LIVE_ADMITTED_COMMIT_SHA, admittedC1ArtifactSetSha256: process.env.C2_LIVE_ADMITTED_C1_ARTIFACT_SET_SHA256, admittedC2ArtifactSetSha256: process.env.C2_LIVE_ADMITTED_C2_ARTIFACT_SET_SHA256 });
      output = adapted;
    }
  } catch {
    failure = new Error("C2 leg execution failed");
    output = { status: "failed", reason: "C2_LEG_EXECUTION_FAILED" };
  }
  if (scope !== undefined) {
    const settled = await scope.dispose();
    if (!settlementHealthy(settled)) {
      failure ??= new Error("C2 leg wrapper did not settle cleanly", { cause: settled.reason ?? settled.failures[0] });
      output = { status: "failed", reason: settled.reason === undefined ? "C2_LEG_CLEANUP_FAILED" : "C2_LEG_CANCELLED" };
    }
  }
  if (output?.status === "failed") process.exitCode = 1;
  process.stdout.write(`${JSON.stringify(output ?? { status: "failed", reason: "C2_LEG_EXECUTION_FAILED" })}\n`);
}
