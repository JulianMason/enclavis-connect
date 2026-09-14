/**
 * Concrete C2 artifact-lifecycle leg.
 *
 * The existing packaged browser smoke owns the real journey: Pi creates and
 * updates bytes, the packaged daemon is restarted, Pi reads the updated
 * version, and Pi tombstones it.  This small command only selects that
 * already-real path and forwards its observation to c2-live-leg.mjs.  It does
 * not manufacture a fact or alter the user's Pi configuration.
 */
import { childSettlementBudget, settlementBudgetFromEnvironment, createLifecycleScope, runOwnedCommand, settlementHealthy } from "./bounded-io.mjs";

const smoke = new URL("./oauth-browser-lifecycle-smoke.mjs", import.meta.url).pathname;
const bounded = (value) => Object.prototype.toString.call(value) === "[object String]" ? value.trim().slice(-2_048) : "";

export const artifactLifecycleRunnerCommand = [process.execPath, smoke];
export const artifactLifecycleEnvironment = (environment) => ({
  ...environment,
  C2_LIVE_EXTERNAL_OAUTH: "0",
  C2_LIVE_EVIDENCE_SEGMENT: environment.C2_LIVE_EVIDENCE_SEGMENT ?? "artifact-lifecycle",
  C2_LIVE_PI: "1",
  C2_LIVE_PI_ARTIFACTS: "1",
  C2_LIVE_OPENCODE: "0",
  C2_LIVE_OPENCODE_HUMAN: "0",
});

export const runArtifactLifecycleRunner = async (environment = process.env) => {
  const inherited = settlementBudgetFromEnvironment(environment, { label: "C2 artifact lifecycle wrapper", fallbackMs: Number(environment.C2_LIVE_LEG_TIMEOUT_MS ?? 30 * 60 * 1_000), cleanupMs: Number(environment.C2_LIVE_CLEANUP_MS ?? 10_000) });
  let scope;
  let output;
  let failure;
  try {
    scope = createLifecycleScope({ label: "C2 artifact lifecycle wrapper", settlementBudget: inherited });
    const childBudget = childSettlementBudget(scope, { label: "C2 artifact lifecycle smoke", workMs: scope.remainingMs(), cleanupMs: Math.max(1, Math.floor(scope.cleanupMs * 0.75)) });
    const timeoutMs = childBudget.workDeadlineMs - Date.now();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("C2 artifact lifecycle deadline expired before spawn");
    output = await runOwnedCommand(artifactLifecycleRunnerCommand[0], artifactLifecycleRunnerCommand.slice(1), {
      cwd: environment.C2_LIVE_REPOSITORY_ROOT,
      env: { ...artifactLifecycleEnvironment(environment), C2_LIVE_DEADLINE_MS: String(childBudget.workDeadlineMs), C2_LIVE_SETTLEMENT_DEADLINE_MS: String(childBudget.settlementDeadlineMs), C2_LIVE_HARD_ESCALATION_DEADLINE_MS: String(childBudget.hardEscalationDeadlineMs), C2_LIVE_TERMINAL_DEADLINE_MS: String(childBudget.terminalDeadlineMs), C2_LIVE_CLEANUP_MS: String(childBudget.cleanupMs) },
      timeoutMs,
      maxBuffer: 512 * 1024,
      scope,
      settlementBudget: childBudget,
    });
  } catch (error) {
    failure = error;
  }
  if (scope !== undefined) {
    const settled = await scope.dispose();
    if (failure === undefined && !settlementHealthy(settled)) failure = new Error("C2 artifact lifecycle wrapper did not settle cleanly", { cause: settled.reason ?? settled.failures[0] });
  }
  if (failure !== undefined) throw failure;
  return output;
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.stdout.write(await runArtifactLifecycleRunner());
  } catch (error) {
    const detail = bounded(error?.stderr) || bounded(error?.stdout);
    process.stderr.write(detail === "" ? "artifact lifecycle smoke failed\n" : `artifact lifecycle smoke failed: ${detail}\n`);
    process.stdout.write(`${JSON.stringify({ status: "failed", reason: "C2_ARTIFACT_LIFECYCLE_EXECUTION_FAILED" })}\n`);
    process.exitCode = 1;
  }
}
