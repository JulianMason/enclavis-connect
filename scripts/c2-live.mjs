/**
 * Admit one C2-LIVE attempt against exact, physical C1 and C2 release bytes.
 *
 * Admission deliberately does not mark a live leg passed.  The later Desktop
 * journey records each observation through the durable run state; this seam
 * only refuses substituted predecessor or candidate artifacts before that
 * journey can mutate its disposable environment.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { adaptRawEvidenceRecords } from "./c2-raw-evidence.mjs";
import { adaptArtifactLifecycleEvidence, adaptArtifactLifecycleRecords } from "./c2-live-adapters.mjs";
import { verifyC2UpgradePreflight } from "./c2-live-preflight.mjs";
import { createC2State, loadC2State } from "./c2-live-state.mjs";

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

export const verifyArtifactPreDispatchRecovery = ({ state, rawEvidenceRoot, runId, sourceAtCommit = (path) => execFileSync("git", ["show", `${state.commit_sha}:${path}`], { cwd: root, encoding: "utf8" }) }) => {
  assert(state.legs?.artifact_lifecycle?.status === "failed" && state.legs.artifact_lifecycle.attempts === undefined && JSON.stringify(state.legs.artifact_lifecycle.fact) === JSON.stringify({ reason: "PROOF_REASON" }), "artifact pre-dispatch recovery does not match the failed state");
  const runRoot = join(rawEvidenceRoot, runId);
  assert(existsSync(join(runRoot, "partial", "oauth-browser.manifest.json")), "artifact pre-dispatch recovery has no prior OAuth evidence collision");
  const oauthRecords = adaptRawEvidenceRecords({ rawEvidenceRoot, runId, leg: "oauth_lifecycle" });
  assert(oauthRecords.some(({ witness }) => witness.source === "desktop") && oauthRecords.some(({ witness }) => witness.source === "upstream"), "artifact pre-dispatch recovery has no valid sealed OAuth evidence collision");
  assert(!existsSync(join(runRoot, "partial", "artifact-lifecycle.manifest.json")) && !existsSync(join(runRoot, "raw", "artifact-lifecycle")) && !existsSync(join(runRoot, "evidence", "artifact-lifecycle")), "artifact pre-dispatch recovery found artifact lifecycle execution evidence");
  const smokeSource = sourceAtCommit("scripts/oauth-browser-lifecycle-smoke.mjs");
  const wrapperSource = sourceAtCommit("scripts/c2-artifact-lifecycle-leg.mjs");
  const collision = smokeSource.indexOf('rawEvidenceOptions.segment = "oauth-browser"');
  const evidenceOpen = smokeSource.indexOf("openC2RawEvidence(rawEvidenceOptions)");
  const firstDaemonStart = smokeSource.indexOf("daemon = await startDaemon()");
  assert(collision >= 0 && evidenceOpen > collision && firstDaemonStart > evidenceOpen && !smokeSource.includes("C2_LIVE_EVIDENCE_SEGMENT") && wrapperSource.includes('new URL("./oauth-browser-lifecycle-smoke.mjs"') && wrapperSource.includes("artifactLifecycleRunnerCommand") && !wrapperSource.includes("C2_LIVE_EVIDENCE_SEGMENT"), "artifact pre-dispatch recovery is not bound to the admitted evidence-segment collision");
  return "EVIDENCE_SEGMENT_COLLISION_PRE_DISPATCH";
};

const artifactProducerOrderIsBound = (source) => {
  const needles = [
    'command: "Pi created an immutable binary artifact through Connect"',
    'command: "Pi created the next immutable binary artifact version through Connect"',
    'await restartDaemon("Pi artifacts did not survive the packaged daemon restart")',
    "const artifactRestartTicket",
    "await navigateAndObserve(observer, `${artifactRestartTicket.origin}/#ticket=${artifactRestartTicket.ticket}`",
    'const showTranscript = await piArtifactCommand("enclavis_connect_artifact_show"',
    'assertPiArtifactTool(showTranscript, "enclavis_connect_artifact_show")',
    'command: "Pi replayed the exact immutable artifact bytes after a packaged daemon restart"',
    'const deleteTranscript = await piArtifactCommand("enclavis_connect_artifact_delete"',
    'if (rows.length !== 3 || rows[0]?.sha256 !== digest(first)',
    'command: "Pi tombstoned the immutable artifact through Connect"',
  ];
  let position = -1;
  for (const needle of needles) {
    const next = source.indexOf(needle, position + 1);
    if (next < 0) return false;
    position = next;
  }
  return true;
};

export const verifyArtifactEvidenceRecovery = ({ state, rawEvidenceRoot, runId, sourceAtCommit = () => execFileSync("git", ["show", `${state.commit_sha}:scripts/oauth-browser-lifecycle-smoke.mjs`], { cwd: root, encoding: "utf8" }), currentSource = () => readFileSync(join(root, "scripts", "oauth-browser-lifecycle-smoke.mjs"), "utf8") }) => {
  assert(state.legs?.artifact_lifecycle?.status === "failed" && state.legs.artifact_lifecycle.attempts?.length === 1 && JSON.stringify(state.legs.artifact_lifecycle.fact) === JSON.stringify({ reason: "PROOF_REASON" }), "artifact evidence recovery does not match the settled attempt history");
  assert(existsSync(join(rawEvidenceRoot, runId, "partial", "artifact-lifecycle-recovery-1.manifest.json")), "artifact evidence recovery segment is absent");
  const observations = adaptRawEvidenceRecords({ rawEvidenceRoot, runId, leg: "artifact_lifecycle" }).filter((entry) => entry.segment === "artifact-lifecycle-recovery-1");
  const adapted = adaptArtifactLifecycleRecords(observations, { allowSourceBoundRestartProjection: true });
  assert(adapted.status === "pass", "artifact evidence recovery segment is incomplete or invalid");
  assert(artifactProducerOrderIsBound(sourceAtCommit()) && artifactProducerOrderIsBound(currentSource()), "artifact evidence recovery is not bound to the producer restart order");
  return { class: "SEALED_ARTIFACT_LIFECYCLE_RECOVERY", fact: { ...adapted.fact, daemon_restarted_before_replay: true } };
};

export const resumeC2LiveRun = ({ stateRoot, runId, c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot, rawEvidenceRoot, artifactPreDispatchRecovery = false, artifactEvidenceRecovery = false, verify = verifyC2UpgradePreflight }) => {
  for (const [name, value] of Object.entries({ stateRoot, runId, c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot })) assert(isString(value) && value.length > 0, `requires ${name}`);
  const commitSha = currentCommit();
  const preflight = verify({ c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot, currentCommit: commitSha });
  const state = loadC2State(stateRoot, runId);
  assert(state.commit_sha === commitSha, "resume source commit does not match the admitted run");
  assert(state.predecessor_artifact_set_sha256 === preflight.c1.artifact_set_sha256 && state.artifact_set_sha256 === preflight.c2.artifact_set_sha256 && state.daemon_sidecar_sha256 === preflight.c2.daemon_sidecar_sha256, "resume artifacts do not match the admitted run");
  assert(!(artifactPreDispatchRecovery && artifactEvidenceRecovery), "choose only one artifact recovery class");
  const recovery = artifactPreDispatchRecovery ? { class: verifyArtifactPreDispatchRecovery({ state, rawEvidenceRoot, runId }) } : artifactEvidenceRecovery ? verifyArtifactEvidenceRecovery({ state, rawEvidenceRoot, runId }) : undefined;
  return recovery === undefined ? state : { ...state, recovery: { artifact_lifecycle: recovery } };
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
