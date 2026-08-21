import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const inventoryDigest = (inventory: Record<string, unknown>) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const protocols = ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"];
const digest = sha("identity");
const facts = {
  preflight: { clean_state: true, predecessor_artifact_set_sha256: sha("c1"), c1_live_accepted: true },
  upgrade: { from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false },
  protocol_inventory: { sources: protocols.map((protocol) => ({ protocol, surface: "desktop", identity: `${protocol}-source`, source_sha256: sha(protocol), operation_count: 1 })) },
  oauth_lifecycle: { system_browser: true, provider: "Microsoft", authorized: true, daemon_restarted_before_refresh: true, refreshed: true, disconnected: true, agents_reauthorized: false },
  reconciliation: { source_operation_count: 3300, reconciled_operation_count: 3300, unclassified_operation_count: 0, silently_dropped_operation_count: 0, source_sha256: sha("catalogue") },
  agent_protocols: { protocols: protocols.map((protocol) => ({ protocol, search: true, describe: true, invoke: true, agent: "pi", witness: protocol })) },
  revision_outage: { real_source_revision_changed: true, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true },
  pi_opencode: { agents: [{ name: "pi", model_exchange: true, tool_invocation: true }, { name: "opencode", model_exchange: true, tool_invocation: true }], codex_config_rewritten: false, claude_config_rewritten: false },
  artifact_lifecycle: { agent: "pi", first_sha256: sha("one"), second_sha256: sha("two"), created: true, updated: true, daemon_restarted_before_replay: true, replayed_same_bytes: true, tombstoned: true },
};

const fixture = () => {
  const temp = mkdtempSync(join(tmpdir(), "enclavis-c2-proof-")); const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); mkdirSync(join(temp, "artifacts"), { recursive: true }); writeFileSync(join(temp, "artifacts/preview.dmg"), "dmg"); writeFileSync(join(temp, "artifacts/preview.tgz"), "npm");
  const inventory = { schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: sourceCommit, release_status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", resource_profile_sha256: sha(readFileSync(join(root, "docs/live-proof/resource-profile-v1.json"), "utf8")), artifacts: [{ relative_path: "artifacts/preview.dmg", sha256: sha("dmg") }, { relative_path: "artifacts/preview.tgz", sha256: sha("npm") }], app_executable_sha256: sha("app"), daemon_sidecar_sha256: sha("sidecar"), ui_build_sha256: sha("ui"), sizes: {} }; inventory.artifact_set_sha256 = inventoryDigest(inventory); const docs = join(temp, "docs/live-proof"); const bundle = join(docs, "C2", inventory.artifact_set_sha256); mkdirSync(join(bundle, "evidence"), { recursive: true });
  const evidence_files = Object.entries(facts).map(([name, fact]) => { const path = `evidence/${name}.json`; const text = `${JSON.stringify(fact)}\n`; writeFileSync(join(bundle, path), text); return { path, sha256: sha(text) }; });
  writeFileSync(join(bundle, "artifact_inventory.json"), JSON.stringify(inventory));
  writeFileSync(join(bundle, "manifest.json"), JSON.stringify({ schema: "LiveProofC2V1", milestone: "C2-LIVE", commit_sha: sourceCommit, plan_sha256: sha(readFileSync(join(root, "docs/PLAN.md"), "utf8")), artifact_set_sha256: inventory.artifact_set_sha256, predecessor_artifact_set_sha256: sha("c1"), expires_at: "2099-01-01T00:00:00.000Z", operator: "test", started_at: "2026-01-01T00:00:00.000Z", finished_at: "2026-01-01T00:01:00.000Z", verdict: "pass", legs: Object.fromEntries(Object.keys(facts).map((name) => [name, { status: "passed", evidence_path: `evidence/${name}.json` }])), agents: ["codex", "claude-code", "pi", "opencode"].map((name) => ({ name, version: "1", executable_sha256: digest })), upstreams: protocols.map((protocol) => ({ protocol, identity: `${protocol}-source` })), artifacts: { dmg_sha256: sha("dmg"), npm_sha256: sha("npm"), daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 }, evidence_files }));
  return { temp, docs, bundle, artifactSet: inventory.artifact_set_sha256 };
};
const validate = (value: ReturnType<typeof fixture>, ...args: string[]) => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), value.docs, ...args], { cwd: root, encoding: "utf8" });
const rewrite = (value: ReturnType<typeof fixture>, name: keyof typeof facts, fact: unknown) => { const path = join(value.bundle, `evidence/${name}.json`); writeFileSync(path, JSON.stringify(fact)); const manifestPath = join(value.bundle, "manifest.json"); const manifest = JSON.parse(readFileSync(manifestPath, "utf8")); manifest.evidence_files.find((entry: { path: string }) => entry.path === `evidence/${name}.json`).sha256 = sha(readFileSync(path, "utf8")); writeFileSync(manifestPath, JSON.stringify(manifest)); };

describe("C2-LIVE proof validation", () => {
  it("accepts a complete artifact-bound C2 journey", () => { const value = fixture(); try { expect(validate(value, "--milestone", "C2-LIVE", "--require-pass", "--bundle-root", value.bundle, "--artifact-root", value.temp).trim()).toBe("LiveProof validation: pass=1 blocked=0 structural=0 fail=0 total=1"); } finally { rmSync(value.temp, { recursive: true, force: true }); } });
  it("rejects a purported C2 pass that omits protocol invocation, OAuth refresh, or its C1 predecessor binding", () => { const first = fixture(); const second = fixture(); const third = fixture(); try { rewrite(first, "agent_protocols", { ...facts.agent_protocols, protocols: facts.agent_protocols.protocols.map((entry) => entry.protocol === "custom" ? { ...entry, invoke: false } : entry) }); expect(() => validate(first, "--milestone", "C2-LIVE", "--artifact-set", first.artifactSet)).toThrow(/agent_protocols says it passed/); rewrite(second, "oauth_lifecycle", { ...facts.oauth_lifecycle, refreshed: false }); expect(() => validate(second, "--milestone", "C2-LIVE", "--artifact-set", second.artifactSet)).toThrow(/oauth_lifecycle says it passed/); rewrite(third, "preflight", { ...facts.preflight, predecessor_artifact_set_sha256: sha("wrong") }); expect(() => validate(third, "--milestone", "C2-LIVE", "--artifact-set", third.artifactSet)).toThrow(/named accepted C1 artifact set/); } finally { rmSync(first.temp, { recursive: true, force: true }); rmSync(second.temp, { recursive: true, force: true }); rmSync(third.temp, { recursive: true, force: true }); } });
});
