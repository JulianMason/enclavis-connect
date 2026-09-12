import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const currentCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const inventory = (setSeed: string, commit = currentCommit) => {
  const npm = `npm-${setSeed}`; const dmg = `dmg-${setSeed}`;
  const value = { schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: commit, release_status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", resource_profile_sha256: sha(`resource-${setSeed}`), artifacts: [{ relative_path: `artifacts/${setSeed}.tgz`, sha256: sha(npm) }, { relative_path: `artifacts/${setSeed}.dmg`, sha256: sha(dmg) }], app_executable_sha256: sha(`app-${setSeed}`), daemon_sidecar_sha256: sha(`daemon-${setSeed}`), ui_build_sha256: sha(`ui-${setSeed}`), sizes: {} };
  value.artifact_set_sha256 = sha(JSON.stringify(value));
  return { value, npm, dmg };
};
const writeRelease = (base: string, release: ReturnType<typeof inventory>) => { mkdirSync(join(base, "artifacts"), { recursive: true }); writeFileSync(join(base, release.value.artifacts[0].relative_path), release.npm); writeFileSync(join(base, release.value.artifacts[1].relative_path), release.dmg); };

describe("C2-LIVE upgrade preflight", () => {
  it("validates the C1 proof with the physical C1 source", async () => {
    const { validateAcceptedC1 } = await import("../../scripts/c2-live-preflight.mjs"); const calls: unknown[][] = [];
    validateAcceptedC1({ proofRoot: "/proof/docs/live-proof/C1/accepted", artifactRoot: "/releases/c1", exec: (...args: unknown[]) => { calls.push(args); } });
    expect(calls).toEqual([[process.execPath, ["/releases/c1/scripts/validate-live-proof.mjs", "/proof/docs/live-proof", "--milestone", "C1-LIVE", "--require-pass", "--bundle-root", "/proof/docs/live-proof/C1/accepted", "--artifact-root", "/releases/c1"], { cwd: "/releases/c1", stdio: "pipe" }]]);
  });
  it("requires distinct, hash-matched accepted C1 and current C2 release bytes", async () => {
    const temp = mkdtempSync(join(tmpdir(), "enclavis-c2-upgrade-")); const c1Root = join(temp, "c1"); const c2Root = join(temp, "c2"); const proof = join(temp, "docs/live-proof/C1/accepted"); const c1 = inventory("c1"); const c2 = inventory("c2");
    try {
      writeRelease(c1Root, c1); writeRelease(c2Root, c2); mkdirSync(proof, { recursive: true }); writeFileSync(join(proof, "artifact_inventory.json"), JSON.stringify(c1.value)); writeFileSync(join(proof, "manifest.json"), JSON.stringify({ schema: "LiveProofC1V1", milestone: "C1-LIVE", verdict: "pass", artifact_set_sha256: c1.value.artifact_set_sha256 })); const c2Inventory = join(c2Root, "release-inventory.json"); writeFileSync(c2Inventory, JSON.stringify(c2.value));
      const { verifyC2UpgradePreflight } = await import("../../scripts/c2-live-preflight.mjs"); const result = verifyC2UpgradePreflight({ c1ProofRoot: proof, c1ArtifactRoot: c1Root, c2InventoryPath: c2Inventory, c2ArtifactRoot: c2Root, validateC1: () => undefined });
      expect(result).toMatchObject({ schema: "C2UpgradePreflightV1", c1: { artifact_set_sha256: c1.value.artifact_set_sha256, npm_sha256: c1.value.artifacts[0].sha256 }, c2: { artifact_set_sha256: c2.value.artifact_set_sha256, dmg_sha256: c2.value.artifacts[1].sha256 } });
      writeFileSync(join(c1Root, c1.value.artifacts[0].relative_path), "substituted"); expect(() => verifyC2UpgradePreflight({ c1ProofRoot: proof, c1ArtifactRoot: c1Root, c2InventoryPath: c2Inventory, c2ArtifactRoot: c2Root, validateC1: () => { throw new Error("validator should not run after an artifact mismatch"); } })).toThrow(/artifact digest differs from inventory/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
