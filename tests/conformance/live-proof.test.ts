import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const inventoryDigest = (inventory: Record<string, unknown>) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));

const makeBlocked = () => {
  const temp = mkdtempSync(join(tmpdir(), "enclavis-live-proof-test-"));
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const inventory = { schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: sourceCommit, release_status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", resource_profile_sha256: sha(readFileSync(join(root, "docs/live-proof/resource-profile-v1.json"))), artifacts: [{ name: "DMG", relative_path: "artifacts/preview.dmg", sha256: sha("dmg") }, { name: "npm", relative_path: "artifacts/preview.tgz", sha256: sha("npm") }], daemon_sidecar_sha256: sha("sidecar"), ui_build_sha256: sha("ui"), sizes: { app_bytes: 1, dmg_bytes: 1, tauri_executable_bytes: 1, daemon_sidecar_bytes: 1, shared_ui_bytes: 1, ui_file_bytes: { "index.html": 1, "app.js": 0, "styles.css": 0, "refresh-controller.js": 0 } } };
  inventory.artifact_set_sha256 = inventoryDigest(inventory);
  const bundle = join(temp, "docs/live-proof/C0", inventory.artifact_set_sha256);
  mkdirSync(join(bundle, "evidence"), { recursive: true });
  const evidence = "Observed blocked execution boundary.\n";
  writeFileSync(join(bundle, "evidence/failure.json"), evidence);
  writeFileSync(join(bundle, "artifact_inventory.json"), `${JSON.stringify(inventory)}\n`);
  writeFileSync(join(bundle, "manifest.json"), `${JSON.stringify({ schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: sourceCommit, plan_sha256: sha("plan"), artifact_set_sha256: inventory.artifact_set_sha256, expires_at: "2099-01-01T00:00:00.000Z", operator: "test", started_at: "2026-01-01T00:00:00.000Z", finished_at: "2026-01-01T00:00:01.000Z", verdict: "blocked", blockers: [{ code: "TEST", detail: "not a pass", observedAt: "2026-01-01T00:00:00.000Z", executed: true }], executed_attempts: ["validator test"], unexecuted_requirements: ["live journey"], evidence_files: [{ path: "evidence/failure.json", sha256: sha(evidence) }] }, null, 2)}\n`);
  return { temp, docs: join(temp, "docs/live-proof"), bundle };
};

describe("C0-LIVE fail-closed validation", () => {
  it("accepts only an honestly blocked structural bundle", () => {
    const fixture = makeBlocked();
    try { expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs], { cwd: root, stdio: "pipe" })).not.toThrow(); }
    finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a typed upgrade from blocked to pass", () => {
    const fixture = makeBlocked();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.verdict = "pass";
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs], { cwd: root, stdio: "pipe" })).toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
});
