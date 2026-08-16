import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { currentLiveProofSchema, writeProof } from "../../scripts/c0-live.mjs";
process.env.ENCLAVIS_FIXTURE_IMPORT = "1";
const { makeBlocked, validateBare } = await import("./live-proof.test");
const { makeRichPass, validateSelected } = await import("./live-proof-negatives.test");

describe("production proof writer", () => {
  it.each(["pass", "fail", "blocked"])("writes and validates a %s staged bundle", (verdict) => {
    const fixture = verdict === "pass" ? makeRichPass() : makeBlocked();
    const inventoryPath = `${fixture.temp}/inventory-copy.json`;
    copyFileSync(`${fixture.bundle}/artifact_inventory.json`, inventoryPath);
    const manifestPath = `${fixture.bundle}/manifest.json`;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.schema = currentLiveProofSchema;
    manifest.verdict = verdict;
    if (verdict === "pass") { delete manifest.blockers; delete manifest.executed_attempts; delete manifest.unexecuted_requirements; }
    writeProof({ activeProofRoot: fixture.bundle, inventoryPath, evidence: manifest.evidence_files.map((entry: { path: string }) => entry.path), manifest });
    expect(JSON.parse(readFileSync(manifestPath, "utf8")).schema).toBe("LiveProofV4");
    try {
      if (verdict === "pass") expect(() => validateSelected(fixture)).not.toThrow();
      else if (verdict === "blocked") expect(() => validateBare(fixture)).not.toThrow();
      else expect(() => validateBare(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
});
