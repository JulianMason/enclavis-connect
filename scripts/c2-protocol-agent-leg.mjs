/**
 * Concrete C2 agent legs backed by the one real protocol integration journey.
 *
 * `pi_opencode` owns execution of the packaged browser smoke.  The later
 * `agent_protocols` leg consumes its run-scoped raw manifest; it never reruns
 * the journey or counts the protocol-inventory observations a second time.
 */
import { childSettlementBudget, settlementBudgetFromEnvironment, createLifecycleScope, runOwnedCommand, settlementHealthy } from "./bounded-io.mjs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const smoke = new URL("./c2-protocol-integration-smoke.mjs", import.meta.url).pathname;
const textSchema = z.string();
const bounded = (value) => { const decoded = textSchema.safeParse(value); return decoded.success ? decoded.data.trim().slice(-2_048) : ""; };

export const protocolAgentRunnerCommand = (leg) => [process.execPath, new URL(import.meta.url).pathname, leg];

const runSmoke = async (environment) => {
  const inherited = settlementBudgetFromEnvironment(environment, { label: "C2 protocol agent wrapper", fallbackMs: Number(environment.C2_LIVE_LEG_TIMEOUT_MS ?? 30 * 60 * 1_000), cleanupMs: Number(environment.C2_LIVE_CLEANUP_MS ?? 10_000) });
  const wrapperBudget = inherited;
  let scope;
  let output;
  let failure;
  try {
    scope = createLifecycleScope({ label: "C2 protocol agent wrapper", settlementBudget: wrapperBudget });
    const childBudget = childSettlementBudget(scope, { label: "C2 protocol smoke", workMs: scope.remainingMs(), cleanupMs: Math.max(1, Math.floor(scope.cleanupMs * 0.75)) });
    const timeoutMs = childBudget.workDeadlineMs - Date.now();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("C2 protocol agent deadline expired before spawn");
    output = await runOwnedCommand(process.execPath, [smoke], {
      cwd: environment.C2_LIVE_REPOSITORY_ROOT,
      env: { ...environment, C2_LIVE_AGENT_IDS: "pi,opencode", C2_LIVE_DEADLINE_MS: String(childBudget.workDeadlineMs), C2_LIVE_SETTLEMENT_DEADLINE_MS: String(childBudget.settlementDeadlineMs), C2_LIVE_HARD_ESCALATION_DEADLINE_MS: String(childBudget.hardEscalationDeadlineMs), C2_LIVE_TERMINAL_DEADLINE_MS: String(childBudget.terminalDeadlineMs), C2_LIVE_CLEANUP_MS: String(childBudget.cleanupMs) },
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
    if (failure === undefined && !settlementHealthy(settled)) failure = new Error("C2 protocol agent wrapper did not settle cleanly", { cause: settled.reason ?? settled.failures[0] });
  }
  if (failure !== undefined) throw failure;
  return output;
};

const requireManifest = (environment) => {
  const root = environment.C2_LIVE_EVIDENCE_DIR;
  const runId = environment.C2_LIVE_RUN_ID;
  if (!textSchema.safeParse(root).success || !textSchema.safeParse(runId).success) throw new Error("agent_protocols requires C2_LIVE_EVIDENCE_DIR and C2_LIVE_RUN_ID");
  const manifest = join(root, runId, "partial", "protocol-integration.manifest.json");
  if (!existsSync(manifest)) throw new Error("agent_protocols requires the completed protocol-integration raw manifest from pi_opencode");
  return JSON.stringify({ status: "pass", evidence_segment: "protocol-integration" });
};

export const runProtocolAgentLeg = async (leg, environment = process.env) => leg === "pi_opencode" ? await runSmoke(environment) : leg === "agent_protocols" ? requireManifest(environment) : (() => { throw new Error(`unsupported protocol agent leg: ${leg}`); })();

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const leg = process.argv[2];
    process.stdout.write(`${await runProtocolAgentLeg(leg)}\n`);
  } catch (error) {
    const detail = bounded(error?.stderr) || bounded(error?.stdout) || (error instanceof Error ? error.message : "runner failed");
    process.stderr.write(`protocol agent leg failed: ${detail}\n`);
    process.stdout.write(`${JSON.stringify({ status: "failed", reason: "C2_PROTOCOL_AGENT_EXECUTION_FAILED" })}\n`);
    process.exitCode = 1;
  }
}
