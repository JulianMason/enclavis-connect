import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { verifiedPinnedSources } from "./public-source-lib.mjs";

const root = new URL("..", import.meta.url).pathname;
const executor = verifiedPinnedSources().find((source) => source.name === "Executor");
if (!executor) throw new Error("Executor public source is not configured");
const sourceFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", executor.commit], { cwd: executor.checkout, encoding: "utf8" }).trim().split("\n").filter(Boolean);
const readSource = (path) => readFileSync(join(executor.checkout, path), "utf8");
const lineOf = (content, offset) => content.slice(0, offset).split("\n").length;
const evidence = (path, line) => `https://github.com/UsefulSoftwareCo/executor/blob/${executor.commit}/${path}#L${line}`;
const common = (capabilityId, category, path, line, locatorSuffix = "") => ({
  capability_id: capabilityId,
  category,
  source_locators: [`${path}#L${line}${locatorSuffix}`],
  shipped_reachable: false,
  disposition: "blocking_gap",
  connect_owner: category.startsWith("behavior.") ? "Catalogue" : "Catalogue",
  delivery_task: category.startsWith("behavior.") ? "C2-C3" : "C2",
  live_proof: category.startsWith("behavior.") ? "C2-C3-LIVE" : "C2-LIVE",
  license_status: "not_shipped",
  evidence_refs: [evidence(path, line)],
});

const presetFiles = [
  ["openapi", "packages/plugins/openapi/src/sdk/presets.ts"],
  ["graphql", "packages/plugins/graphql/src/sdk/presets.ts"],
  ["mcp", "packages/plugins/mcp/src/sdk/presets.ts"],
  ["google_discovery", "packages/plugins/openapi/src/providers/google/presets.ts"],
  ["microsoft_graph", "packages/plugins/openapi/src/providers/microsoft/presets.ts"],
];
const entries = [];
for (const [category, path] of presetFiles) {
  const content = readSource(path);
  const matches = [...content.matchAll(/\bid:\s*["']([^"']+)["']/g)];
  if (matches.length === 0) throw new Error(`${path}: no stable preset record ids extracted`);
  for (const match of matches) entries.push(common(`${category}:${match[1]}`, category, path, lineOf(content, match.index ?? 0)));
}

const behaviorRules = [
  ["behavior.discovery", /discover|discovery|preset/i],
  ["behavior.qualified_search_describe_invoke", /search|describe|invoke|catalogue/i],
  ["behavior.policy_approval_auth_continuation", /approval|authorize|authorization|elicitation|continuation|resume/i],
  ["behavior.quickjs_code_mode_deterministic_resume", /quickjs|code[- ]mode|deterministic.*resume/i],
  ["behavior.artifact_crud_mcp_apps", /artifact|mcp[- ]app|mcp_apps/i],
  ["behavior.large_catalogue_real_agent", /pagination|large.*catalog|real[-_ ]agent|agent.*real|reachable/i],
  ["behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging", /(^apps\/(cli|desktop|cloud|host-selfhost|host-cloudflare)\/)|Dockerfile|cloudflare|publish-selfhost-docker/i],
];
for (const [category, pattern] of behaviorRules) {
  let found = 0;
  for (const path of sourceFiles) {
    if (!/\.(ts|tsx|js|mjs|json|yml|yaml|md|toml|Dockerfile)$/.test(path) && !path.endsWith("Dockerfile")) continue;
    let content;
    try { content = readSource(path); } catch { continue; }
    const match = content.match(pattern);
    if (!match) continue;
    entries.push(common(`${category}:${path}`, category, path, lineOf(content, match.index ?? 0), `:${category}`));
    found += 1;
  }
  if (found === 0) throw new Error(`${category}: required shipped behavior category has no public source match`);
}

entries.sort((a, b) => a.capability_id.localeCompare(b.capability_id));
const ids = new Set();
const locators = new Set();
for (const entry of entries) {
  if (ids.has(entry.capability_id)) throw new Error(`duplicate extracted capability id ${entry.capability_id}`);
  if (locators.has(entry.source_locators[0])) throw new Error(`duplicate extracted source locator ${entry.source_locators[0]}`);
  ids.add(entry.capability_id);
  locators.add(entry.source_locators[0]);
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
console.log(`generated ${entries.length} Executor entries from ${executor.commit}`);
