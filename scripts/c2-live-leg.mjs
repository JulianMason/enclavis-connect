/** Execute one raw C2 runner and adapt its observed output to C2-LIVE shape. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { adaptC2LegResult } from "./c2-live-adapters.mjs";

const execFileAsync = promisify(execFile);
const string = (value) => Object.prototype.toString.call(value) === "[object String]";
const record = (value) => Object.prototype.toString.call(value) === "[object Object]";
const bounded = (value) => string(value) ? value.trim().slice(-2_048) : "";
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
    const result = await execFileAsync(file, childArgs, { cwd: process.env.C2_LIVE_REPOSITORY_ROOT, env: process.env, timeout: Number(process.env.C2_LIVE_LEG_TIMEOUT_MS ?? 30 * 60 * 1_000), maxBuffer: 512 * 1024 });
    const raw = rawResult(result.stdout);
    if (!record(raw)) {
      const output = bounded(result.stdout); const reason = `${leg} raw runner did not return a JSON observation${output === "" ? "" : `: ${output}`}`;
      process.stdout.write(`${JSON.stringify(blocked(reason))}\n`);
    } else process.stdout.write(`${JSON.stringify(adaptC2LegResult(leg, raw, { rawEvidenceRoot: process.env.C2_LIVE_EVIDENCE_DIR, runId: process.env.C2_LIVE_RUN_ID }))}\n`);
  } catch (error) {
    const stderr = bounded(error?.stderr); const stdout = bounded(error?.stdout);
    const code = error?.code ?? error?.status ?? "unknown";
    process.stdout.write(`${JSON.stringify({ status: "failed", reason: `${leg} raw runner exited ${code}${stderr === "" ? "" : `; stderr=${stderr}`}${stdout === "" ? "" : `; stdout=${stdout}`}` })}\n`);
  }
}
