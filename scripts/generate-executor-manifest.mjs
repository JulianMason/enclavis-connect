import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const inventory = JSON.parse(readFileSync(join(root, "sources/executor-inventory.json"), "utf8"));
const sourceLicenseDigest = createHash("sha256").update(`${inventory.source_repository}@${inventory.source_commit}:${inventory.source_license}`).digest("hex");
const entries = [];
for (const [category, count] of Object.entries(inventory.counts)) {
  for (let index = 1; index <= count; index += 1) {
    const capabilityId = `${category}-${String(index).padStart(2, "0")}`;
    entries.push({
      capability_id: capabilityId,
      category,
      source_locators: [inventory.locators[category]],
      shipped_reachable: false,
      disposition: "blocking_gap",
      connect_owner: "Catalogue",
      delivery_task: "C2",
      live_proof: "C2-LIVE",
      license_status: "not_shipped",
      evidence_refs: [inventory.inventory_evidence, "docs/PLAN.md#103-executor-directory"],
    });
  }
}
const base = {
  schema: "ExecutorCapabilityManifestV1",
  source_repository: inventory.source_repository,
  source_commit: inventory.source_commit,
  source_license_digest: sourceLicenseDigest,
  entries,
};
const manifestDigest = createHash("sha256").update(JSON.stringify(base)).digest("hex");
const manifest = { ...base, manifest_digest: manifestDigest };
for (const path of ["fixtures/executor/ExecutorCapabilityManifestV1.json", "docs/source/executor-capability-manifest.json"]) {
  writeFileSync(join(root, path), `${JSON.stringify(manifest)}\n`);
}
