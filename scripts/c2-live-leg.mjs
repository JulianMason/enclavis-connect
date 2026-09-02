/** Execute one raw C2 runner and adapt its observed output to C2-LIVE shape. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { adaptC2LegResult } from "./c2-live-adapters.mjs";

const execFileAsync = promisify(execFile);
const integrationRoot = new URL("..", import.meta.url).pathname;
const string = (value) => Object.prototype.toString.call(value) === "[object String]";
const record = (value) => Object.prototype.toString.call(value) === "[object Object]";
const rawResult = (stdout) => {
  const line = stdout.trim().split("\n").reverse().find((candidate) => candidate.trim().length > 0);
  if (line === undefined) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
};

const blocked = (reason) => ({ status: "blocked", reason });
const args = process.argv.slice(2); const leg = args.shift();
const separator = args.indexOf("--"); const command = separator < 0 ? args : args.slice(separator + 1);
if (!string(leg) || command.length === 0) {
  process.stdout.write(`${JSON.stringify(blocked("C2 leg wrapper requires <leg> -- <raw runner command>"))}\n`);
} else {
  try {
    const [file, ...childArgs] = command;
    const result = await execFileAsync(file, childArgs, { cwd: integrationRoot, env: { ...process.env, C2_LIVE_REPOSITORY_ROOT: integrationRoot }, timeout: Number(process.env.C2_LIVE_LEG_TIMEOUT_MS ?? 30 * 60 * 1_000), maxBuffer: 512 * 1024 });
    const raw = rawResult(result.stdout);
    if (!record(raw)) {
      process.stdout.write(`${JSON.stringify(blocked("C2_LEG_OUTPUT_INVALID"))}\n`);
    } else process.stdout.write(`${JSON.stringify(adaptC2LegResult(leg, raw, { rawEvidenceRoot: process.env.C2_LIVE_EVIDENCE_DIR, runId: process.env.C2_LIVE_RUN_ID, admittedCommitSha: process.env.C2_LIVE_ADMITTED_COMMIT_SHA, admittedC1ArtifactSetSha256: process.env.C2_LIVE_ADMITTED_C1_ARTIFACT_SET_SHA256, admittedC2ArtifactSetSha256: process.env.C2_LIVE_ADMITTED_C2_ARTIFACT_SET_SHA256 }))}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ status: "failed", reason: "C2_LEG_EXECUTION_FAILED" })}\n`);
  }
}
