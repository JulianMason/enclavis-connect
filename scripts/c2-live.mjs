/**
 * Admit one C2-LIVE attempt against exact, physical C1 and C2 release bytes.
 *
 * Admission deliberately does not mark a live leg passed.  The later Desktop
 * journey records each observation through the durable run state; this seam
 * only refuses substituted predecessor or candidate artifacts before that
 * journey can mutate its disposable environment.
 */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { verifyC2UpgradePreflight } from "./c2-live-preflight.mjs";
import { createC2State } from "./c2-live-state.mjs";

const root = new URL("..", import.meta.url).pathname;
const argument = (name) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};
const assert = (condition, message) => { if (!condition) throw new Error(`C2-LIVE ${message}`); };
const isString = (value) => Object.prototype.toString.call(value) === "[object String]";
const currentCommit = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

export const admitC2LiveRun = ({ stateRoot, runId, c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot, verify = verifyC2UpgradePreflight }) => {
  for (const [name, value] of Object.entries({ stateRoot, runId, c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot })) assert(isString(value) && value.length > 0, `requires ${name}`);
  const commitSha = currentCommit();
  const preflight = verify({ c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot, currentCommit: commitSha });
  return createC2State({ stateRoot, runId, commitSha, preflight });
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const stateRoot = argument("--state-root") ?? process.env.C2_LIVE_STATE_ROOT ?? join(homedir(), ".cache", "ec", "c2-live");
  const runId = argument("--run-id");
  const c1ProofRoot = argument("--c1-proof-root");
  const c1ArtifactRoot = argument("--c1-artifact-root");
  const c2InventoryPath = argument("--c2-inventory") ?? join(root, "artifacts", "release-inventory.json");
  const c2ArtifactRoot = argument("--c2-artifact-root") ?? root;
  const state = admitC2LiveRun({ stateRoot, runId, c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot });
  process.stdout.write(`${JSON.stringify({ schema: "C2LiveAdmissionV1", status: "admitted", c2_live_claim: false, run_id: state.run_id, predecessor_artifact_set_sha256: state.predecessor_artifact_set_sha256, artifact_set_sha256: state.artifact_set_sha256 })}\n`);
}
