import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCommands, parseMcpTools, parsePresetDirectoryRecords, parseSemanticBehaviorInventory } from "../../scripts/executor-manifest-parser.mjs";

const executorRoot = ".cache/public-sources/executor";
const behaviorCategories = [
  "behavior.discovery",
  "behavior.qualified_search_describe_invoke",
  "behavior.policy_approval_auth_continuation",
  "behavior.quickjs_code_mode_deterministic_resume",
  "behavior.artifact_crud_mcp_apps",
  "behavior.large_catalogue_real_agent",
  "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging",
];

describe("source-generated Executor manifest", () => {
  it("generates the complete attributed preset directory without claiming unavailable provider flows", () => {
    const directory = JSON.parse(readFileSync("fixtures/executor/ExecutorPresetDirectoryV1.json", "utf8"));
    expect(directory.schema).toBe("ExecutorPresetDirectoryV1");
    expect(directory.source_commit).toBe("d572658d74097917412256f10a3ea2e3974f44dd");
    expect(directory.records).toHaveLength(86);
    expect(directory.records.filter((entry: { category: string }) => entry.category === "openapi")).toHaveLength(19);
    expect(directory.records.filter((entry: { category: string }) => entry.category === "graphql")).toHaveLength(5);
    expect(directory.records.filter((entry: { category: string }) => entry.category === "mcp")).toHaveLength(14);
    expect(directory.records.filter((entry: { category: string }) => entry.category === "google_discovery")).toHaveLength(21);
    expect(directory.records.filter((entry: { category: string }) => entry.category === "microsoft_graph")).toHaveLength(27);
    expect(directory.records.filter((entry: { disposition: string }) => entry.disposition === "ported_with_attribution")).toHaveLength(36);
    expect(directory.records.filter((entry: { disposition: string }) => entry.disposition === "unsupported_with_gap")).toHaveLength(50);
    expect(directory.records.every((entry: { source_locator: string; attribution: { commit: string; evidence_ref: string } }) => entry.source_locator.includes("#L") && entry.attribution.commit === directory.source_commit && entry.attribution.evidence_ref.includes(entry.source_locator))).toBe(true);
    expect(directory.records.filter((entry: { disposition: string }) => entry.disposition === "ported_with_attribution").every((entry: { source?: string }) => typeof entry.source === "string" && !/[?#]/.test(entry.source))).toBe(true);
    expect(directory.records.find((entry: { capability_id: string }) => entry.capability_id === "mcp:chrome-devtools")).toMatchObject({ disposition: "unsupported_with_gap", gap: "local_stdio_transport_not_supported" });
    expect(directory.records.find((entry: { capability_id: string }) => entry.capability_id === "google_discovery:google-calendar")).toMatchObject({ disposition: "unsupported_with_gap", gap: "provider_oauth_preset_not_yet_owned" });
    const { directory_digest: _digest, ...base } = directory;
    expect(createHash("sha256").update(JSON.stringify(base)).digest("hex")).toBe(directory.directory_digest);
    expect(parsePresetDirectoryRecords(executorRoot).map((entry) => entry.capability_id)).toEqual(directory.records.map((entry: { capability_id: string }) => entry.capability_id));
  });

  it("contains the exact pinned preset records and required behavior inventory", () => {
    const manifest = JSON.parse(readFileSync("fixtures/executor/ExecutorCapabilityManifestV1.json", "utf8"));
    expect(manifest.source_commit).toBe("d572658d74097917412256f10a3ea2e3974f44dd");
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "openapi")).toHaveLength(19);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "graphql")).toHaveLength(5);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "mcp")).toHaveLength(14);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "google_discovery")).toHaveLength(21);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "microsoft_graph")).toHaveLength(27);
    for (const category of behaviorCategories) expect(manifest.entries.some((entry: { category: string }) => entry.category === category)).toBe(true);
    const semantic = parseSemanticBehaviorInventory(executorRoot);
    const manifestBehaviorIds = manifest.entries.filter((entry: { category: string }) => entry.category.startsWith("behavior.")).map((entry: { capability_id: string }) => entry.capability_id).sort();
    expect(manifestBehaviorIds).toEqual(semantic.map((entry) => entry.capability_id).sort());
    const owners = new Set(["Connections", "Catalogue", "AgentAccess", "HostComposition"]);
    expect(manifest.entries.every((entry: { connect_owner: string }) => owners.has(entry.connect_owner))).toBe(true);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "openapi" || entry.category === "graphql" || entry.category === "mcp" || entry.category === "google_discovery" || entry.category === "microsoft_graph").every((entry: { connect_owner: string }) => entry.connect_owner === "Connections")).toBe(true);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging").every((entry: { connect_owner: string }) => entry.connect_owner === "HostComposition")).toBe(true);
    expect(manifest.entries.some((entry: { connect_owner: string }) => entry.connect_owner === "AgentAccess")).toBe(true);
    expect(manifest.entries.filter((entry: { connect_owner: string }) => entry.connect_owner === "AgentAccess").every((entry: { capability_id: string }) => /opencode|connect-handoff|mcp-client|real-agent|agent-session/i.test(entry.capability_id))).toBe(true);
    const allowedDelivery = new Set(["C1/C1-LIVE", "C2/C2-LIVE", "C3/C3-LIVE", "C4/C4-LIVE", "C5/C5-LIVE"]);
    expect(manifest.entries.every((entry: { delivery_task: string; live_proof?: string }) => entry.delivery_task === "post-beta-unsupported" ? entry.live_proof === undefined : allowedDelivery.has(`${entry.delivery_task}/${entry.live_proof}`))).toBe(true);
    expect(manifest.entries.some((entry: { delivery_task: string }) => entry.delivery_task === "C4")).toBe(true);
    expect(manifest.entries.every((entry: { shipped_reachable: boolean; disposition: string }) => !entry.shipped_reachable && entry.disposition === "blocking_gap")).toBe(true);
    expect(new Set(manifest.entries.map((entry: { capability_id: string }) => entry.capability_id)).size).toBe(manifest.entries.length);
    const allLocators = manifest.entries.flatMap((entry: { source_locators: string[] }) => entry.source_locators);
    expect(new Set(allLocators).size).toBe(allLocators.length);
    expect(manifest.entries.every((entry: { evidence_refs: string[] }) => entry.evidence_refs.every((ref) => ref.startsWith("https://github.com/UsefulSoftwareCo/executor/blob/")))).toBe(true);
    expect(JSON.stringify(manifest)).not.toMatch(/tasks\/traces/);
    const { manifest_digest: _digest, ...base } = manifest;
    expect(createHash("sha256").update(JSON.stringify(base)).digest("hex")).toBe(manifest.manifest_digest);
  });

  it("fails closed when a source registry gains an unclassified identity", () => {
    const directory = mkdtempSync(join(tmpdir(), "executor-registry-"));
    mkdirSync(join(directory, "apps/cli/src"), { recursive: true });
    mkdirSync(join(directory, "packages/hosts/mcp/src"), { recursive: true });
    const commandSource = readFileSync(join(executorRoot, "apps/cli/src/main.ts"), "utf8");
    const toolSource = readFileSync(join(executorRoot, "packages/hosts/mcp/src/tool-server.ts"), "utf8");
    writeFileSync(join(directory, "apps/cli/src/main.ts"), `${commandSource}\nconst unknownCommand = Command.make("unknown");\n`);
    writeFileSync(join(directory, "packages/hosts/mcp/src/tool-server.ts"), toolSource);
    expect(() => parseCommands(directory)).toThrow(/registry shape changed|unclassified/);
    expect(() => parseMcpTools(directory)).not.toThrow();
    rmSync(directory, { recursive: true, force: true });
  });

});
