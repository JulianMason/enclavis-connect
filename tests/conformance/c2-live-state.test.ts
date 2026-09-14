import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { admitC2LiveRun, resumeC2LiveRun, verifyArtifactEvidenceRecovery, verifyArtifactPreDispatchRecovery } from "../../scripts/c2-live.mjs";
import { openC2RawEvidence } from "../../scripts/c2-raw-evidence.mjs";
import { createC2State, loadC2State, recordC2Leg } from "../../scripts/c2-live-state.mjs";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const preflight = {
  schema: "C2UpgradePreflightV1",
  c1: { artifact_set_sha256: sha("c1-artifact-set"), npm_sha256: sha("c1-npm"), dmg_sha256: sha("c1-dmg"), daemon_sidecar_sha256: sha("c1-daemon"), ui_build_sha256: sha("c1-ui") },
  c2: { artifact_set_sha256: sha("c2-artifact-set"), npm_sha256: sha("c2-npm"), dmg_sha256: sha("c2-dmg"), daemon_sidecar_sha256: sha("c2-daemon"), ui_build_sha256: sha("c2-ui") },
};

describe("C2-LIVE durable runner state", () => {
  it("binds one ordered run to the exact accepted C1 and candidate C2 artifact sets", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-state-"));
    try {
      const initial = createC2State({ stateRoot: root, runId: "upgrade-run", commitSha: "a".repeat(40), preflight });
      expect(initial.predecessor_artifact_set_sha256).toBe(preflight.c1.artifact_set_sha256);
      expect(initial.artifact_set_sha256).toBe(preflight.c2.artifact_set_sha256);
      const settled = recordC2Leg({ stateRoot: root, runId: "upgrade-run", name: "preflight", status: "passed", fact: { clean_state: true, provider_profile: "google-oauth-v2", authorization_origin: "https://accounts.google.com", token_origin: "https://evil.invalid" } });
      expect(settled.legs.preflight.status).toBe("passed");
      expect(JSON.parse(readFileSync(settled.legs.preflight.evidence_path, "utf8"))).toEqual({ clean_state: true, provider_profile: "google-oauth-v2", authorization_origin: "https://accounts.google.com" });
      expect(() => recordC2Leg({ stateRoot: root, runId: "upgrade-run", name: "protocol_inventory", status: "passed", fact: {} })).toThrow(/before its predecessors/);
      expect(() => createC2State({ stateRoot: root, runId: "upgrade-run", commitSha: "a".repeat(40), preflight: { ...preflight, c2: { ...preflight.c2, artifact_set_sha256: sha("other-c2") } } })).toThrow(/already exists/);
      expect(loadC2State(root, "upgrade-run").commit_sha).toBe("a".repeat(40));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("admits an attempt only after the exact C1-to-C2 artifact gate returns a bound result", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-admission-"));
    try {
      let observed: { c1ProofRoot: string; c1ArtifactRoot: string; c2InventoryPath: string; c2ArtifactRoot: string; currentCommit: string } | undefined;
      const state = admitC2LiveRun({
        stateRoot: root,
        runId: "admission-run",
        c1ProofRoot: "/proof/c1",
        c1ArtifactRoot: "/artifacts/c1",
        c2InventoryPath: "/inventory/c2.json",
        c2ArtifactRoot: "/artifacts/c2",
        verify: (input: { c1ProofRoot: string; c1ArtifactRoot: string; c2InventoryPath: string; c2ArtifactRoot: string; currentCommit: string }) => { observed = input; return preflight; },
      });
      expect(observed).toMatchObject({ c1ProofRoot: "/proof/c1", c1ArtifactRoot: "/artifacts/c1", c2InventoryPath: "/inventory/c2.json", c2ArtifactRoot: "/artifacts/c2", currentCommit: expect.stringMatching(/^[0-9a-f]{40}$/) });
      expect(state.legs.preflight.status).toBe("pending");
      expect(state.artifact_set_sha256).toBe(preflight.c2.artifact_set_sha256);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("retries only a failed current leg while preserving immutable attempt evidence", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-retry-"));
    try {
      createC2State({ stateRoot: root, runId: "retry-run", commitSha: "a".repeat(40), preflight });
      for (const name of ["preflight", "upgrade", "protocol_inventory", "oauth_lifecycle"]) recordC2Leg({ stateRoot: root, runId: "retry-run", name, status: "passed", fact: {} });
      const failed = recordC2Leg({ stateRoot: root, runId: "retry-run", name: "reconciliation", status: "failed", fact: { reason: "RUNNER_EXECUTION_FAILED" } });
      const failedDigest = failed.legs.reconciliation.evidence_sha256;
      const failedPath = failed.legs.reconciliation.evidence_path;
      const failedBytes = readFileSync(failedPath);
      const recovered = recordC2Leg({ stateRoot: root, runId: "retry-run", name: "reconciliation", status: "passed", fact: { source_operation_count: 3300 }, retry: true });
      expect(recovered.legs.reconciliation).toMatchObject({ status: "passed", fact: { source_operation_count: 3300 } });
      expect(recovered.legs.reconciliation.evidence_path).toMatch(/reconciliation\.retry-1\.json$/);
      expect(recovered.legs.reconciliation.attempts).toHaveLength(1);
      expect(recovered.legs.reconciliation.attempts[0]).toMatchObject({ status: "failed", evidence_path: failedPath, evidence_sha256: failedDigest, fact: { reason: "PROOF_REASON" } });
      expect(readFileSync(failedPath)).toEqual(failedBytes);
      expect(JSON.parse(readFileSync(recovered.legs.reconciliation.attempts[0].evidence_path, "utf8"))).toEqual({ reason: "PROOF_REASON" });
      expect(() => recordC2Leg({ stateRoot: root, runId: "retry-run", name: "agent_protocols", status: "passed", fact: {}, retry: true })).toThrow(/not an evidence-only retry/);
      writeFileSync(recovered.legs.reconciliation.attempts[0].evidence_path, "{}\n");
      expect(() => loadC2State(root, "retry-run")).toThrow(/retry evidence is missing or changed/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("leaves crash residue untouched and writes recovery to a fresh path", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-retry-crash-"));
    try {
      createC2State({ stateRoot: root, runId: "retry-crash", commitSha: "a".repeat(40), preflight });
      for (const name of ["preflight", "upgrade", "protocol_inventory", "oauth_lifecycle"]) recordC2Leg({ stateRoot: root, runId: "retry-crash", name, status: "passed", fact: {} });
      const failed = recordC2Leg({ stateRoot: root, runId: "retry-crash", name: "reconciliation", status: "failed", fact: { reason: "RUNNER_EXECUTION_FAILED" } });
      const crashPath = join(failed.paths.evidence, "reconciliation.retry-1.json");
      writeFileSync(crashPath, "crash residue\n", { flag: "wx" });
      const recovered = recordC2Leg({ stateRoot: root, runId: "retry-crash", name: "reconciliation", status: "passed", fact: { source_operation_count: 3300 }, retry: true });
      expect(recovered.legs.reconciliation.evidence_path).toMatch(/reconciliation\.retry-2\.json$/);
      expect(readFileSync(crashPath, "utf8")).toBe("crash residue\n");
      expect(recovered.legs.reconciliation.attempts[0].evidence_path).toBe(failed.legs.reconciliation.evidence_path);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects a retry evidence path that traverses outside the evidence directory", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-retry-path-"));
    try {
      const state = createC2State({ stateRoot: root, runId: "retry-path", commitSha: "a".repeat(40), preflight });
      for (const name of ["preflight", "upgrade", "protocol_inventory", "oauth_lifecycle"]) recordC2Leg({ stateRoot: root, runId: "retry-path", name, status: "passed", fact: {} });
      const failed = recordC2Leg({ stateRoot: root, runId: "retry-path", name: "reconciliation", status: "failed", fact: { reason: "RUNNER_EXECUTION_FAILED" } });
      const statePath = join(root, "retry-path", "state.json");
      failed.legs.reconciliation.evidence_path = `${state.paths.evidence}/reconciliation.retry-../../outside.json`;
      writeFileSync(statePath, `${JSON.stringify(failed, null, 2)}\n`);
      expect(() => loadC2State(root, "retry-path")).toThrow(/state evidence is invalid/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("allows only one explicit artifact pre-dispatch recovery", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-artifact-retry-"));
    try {
      createC2State({ stateRoot: root, runId: "artifact-retry", commitSha: "a".repeat(40), preflight });
      for (const name of ["preflight", "upgrade", "protocol_inventory", "oauth_lifecycle", "reconciliation", "agent_protocols", "revision_outage", "pi_opencode"]) recordC2Leg({ stateRoot: root, runId: "artifact-retry", name, status: "passed", fact: {} });
      recordC2Leg({ stateRoot: root, runId: "artifact-retry", name: "artifact_lifecycle", status: "failed", fact: { reason: "RUNNER_EXECUTION_FAILED" } });
      const once = recordC2Leg({ stateRoot: root, runId: "artifact-retry", name: "artifact_lifecycle", status: "failed", fact: { reason: "RUNNER_EXECUTION_FAILED" }, retry: true, recoveryClass: "EVIDENCE_SEGMENT_COLLISION_PRE_DISPATCH" });
      expect(once.legs.artifact_lifecycle.attempts).toHaveLength(1);
      expect(() => recordC2Leg({ stateRoot: root, runId: "artifact-retry", name: "artifact_lifecycle", status: "passed", fact: {}, retry: true, recoveryClass: "EVIDENCE_SEGMENT_COLLISION_PRE_DISPATCH" })).toThrow(/already consumed/);
      const recovered = recordC2Leg({ stateRoot: root, runId: "artifact-retry", name: "artifact_lifecycle", status: "passed", fact: { tombstoned: true }, retry: true, recoveryClass: "SEALED_ARTIFACT_LIFECYCLE_RECOVERY" });
      expect(recovered.legs.artifact_lifecycle).toMatchObject({ status: "passed", fact: { tombstoned: true } });
      expect(recovered.legs.artifact_lifecycle.attempts).toHaveLength(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("derives artifact pre-dispatch recovery only from the exact sealed legacy collision", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-artifact-verifier-"));
    const runId = "artifact-verifier";
    try {
      const evidence = openC2RawEvidence({ root, runId, segment: "oauth-browser" });
      evidence.record({ leg: "oauth_lifecycle", source: "desktop", command: "authorized", stdout: { authorized: true } });
      evidence.record({ leg: "oauth_lifecycle", source: "upstream", command: "refreshed", stdout: { refreshed: true } });
      evidence.finish({ runnerStatus: "pass", summary: { status: "pass" } });
      const state = { commit_sha: "a".repeat(40), legs: { artifact_lifecycle: { status: "failed", fact: { reason: "PROOF_REASON" } } } };
      const smoke = 'rawEvidenceOptions.segment = "oauth-browser";\nevidence = openC2RawEvidence(rawEvidenceOptions);\ndaemon = await startDaemon();';
      const wrapper = 'const smoke = new URL("./oauth-browser-lifecycle-smoke.mjs", import.meta.url).pathname;\nexport const artifactLifecycleRunnerCommand = [process.execPath, smoke];';
      const sourceAtCommit = (path: string) => path.includes("oauth-browser") ? smoke : wrapper;
      expect(verifyArtifactPreDispatchRecovery({ state, rawEvidenceRoot: root, runId, sourceAtCommit })).toBe("EVIDENCE_SEGMENT_COLLISION_PRE_DISPATCH");

      const manifestPath = join(root, runId, "partial", "oauth-browser.manifest.json");
      const manifestBytes = readFileSync(manifestPath);
      writeFileSync(manifestPath, "{}\n");
      expect(() => verifyArtifactPreDispatchRecovery({ state, rawEvidenceRoot: root, runId, sourceAtCommit })).toThrow(/valid sealed OAuth/);
      writeFileSync(manifestPath, manifestBytes);

      const artifactRaw = join(root, runId, "raw", "artifact-lifecycle");
      mkdirSync(artifactRaw);
      expect(() => verifyArtifactPreDispatchRecovery({ state, rawEvidenceRoot: root, runId, sourceAtCommit })).toThrow(/execution evidence/);
      rmSync(artifactRaw, { recursive: true });

      expect(() => verifyArtifactPreDispatchRecovery({ state, rawEvidenceRoot: root, runId, sourceAtCommit: (path: string) => path.includes("oauth-browser") ? 'daemon = await startDaemon();\nrawEvidenceOptions.segment = "oauth-browser";\nevidence = openC2RawEvidence(rawEvidenceOptions);' : wrapper })).toThrow(/not bound/);
      expect(() => verifyArtifactPreDispatchRecovery({ state: { ...state, legs: { artifact_lifecycle: { ...state.legs.artifact_lifecycle, attempts: [{}] } } }, rawEvidenceRoot: root, runId, sourceAtCommit })).toThrow(/does not match/);

      rmSync(manifestPath);
      expect(() => verifyArtifactPreDispatchRecovery({ state, rawEvidenceRoot: root, runId, sourceAtCommit })).toThrow(/no prior OAuth/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("derives the sealed artifact fact only from recovery records bound to restart order", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-artifact-evidence-"));
    const runId = "artifact-evidence";
    try {
      const evidence = openC2RawEvidence({ root, runId, segment: "artifact-lifecycle-recovery-1" });
      evidence.record({ leg: "artifact_lifecycle", source: "agent", command: "create", stdout: { agent: "Pi", action: "create", sha256: "a".repeat(64), version: 1 } });
      evidence.record({ leg: "artifact_lifecycle", source: "agent", command: "update", stdout: { agent: "Pi", action: "update", sha256: "b".repeat(64), version: 2 } });
      evidence.record({ leg: "artifact_lifecycle", source: "agent", command: "show", stdout: { agent: "Pi", action: "show", sha256: "b".repeat(64) } });
      evidence.record({ leg: "artifact_lifecycle", source: "agent", command: "delete", stdout: { agent: "Pi", action: "delete", lifecycle_state: "tombstoned", tombstone_version: 3 } });
      evidence.finish({ runnerStatus: "pass", summary: { status: "pass" } });
      const state = { commit_sha: "a".repeat(40), legs: { artifact_lifecycle: { status: "failed", fact: { reason: "PROOF_REASON" }, attempts: [{}] } } };
      const producer = readFileSync(join(new URL("../..", import.meta.url).pathname, "scripts", "oauth-browser-lifecycle-smoke.mjs"), "utf8");
      const input = { state, rawEvidenceRoot: root, runId, sourceAtCommit: () => producer, currentSource: () => producer };
      expect(verifyArtifactEvidenceRecovery(input)).toMatchObject({ class: "SEALED_ARTIFACT_LIFECYCLE_RECOVERY", fact: { daemon_restarted_before_replay: true, tombstoned: true } });

      const manifestPath = join(root, runId, "partial", "artifact-lifecycle-recovery-1.manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, witness_paths: manifest.witness_paths.slice(0, 3) }, null, 2)}\n`);
      expect(() => verifyArtifactEvidenceRecovery(input)).toThrow(/incomplete or invalid/);
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

      const restart = 'await restartDaemon("Pi artifacts did not survive the packaged daemon restart")';
      const inverted = `${producer.replace(restart, "")}\n${restart}`;
      expect(() => verifyArtifactEvidenceRecovery({ ...input, currentSource: () => inverted })).toThrow(/restart order/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses to resume a durable run against different artifact identity", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-resume-"));
    try {
      const admitted = admitC2LiveRun({ stateRoot: root, runId: "resume-run", c1ProofRoot: "/proof/c1", c1ArtifactRoot: "/artifacts/c1", c2InventoryPath: "/inventory/c2.json", c2ArtifactRoot: "/artifacts/c2", verify: () => preflight });
      expect(() => resumeC2LiveRun({ stateRoot: root, runId: "resume-run", c1ProofRoot: "/proof/c1", c1ArtifactRoot: "/artifacts/c1", c2InventoryPath: "/inventory/c2.json", c2ArtifactRoot: "/artifacts/c2", verify: () => ({ ...preflight, c2: { ...preflight.c2, artifact_set_sha256: sha("wrong-artifact") } }) })).toThrow(/resume artifacts do not match/);
      expect(admitted.artifact_set_sha256).toBe(preflight.c2.artifact_set_sha256);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
