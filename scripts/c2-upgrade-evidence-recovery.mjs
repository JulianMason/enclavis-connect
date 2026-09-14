import { openC2RawEvidence } from "./c2-raw-evidence.mjs";
import { verifyC2UpgradePreflight } from "./c2-live-preflight.mjs";
import { adaptUpgradeResult } from "./c2-live-adapters.mjs";
import { loadC2State } from "./c2-live-state.mjs";
import { runPackagedUpgrade } from "./c2-packaged-upgrade-smoke.mjs";

const root = new URL("..", import.meta.url).pathname;
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const required = (name) => { const value = process.env[name]; assert(typeof value === "string" && value.length > 0, `upgrade evidence recovery requires ${name}`); return value; };
const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export const runC2UpgradeEvidenceRecovery = async () => {
  const rawEvidenceRoot = required("C2_LIVE_EVIDENCE_DIR");
  const stateRoot = required("C2_LIVE_STATE_ROOT");
  const runId = required("C2_LIVE_RUN_ID");
  const commitSha = required("C2_LIVE_ADMITTED_COMMIT_SHA");
  const c1ProofRoot = required("C2_LIVE_C1_PROOF_ROOT");
  const c1ArtifactRoot = required("C2_LIVE_C1_ARTIFACT_ROOT");
  const c2InventoryPath = required("C2_LIVE_C2_INVENTORY_PATH");
  const c2ArtifactRoot = required("C2_LIVE_C2_ARTIFACT_ROOT");
  const state = loadC2State(stateRoot, runId);
  assert(Object.values(state.legs).every((leg) => leg.status === "passed"), "upgrade evidence recovery requires a completed passed run");
  assert(state.commit_sha === commitSha, "upgrade evidence recovery source commit differs from the admitted run");
  const evidence = openC2RawEvidence({ root: rawEvidenceRoot, runId, segment: "upgrade-recovery-2" });
  try {
    const preflight = verifyC2UpgradePreflight({ c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot, currentCommit: commitSha });
    assert(state.predecessor_artifact_set_sha256 === preflight.c1.artifact_set_sha256 && state.artifact_set_sha256 === preflight.c2.artifact_set_sha256 && state.daemon_sidecar_sha256 === preflight.c2.daemon_sidecar_sha256, "upgrade evidence recovery artifacts differ from the admitted run");
    assert(sameJson(state.legs.preflight.fact, { clean_state: true, c1_live_accepted: true, predecessor_artifact_set_sha256: preflight.c1.artifact_set_sha256 }), "upgrade evidence recovery preflight differs from durable state");
    evidence.record({ leg: "preflight", source: "system", command: "verify exact C1 predecessor and C2 candidate artifacts", stdout: state.legs.preflight.fact });
    const result = await runPackagedUpgrade({
      c1ArtifactRoot,
      c1InventoryPath: `${c1ProofRoot}/artifact_inventory.json`,
      c2ArtifactRoot,
      c2InventoryPath,
      observePhase: (fact) => evidence.record({ leg: "upgrade", source: "desktop", command: `physical packaged ${fact.live_stage} post-assertion`, stdout: fact }),
    });
    const adapted = adaptUpgradeResult(result, { admittedCommitSha: commitSha, admittedC1ArtifactSetSha256: preflight.c1.artifact_set_sha256, admittedC2ArtifactSetSha256: preflight.c2.artifact_set_sha256 });
    assert(adapted.status === "pass" && sameJson(adapted.fact, state.legs.upgrade.fact), "physical C1-to-C2 upgrade recovery differs from durable state");
    evidence.finish({ runnerStatus: "pass", summary: { status: "pass", ...adapted.fact } });
    return { status: "pass", evidence_segment: "upgrade-recovery-2" };
  } catch (error) {
    try { evidence.finish({ runnerStatus: "fail", summary: { status: "fail", reason: "UPGRADE_EVIDENCE_RECOVERY_FAILED" } }); } catch { /* preserve the original bounded failure */ }
    throw error;
  }
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try { process.stdout.write(`${JSON.stringify(await runC2UpgradeEvidenceRecovery())}\n`); }
  catch { process.stdout.write(`${JSON.stringify({ status: "failed", reason: "UPGRADE_EVIDENCE_RECOVERY_FAILED" })}\n`); process.exitCode = 1; }
}
