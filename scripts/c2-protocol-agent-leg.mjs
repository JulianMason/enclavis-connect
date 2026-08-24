/**
 * Concrete C2 agent legs backed by the one real protocol integration journey.
 *
 * `pi_opencode` owns execution of the packaged browser smoke.  The later
 * `agent_protocols` leg consumes its run-scoped raw manifest; it never reruns
 * the journey or counts the protocol-inventory observations a second time.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const smoke = new URL("./c2-protocol-integration-smoke.mjs", import.meta.url).pathname;
const bounded = (value) => Object.prototype.toString.call(value) === "[object String]" ? value.trim().slice(-2_048) : "";

export const protocolAgentRunnerCommand = (leg) => [process.execPath, new URL(import.meta.url).pathname, leg];

const runSmoke = async (environment) => {
  const result = await execFileAsync(process.execPath, [smoke], {
    cwd: environment.C2_LIVE_REPOSITORY_ROOT,
    env: { ...environment, C2_LIVE_AGENT_IDS: "pi,opencode" },
    timeout: Number(environment.C2_LIVE_LEG_TIMEOUT_MS ?? 30 * 60 * 1_000),
    maxBuffer: 512 * 1024,
  });
  return result.stdout;
};

const requireManifest = (environment) => {
  const root = environment.C2_LIVE_EVIDENCE_DIR;
  const runId = environment.C2_LIVE_RUN_ID;
  if (Object.prototype.toString.call(root) !== "[object String]" || Object.prototype.toString.call(runId) !== "[object String]") throw new Error("agent_protocols requires C2_LIVE_EVIDENCE_DIR and C2_LIVE_RUN_ID");
  const manifest = join(root, runId, "partial", "protocol-integration.manifest.json");
  if (!existsSync(manifest)) throw new Error("agent_protocols requires the completed protocol-integration raw manifest from pi_opencode");
  return JSON.stringify({ status: "pass", evidence_segment: "protocol-integration" });
};

export const runProtocolAgentLeg = async (leg, environment = process.env) => leg === "pi_opencode" ? runSmoke(environment) : leg === "agent_protocols" ? requireManifest(environment) : (() => { throw new Error(`unsupported protocol agent leg: ${leg}`); })();

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const leg = process.argv[2];
    process.stdout.write(`${await runProtocolAgentLeg(leg)}\n`);
  } catch (error) {
    const detail = bounded(error?.stderr) || bounded(error?.stdout) || (error instanceof Error ? error.message : "runner failed");
    process.stderr.write(`protocol agent leg failed: ${detail}\n`);
    process.exitCode = 1;
  }
}
