/** Run the real external-provider OAuth browser lifecycle smoke. */
import { childSettlementBudget, settlementBudgetFromEnvironment, createLifecycleScope, runOwnedCommand, settlementHealthy } from "./bounded-io.mjs";

const smoke = new URL("./oauth-browser-lifecycle-smoke.mjs", import.meta.url).pathname;
export const oauthLifecycleRunnerCommand = [process.execPath, smoke];
export const oauthLifecycleEnvironment = (environment) => ({ ...environment, C2_LIVE_EXTERNAL_OAUTH: "1", C2_LIVE_PI: "1", C3_LIVE_CODEX: "0", C3_LIVE_CLAUDE: "0" });
export const parseOAuthTerminalResult = (stdout) => {
  const line = stdout.trim().split("\n").reverse().find((value) => value.trim().length > 0);
  if (line === undefined) return undefined;
  try {
    const value = JSON.parse(line);
    return Object.prototype.toString.call(value) === "[object Object]" ? value : undefined;
  } catch {
    return undefined;
  }
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const provider = process.env.C2_LIVE_OAUTH_PROVIDER;
  const clientId = process.env.C2_LIVE_OAUTH_CLIENT_ID;
  if (provider !== "google-oauth-v2" && provider !== "microsoft-graph-v1") {
    process.stdout.write(`${JSON.stringify({ status: "blocked", reason: "external OAuth lifecycle requires C2_LIVE_OAUTH_PROVIDER=google-oauth-v2 or microsoft-graph-v1" })}\n`);
  } else if (Object.prototype.toString.call(clientId) !== "[object String]" || clientId.trim().length === 0) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", reason: "external OAuth lifecycle requires the public client ID in C2_LIVE_OAUTH_CLIENT_ID" })}\n`);
  } else {
  const inherited = settlementBudgetFromEnvironment(process.env, { label: "C2 OAuth lifecycle wrapper", fallbackMs: Number(process.env.C2_LIVE_LEG_TIMEOUT_MS ?? 130 * 60 * 1_000), cleanupMs: Number(process.env.C2_LIVE_CLEANUP_MS ?? 10_000) });
  let scope;
  let stdout = "";
  let terminal;
  let failure;
  try {
    scope = createLifecycleScope({ label: "C2 OAuth lifecycle wrapper", settlementBudget: inherited });
    const childBudget = childSettlementBudget(scope, { label: "C2 OAuth lifecycle smoke", workMs: scope.remainingMs(), cleanupMs: Math.max(1, Math.floor(scope.cleanupMs * 0.75)) });
    const timeoutMs = childBudget.workDeadlineMs - Date.now();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("C2 OAuth lifecycle deadline expired before spawn");
    stdout = await runOwnedCommand(process.execPath, [smoke], { cwd: process.env.C2_LIVE_REPOSITORY_ROOT, env: { ...oauthLifecycleEnvironment(process.env), C2_LIVE_DEADLINE_MS: String(childBudget.workDeadlineMs), C2_LIVE_SETTLEMENT_DEADLINE_MS: String(childBudget.settlementDeadlineMs), C2_LIVE_HARD_ESCALATION_DEADLINE_MS: String(childBudget.hardEscalationDeadlineMs), C2_LIVE_TERMINAL_DEADLINE_MS: String(childBudget.terminalDeadlineMs), C2_LIVE_CLEANUP_MS: String(childBudget.cleanupMs) }, timeoutMs, maxBuffer: 512 * 1024, label: "C2 OAuth lifecycle smoke", scope, settlementBudget: childBudget });
    terminal = parseOAuthTerminalResult(stdout);
    if (terminal === undefined) stdout = `${JSON.stringify({ status: "failed", reason: "C2_OAUTH_OUTPUT_INVALID" })}\n`;
  } catch (error) {
    failure = error;
    stdout = `${JSON.stringify({ status: "failed", reason: error?.code === "ETIMEDOUT" ? "C2_OAUTH_TIMEOUT" : "C2_OAUTH_EXECUTION_FAILED" })}\n`;
    process.stderr.write(error?.code === "ETIMEDOUT" ? "external OAuth lifecycle smoke exceeded its bounded timeout\n" : "external OAuth lifecycle smoke failed; see the bounded runner reason\n");
  }
  if (scope !== undefined) {
    const settled = await scope.dispose();
    if (!settlementHealthy(settled)) {
      failure ??= new Error("C2 OAuth lifecycle wrapper did not settle cleanly", { cause: settled.reason ?? settled.failures[0] });
      stdout = `${JSON.stringify({ status: "failed", reason: settled.reason === undefined ? "C2_OAUTH_CLEANUP_FAILED" : "C2_OAUTH_CANCELLED" })}\n`;
    }
  }
  terminal = parseOAuthTerminalResult(stdout);
  if (failure !== undefined || terminal?.status === "failed" || terminal === undefined) process.exitCode = 1;
  process.stdout.write(stdout.endsWith("\n") ? stdout : `${stdout}\n`);
  }
}
