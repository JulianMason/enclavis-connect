import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { admitC2LiveRun } from "../../scripts/c2-live.mjs";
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
        commitSha: "b".repeat(40),
        c1ProofRoot: "/proof/c1",
        c1ArtifactRoot: "/artifacts/c1",
        c2InventoryPath: "/inventory/c2.json",
        c2ArtifactRoot: "/artifacts/c2",
        verify: (input: { c1ProofRoot: string; c1ArtifactRoot: string; c2InventoryPath: string; c2ArtifactRoot: string; currentCommit: string }) => { observed = input; return preflight; },
      });
      expect(observed).toMatchObject({ c1ProofRoot: "/proof/c1", c1ArtifactRoot: "/artifacts/c1", c2InventoryPath: "/inventory/c2.json", c2ArtifactRoot: "/artifacts/c2", currentCommit: "b".repeat(40) });
      expect(state.legs.preflight.status).toBe("pending");
      expect(state.artifact_set_sha256).toBe(preflight.c2.artifact_set_sha256);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
