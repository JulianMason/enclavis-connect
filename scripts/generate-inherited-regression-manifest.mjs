import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const proofRoot = join(root, "docs/live-proof");
const outputPath = join(root, "artifacts/inherited-regression-manifest.json");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const digest = (value) => /^[0-9a-f]{64}$/.test(value ?? "");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const milestoneNames = ["C0", "C1", "C2", "C3", "C3H", "C4"];
const passManifests = [];
for (const milestone of milestoneNames) {
  const directory = join(proofRoot, milestone);
  if (!existsSync(directory)) continue;
  const candidates = [];
  const visit = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile() && entry.name === "manifest.json") candidates.push(child);
    }
  };
  visit(directory);
  const accepted = candidates.map((path) => ({ path, manifest: readJson(path) })).filter(({ manifest }) => manifest.verdict === "pass" && digest(manifest.artifact_set_sha256));
  accepted.sort((a, b) => String(b.manifest.finished_at ?? "").localeCompare(String(a.manifest.finished_at ?? "")));
  if (accepted[0] !== undefined) passManifests.push({ milestone, ...accepted[0] });
}
const inventoryPath = existsSync(join(root, "artifacts/c5-release-inventory.json")) ? join(root, "artifacts/c5-release-inventory.json") : join(root, "artifacts/release-inventory.json");
const inventory = readJson(inventoryPath);
if (!["ReleaseArtifactInventoryV3", "ReleaseArtifactInventoryV1"].includes(inventory.schema) || !digest(inventory.artifact_set_sha256)) throw new Error("inherited regression generation requires the current content-bound release inventory");
const assertions = [];
const seen = new Set();
for (const selected of passManifests) {
  for (const evidence of selected.manifest.evidence_files ?? []) {
    if (typeof evidence.path !== "string" || !digest(evidence.sha256)) throw new Error(`${selected.milestone} contains malformed evidence metadata`);
    const id = `${selected.milestone}:${selected.manifest.artifact_set_sha256}:${evidence.path}`;
    if (seen.has(id)) throw new Error(`duplicate inherited assertion ${id}`);
    seen.add(id);
    assertions.push({
      assertion_id: id,
      historical_milestone: selected.milestone,
      historical_artifact_set_sha256: selected.manifest.artifact_set_sha256,
      evidence_path: evidence.path,
      historical_evidence_sha256: evidence.sha256,
      mapping: "current_artifact_rerun",
      current_artifact_set_sha256: inventory.artifact_set_sha256,
    });
  }
}
const transitions = [
  { transition: "C0_ad_hoc_to_C5_Developer_ID", from: "C0 ad-hoc verification", to: "C5 Developer ID signing/notarization", status: "declared" },
  { transition: "C2_NoToolkitPolicyContextV1_to_C3_ToolkitPolicyContextV1", from: "C2 NoToolkitPolicyContextV1", to: "C3 ToolkitPolicyContextV1", status: "declared" },
  { transition: "C2_sdk_surface_to_final_additive_exports", from: "C2 contracts/testing SDK surface", to: "final additive SDK export map", status: "declared" },
];
const missingHistoricalMilestones = milestoneNames.filter((milestone) => !passManifests.some((entry) => entry.milestone === milestone));
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const output = {
  schema: "InheritedRegressionManifestV1",
  release_line: readJson(join(root, "packages/connect/package.json")).version,
  source_commit: sourceCommit,
  current_artifact_set_sha256: inventory.artifact_set_sha256,
  historical_bundles: passManifests.map(({ milestone, manifest }) => ({ milestone, artifact_set_sha256: manifest.artifact_set_sha256, manifest_sha256: sha256(JSON.stringify(manifest)) })),
  assertions,
  transitions,
  coverage: { mapped_assertion_count: assertions.length, duplicate_assertion_count: 0, missing_historical_milestones: missingHistoricalMilestones, status: missingHistoricalMilestones.length === 0 ? "complete" : "incomplete_pending_historical_bundles" },
  external_release_blockers: ["Developer ID Application certificate", "Apple notarization credentials", "updater signing key and publication endpoint"],
};
writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`);
console.log(JSON.stringify({ status: "inherited-regression-manifest-generated", output: outputPath, assertion_count: assertions.length, missing_historical_milestones: missingHistoricalMilestones }, null, 2));
