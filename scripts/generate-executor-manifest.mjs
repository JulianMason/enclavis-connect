import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifiedPinnedSources } from "./public-source-lib.mjs";
import { parsePresetRecords, parseSemanticBehaviorInventory, REQUIRED_BEHAVIOR_CATEGORIES } from "./executor-manifest-parser.mjs";

const root = new URL("..", import.meta.url).pathname;
const executor = verifiedPinnedSources().find((source) => source.name === "Executor");
if (!executor) throw new Error("Executor public source is not configured");

const common = (executorSource, entry) => {
  const owner = (() => {
    if (!entry.category.startsWith("behavior.")) return "Connections";
    if (entry.category === "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging") return "HostComposition";
    if (/executor\.e2e\..*(?:opencode|connect-handoff|mcp-client|real-agent|agent-session)/i.test(entry.capability_id)) return "AgentAccess";
    if (entry.category === "behavior.large_catalogue_real_agent" && /\.cli\.command\.(server|serverAdd|serverList|serverUse|serverRemove|serverRotateToken|login|logout|whoami)/.test(entry.capability_id)) return "Connections";
    if (entry.category === "behavior.policy_approval_auth_continuation" && /\.cli\.command\.(login|logout|whoami|serverRotateToken)/.test(entry.capability_id)) return "Connections";
    if (entry.category === "behavior.discovery") return "Connections";
    if (["behavior.qualified_search_describe_invoke", "behavior.policy_approval_auth_continuation", "behavior.quickjs_code_mode_deterministic_resume", "behavior.artifact_crud_mcp_apps", "behavior.large_catalogue_real_agent"].includes(entry.category)) return "Catalogue";
    throw new Error(`unclassified Connect owner for ${entry.capability_id}`);
  })();
  const sourceLocators = entry.locators.map(({ path, line, suffix }) => `${path}#L${line}${suffix}`);
  const unsupportedDeployment = /(?:windows|linux|docker|cloudflare)/i.test(entry.capability_id) || entry.locators.some(({ path }) => /(?:windows|linux|docker|cloudflare)/i.test(path));
  const delivery = unsupportedDeployment ? { delivery_task: "post-beta-unsupported" } : owner === "AgentAccess" ? { delivery_task: "C1", live_proof: "C1-LIVE" } : owner === "HostComposition" ? { delivery_task: "C5", live_proof: "C5-LIVE" } : /executor\.e2e\.e2e\.(?:cloud|hosted)\./i.test(entry.capability_id) ? { delivery_task: "C4", live_proof: "C4-LIVE" } : owner === "Connections" || ["openapi", "graphql", "mcp", "google_discovery", "microsoft_graph"].includes(entry.category) ? { delivery_task: "C2", live_proof: "C2-LIVE" } : { delivery_task: "C3", live_proof: "C3-LIVE" };
  return {
    capability_id: entry.capability_id,
    category: entry.category,
    source_locators: sourceLocators,
    shipped_reachable: false,
    disposition: "blocking_gap",
    connect_owner: owner,
    ...delivery,
    license_status: "not_shipped",
    evidence_refs: entry.locators.map(({ path, line }) =>
      `https://github.com/UsefulSoftwareCo/executor/blob/${executorSource.commit}/${path}#L${line}`),
  };
};

const extracted = [
  ...parsePresetRecords(executor.checkout),
  ...parseSemanticBehaviorInventory(executor.checkout),
];
const compareBytes = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const entries = extracted.map((entry) => common(executor, entry)).sort((a, b) => compareBytes(a.capability_id, b.capability_id));
const ids = new Set();
const locators = new Set();
for (const entry of entries) {
  if (ids.has(entry.capability_id)) throw new Error(`duplicate extracted capability id ${entry.capability_id}`);
  ids.add(entry.capability_id);
  for (const locator of entry.source_locators) {
    if (locators.has(locator)) throw new Error(`duplicate extracted source locator ${locator}`);
    locators.add(locator);
  }
}
for (const category of REQUIRED_BEHAVIOR_CATEGORIES) {
  if (!entries.some((entry) => entry.category === category)) throw new Error(`${category}: no semantic capability extracted`);
}

const base = {
  schema: "ExecutorCapabilityManifestV1",
  source_repository: executor.repository,
  source_commit: executor.commit,
  source_license_path: executor.license_path,
  source_license_digest: executor.license_digest,
  entries,
};
const manifest = { ...base, manifest_digest: createHash("sha256").update(JSON.stringify(base)).digest("hex") };
for (const path of ["fixtures/executor/ExecutorCapabilityManifestV1.json", "docs/source/executor-capability-manifest.json"]) {
  writeFileSync(join(root, path), `${JSON.stringify(manifest)}\n`);
}
console.log(`generated ${entries.length} semantic Executor capabilities from ${executor.commit}`);
