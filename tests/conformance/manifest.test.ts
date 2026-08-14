import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("source-generated Executor manifest", () => {
  it("contains the exact pinned preset records and required behavior inventory", () => {
    const manifest = JSON.parse(readFileSync("fixtures/executor/ExecutorCapabilityManifestV1.json", "utf8"));
    expect(manifest.source_commit).toBe("d572658d74097917412256f10a3ea2e3974f44dd");
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "openapi")).toHaveLength(19);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "graphql")).toHaveLength(5);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "mcp")).toHaveLength(14);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "google_discovery")).toHaveLength(21);
    expect(manifest.entries.filter((entry: { category: string }) => entry.category === "microsoft_graph")).toHaveLength(27);
    const required = ["behavior.discovery", "behavior.qualified_search_describe_invoke", "behavior.policy_approval_auth_continuation", "behavior.quickjs_code_mode_deterministic_resume", "behavior.artifact_crud_mcp_apps", "behavior.large_catalogue_real_agent", "behavior.cli_desktop_cloud_selfhost_docker_cloudflare_packaging"];
    for (const category of required) expect(manifest.entries.some((entry: { category: string }) => entry.category === category)).toBe(true);
    expect(manifest.entries.every((entry: { shipped_reachable: boolean; disposition: string }) => !entry.shipped_reachable && entry.disposition === "blocking_gap")).toBe(true);
    expect(new Set(manifest.entries.map((entry: { capability_id: string }) => entry.capability_id)).size).toBe(manifest.entries.length);
    expect(new Set(manifest.entries.flatMap((entry: { source_locators: string[] }) => entry.source_locators)).size).toBe(manifest.entries.length);
    expect(manifest.entries.every((entry: { evidence_refs: string[] }) => entry.evidence_refs.every((ref) => ref.startsWith("https://github.com/UsefulSoftwareCo/executor/blob/")))).toBe(true);
    expect(JSON.stringify(manifest)).not.toMatch(/tasks\/traces/);
    const { manifest_digest: _digest, ...base } = manifest;
    expect(createHash("sha256").update(JSON.stringify(base)).digest("hex")).toBe(manifest.manifest_digest);
  });
});
