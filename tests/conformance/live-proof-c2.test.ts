import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openC2RawEvidence } from "../../scripts/c2-raw-evidence.mjs";
import { createC2State, recordC2Leg } from "../../scripts/c2-live-state.mjs";
import { c2PublicationLimits, publishC2Proof } from "../../scripts/c2-live-publish.mjs";
import { c2EvidenceLimits } from "../../scripts/c2-raw-evidence.mjs";

const root = new URL("../..", import.meta.url).pathname;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
type Json = boolean | number | string | null | Json[] | { [key: string]: Json };
type EvidenceFile = { path: string; sha256: string };
type ReleaseInventory = {
  schema: string;
  platform: string;
  source_commit: string;
  release_status: string;
  signing: string;
  notarization: string;
  resource_profile_sha256: string;
  artifacts: Array<{ relative_path: string; sha256: string }>;
  app_executable_sha256: string;
  daemon_sidecar_sha256: string;
  ui_build_sha256: string;
  sizes: Record<string, number>;
  artifact_set_sha256: string;
};

const inventoryDigest = (inventory: ReleaseInventory) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const protocols = ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"];
const digest = sha("identity");
const runId = "c2-proof-test-run";
const legNames = ["preflight", "upgrade", "protocol_inventory", "oauth_lifecycle", "reconciliation", "agent_protocols", "revision_outage", "pi_opencode", "artifact_lifecycle"] as const;
type LegName = (typeof legNames)[number];
const facts = {
  preflight: { clean_state: true, predecessor_artifact_set_sha256: sha("c1"), c1_live_accepted: true },
  upgrade: { from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false },
  protocol_inventory: { sources: protocols.map((protocol) => ({ protocol, surface: "desktop", identity: `${protocol}-source`, source_sha256: sha(protocol), operation_count: 1 })) },
  oauth_lifecycle: { system_browser: true, provider_profile: "microsoft-graph-v1", provider: "Microsoft Graph", authorization_origin: "https://login.microsoftonline.com", token_origin: "https://login.microsoftonline.com", authorized: true, daemon_restarted_before_refresh: true, refreshed: true, disconnected: true, agents_reauthorized: false },
  reconciliation: { source_operation_count: 3300, reconciled_operation_count: 3300, unclassified_operation_count: 0, silently_dropped_operation_count: 0, source_sha256: sha("catalogue") },
  agent_protocols: { protocols: protocols.map((protocol) => ({ protocol, search: true, describe: true, invoke: true, agent: "Pi", witness: protocol })) },
  revision_outage: { real_source_revision_changed: true, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true },
  pi_opencode: { agents: [{ name: "pi", model_exchange: true, tool_invocation: true }, { name: "opencode", model_exchange: true, tool_invocation: true }], codex_config_rewritten: false, claude_config_rewritten: false },
  artifact_lifecycle: { agent: "Pi", first_sha256: sha("one"), second_sha256: sha("two"), created: true, updated: true, daemon_restarted_before_replay: true, replayed_same_bytes: true, tombstoned: true },
} satisfies Record<LegName, { [key: string]: Json }>;

const witnessCount = { preflight: 1, upgrade: 2, protocol_inventory: 7, oauth_lifecycle: 2, reconciliation: 1, agent_protocols: 7, revision_outage: 2, pi_opencode: 2, artifact_lifecycle: 4 } as const;
const witnessSources = { preflight: ["system"], upgrade: ["desktop"], protocol_inventory: ["desktop"], oauth_lifecycle: ["desktop", "upstream"], reconciliation: ["upstream"], agent_protocols: ["agent"], revision_outage: ["desktop", "upstream"], pi_opencode: ["agent"], artifact_lifecycle: ["agent"] } as const;

const fixture = () => {
  const temp = mkdtempSync(join(tmpdir(), "enclavis-c2-proof-"));
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  mkdirSync(join(temp, "artifacts"), { recursive: true });
  writeFileSync(join(temp, "artifacts/preview.dmg"), "dmg");
  writeFileSync(join(temp, "artifacts/preview.tgz"), "npm");
  const inventory: ReleaseInventory = { schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: sourceCommit, release_status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", resource_profile_sha256: sha(readFileSync(join(root, "docs/live-proof/resource-profile-v1.json"), "utf8")), artifacts: [{ relative_path: "artifacts/preview.dmg", sha256: sha("dmg") }, { relative_path: "artifacts/preview.tgz", sha256: sha("npm") }], app_executable_sha256: sha("app"), daemon_sidecar_sha256: sha("sidecar"), ui_build_sha256: sha("ui"), sizes: {}, artifact_set_sha256: "" };
  inventory.artifact_set_sha256 = inventoryDigest(inventory);
  const docs = join(temp, "docs/live-proof");
  const bundle = join(docs, "C2", inventory.artifact_set_sha256);
  mkdirSync(join(bundle, "evidence"), { recursive: true });
  mkdirSync(join(bundle, "raw"), { recursive: true });
  const evidence_files: EvidenceFile[] = [];
  const legs = Object.fromEntries(legNames.map((name) => {
    const witness_paths: string[] = [];
    const count = witnessCount[name];
    const sources = witnessSources[name];
    for (let index = 0; index < count; index += 1) {
      const transcriptPath = `raw/${name}-${index}.json`;
      const transcript = { schema: "C2RawTranscriptV1", producer: "c2-proof", run_id: runId, recorded_at: "2026-01-01T00:00:00.000Z", command: `record-${name}`, exit_code: 0, stdout: `raw observation ${name} ${index}`, stderr: "" };
      const transcriptText = `${JSON.stringify(transcript)}\n`;
      writeFileSync(join(bundle, transcriptPath), transcriptText);
      evidence_files.push({ path: transcriptPath, sha256: sha(transcriptText) });
      const witnessPath = `evidence/${name}-witness-${index}.json`;
      const source = sources[index % sources.length];
      const witness = { schema: "C2RawWitnessV1", leg: name, run_id: runId, source, observed_at: "2026-01-01T00:00:00.000Z", transcript_path: transcriptPath, transcript_sha256: sha(transcriptText) };
      const witnessText = `${JSON.stringify(witness)}\n`;
      writeFileSync(join(bundle, witnessPath), witnessText);
      evidence_files.push({ path: witnessPath, sha256: sha(witnessText) });
      witness_paths.push(witnessPath);
    }
    const path = `evidence/${name}.json`;
    const fact = name === "upgrade" ? { ...facts[name], commit_sha: sourceCommit, predecessor_artifact_set_sha256: sha("c1"), artifact_set_sha256: inventory.artifact_set_sha256 } : facts[name];
    const text = `${JSON.stringify({ schema: "C2LegObservationV1", leg: name, run_id: runId, ...fact })}\n`;
    writeFileSync(join(bundle, path), text);
    evidence_files.push({ path, sha256: sha(text) });
    return [name, { status: "passed", evidence_path: path, witness_paths }];
  }));
  writeFileSync(join(bundle, "artifact_inventory.json"), JSON.stringify(inventory));
  writeFileSync(join(bundle, "manifest.json"), JSON.stringify({ schema: "LiveProofC2V1", milestone: "C2-LIVE", run_id: runId, commit_sha: sourceCommit, plan_sha256: sha(readFileSync(join(root, "docs/PLAN.md"), "utf8")), artifact_set_sha256: inventory.artifact_set_sha256, predecessor_artifact_set_sha256: sha("c1"), expires_at: "2099-01-01T00:00:00.000Z", operator: "test", started_at: "2026-01-01T00:00:00.000Z", finished_at: "2026-01-01T00:01:00.000Z", verdict: "pass", legs, agents: ["pi", "opencode"].map((name) => ({ name, version: "1", executable_sha256: digest })), upstreams: protocols.map((protocol) => ({ protocol, identity: `${protocol}-source` })), artifacts: { dmg_sha256: sha("dmg"), npm_sha256: sha("npm"), daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 }, evidence_files }));
  return { temp, docs, bundle, artifactSet: inventory.artifact_set_sha256 };
};
const validate = (value: ReturnType<typeof fixture>, ...args: string[]) => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), value.docs, ...args], { cwd: root, encoding: "utf8" });
const rewrite = (value: ReturnType<typeof fixture>, name: LegName, fact: { [key: string]: Json }) => { const path = join(value.bundle, `evidence/${name}.json`); const previous = JSON.parse(readFileSync(path, "utf8")); writeFileSync(path, JSON.stringify({ ...previous, ...fact })); const manifestPath = join(value.bundle, "manifest.json"); const manifest = JSON.parse(readFileSync(manifestPath, "utf8")); manifest.evidence_files.find((entry: { path: string }) => entry.path === `evidence/${name}.json`).sha256 = sha(readFileSync(path, "utf8")); writeFileSync(manifestPath, JSON.stringify(manifest)); };

describe("C2-LIVE proof validation", () => {
  it("keeps the aggregate publication bound separate from the tighter per-segment recorder bound", () => {
    expect(c2EvidenceLimits.maxEntries).toBe(256);
    expect(c2PublicationLimits.maxEntries).toBe(384);
  });
  it("accepts a complete artifact-bound C2 journey", () => { const value = fixture(); try { expect(validate(value, "--milestone", "C2-LIVE", "--require-pass", "--bundle-root", value.bundle, "--artifact-root", value.temp).trim()).toBe("LiveProof validation: pass=1 blocked=0 structural=0 fail=0 total=1"); } finally { rmSync(value.temp, { recursive: true, force: true }); } });
  it("rejects a purported C2 pass that omits protocol invocation, a real OAuth profile, OAuth refresh, or its C1 predecessor binding", () => { const first = fixture(); const second = fixture(); const third = fixture(); const fourth = fixture(); try { rewrite(first, "agent_protocols", { ...facts.agent_protocols, protocols: facts.agent_protocols.protocols.map((entry) => entry.protocol === "custom" ? { ...entry, invoke: false } : entry) }); expect(() => validate(first, "--milestone", "C2-LIVE", "--artifact-set", first.artifactSet)).toThrow(/agent_protocols says it passed/); rewrite(second, "oauth_lifecycle", { ...facts.oauth_lifecycle, provider_profile: "local-fixture" }); expect(() => validate(second, "--milestone", "C2-LIVE", "--artifact-set", second.artifactSet)).toThrow(/oauth_lifecycle says it passed/); rewrite(third, "oauth_lifecycle", { ...facts.oauth_lifecycle, refreshed: false }); expect(() => validate(third, "--milestone", "C2-LIVE", "--artifact-set", third.artifactSet)).toThrow(/oauth_lifecycle says it passed/); rewrite(fourth, "preflight", { ...facts.preflight, predecessor_artifact_set_sha256: sha("wrong") }); expect(() => validate(fourth, "--milestone", "C2-LIVE", "--artifact-set", fourth.artifactSet)).toThrow(/named accepted C1 artifact set/); } finally { rmSync(first.temp, { recursive: true, force: true }); rmSync(second.temp, { recursive: true, force: true }); rmSync(third.temp, { recursive: true, force: true }); rmSync(fourth.temp, { recursive: true, force: true }); } });
  it("rejects a C2 pass whose facts are not tied to raw, run-scoped observations", () => { const value = fixture(); try { const manifestPath = join(value.bundle, "manifest.json"); const manifest = JSON.parse(readFileSync(manifestPath, "utf8")); manifest.legs.protocol_inventory.witness_paths = manifest.legs.protocol_inventory.witness_paths.slice(0, 1); writeFileSync(manifestPath, JSON.stringify(manifest)); expect(() => validate(value, "--milestone", "C2-LIVE", "--artifact-set", value.artifactSet)).toThrow(/protocol_inventory needs 7 independent raw witnesses/); } finally { rmSync(value.temp, { recursive: true, force: true }); } });
  it("rejects reused transcripts and missing source kinds behind a claimed raw observation", () => { const first = fixture(); const second = fixture(); try { const firstManifestPath = join(first.bundle, "manifest.json"); const firstManifest = JSON.parse(readFileSync(firstManifestPath, "utf8")); const firstWitnessPath = firstManifest.legs.protocol_inventory.witness_paths[1]; const firstWitness = JSON.parse(readFileSync(join(first.bundle, firstWitnessPath), "utf8")); const originalWitness = JSON.parse(readFileSync(join(first.bundle, firstManifest.legs.protocol_inventory.witness_paths[0]), "utf8")); firstWitness.transcript_path = originalWitness.transcript_path; firstWitness.transcript_sha256 = originalWitness.transcript_sha256; writeFileSync(join(first.bundle, firstWitnessPath), JSON.stringify(firstWitness)); firstManifest.evidence_files.find((entry: { path: string }) => entry.path === firstWitnessPath).sha256 = sha(readFileSync(join(first.bundle, firstWitnessPath))); writeFileSync(firstManifestPath, JSON.stringify(firstManifest)); expect(() => validate(first, "--milestone", "C2-LIVE", "--artifact-set", first.artifactSet)).toThrow(/raw witnesses are not independent journey observations/);
    const secondManifestPath = join(second.bundle, "manifest.json"); const secondManifest = JSON.parse(readFileSync(secondManifestPath, "utf8")); const oauthWitnessPath = secondManifest.legs.oauth_lifecycle.witness_paths[1]; const oauthWitness = JSON.parse(readFileSync(join(second.bundle, oauthWitnessPath), "utf8")); oauthWitness.source = "desktop"; writeFileSync(join(second.bundle, oauthWitnessPath), JSON.stringify(oauthWitness)); secondManifest.evidence_files.find((entry: { path: string }) => entry.path === oauthWitnessPath).sha256 = sha(readFileSync(join(second.bundle, oauthWitnessPath))); writeFileSync(secondManifestPath, JSON.stringify(secondManifest)); expect(() => validate(second, "--milestone", "C2-LIVE", "--artifact-set", second.artifactSet)).toThrow(/oauth_lifecycle is missing its required raw observation source/);
  } finally { rmSync(first.temp, { recursive: true, force: true }); rmSync(second.temp, { recursive: true, force: true }); } });

  it("publishes a C2-LIVE bundle only by joining one durable run to its same-run raw observations", async () => {
    const value = fixture();
    try {
      const inventory = JSON.parse(readFileSync(join(value.bundle, "artifact_inventory.json"), "utf8"));
      const inventoryPath = join(value.temp, "release-inventory.json"); writeFileSync(inventoryPath, JSON.stringify(inventory));
      const stateRoot = join(value.temp, "state");
      const preflight = {
        schema: "C2UpgradePreflightV1",
        c1: { artifact_set_sha256: sha("accepted-c1"), npm_sha256: sha("c1-npm"), dmg_sha256: sha("c1-dmg"), daemon_sidecar_sha256: sha("c1-daemon"), ui_build_sha256: sha("c1-ui") },
        c2: { artifact_set_sha256: inventory.artifact_set_sha256, npm_sha256: sha("npm"), dmg_sha256: sha("dmg"), daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256 },
      };
      createC2State({ stateRoot, runId, commitSha: inventory.source_commit, preflight });
      const rawRoot = join(value.temp, "raw-evidence");
      for (const name of legNames) {
        const fact = facts[name];
        const evidence = openC2RawEvidence({ root: rawRoot, runId, segment: name.replaceAll("_", "-") });
        const sources = witnessSources[name];
        for (let index = 0; index < witnessCount[name]; index += 1) evidence.record({ leg: name, source: sources[index % sources.length], command: `packaged ${name} observation ${index}`, stdout: { index } });
        evidence.finish({ runnerStatus: "pass", summary: { name } });
        const enriched = name === "preflight"
          ? { ...fact, predecessor_artifact_set_sha256: preflight.c1.artifact_set_sha256 }
          : name === "upgrade"
          ? { ...fact, commit_sha: inventory.source_commit, predecessor_artifact_set_sha256: preflight.c1.artifact_set_sha256, artifact_set_sha256: inventory.artifact_set_sha256 }
          : name === "pi_opencode"
          ? { ...facts.pi_opencode, agents: facts.pi_opencode.agents.map((agent, index) => ({ ...agent, version: "1", executable_sha256: sha(`agent-${index}`) })) }
          : fact;
        recordC2Leg({ stateRoot, runId, name, status: "passed", fact: enriched });
      }
      const durableUpgrade = { ...facts.upgrade, commit_sha: inventory.source_commit, predecessor_artifact_set_sha256: preflight.c1.artifact_set_sha256, artifact_set_sha256: inventory.artifact_set_sha256 };
      const recovery = openC2RawEvidence({ root: rawRoot, runId, segment: "upgrade-recovery-2" });
      recovery.record({ leg: "preflight", source: "system", command: "exact preflight", stdout: { ...facts.preflight, predecessor_artifact_set_sha256: preflight.c1.artifact_set_sha256 } });
      recovery.record({ leg: "upgrade", source: "desktop", command: "C1 reproduced", stdout: { live_stage: "c1_reproduced", from_c1_artifact: true, surface: "desktop", seeded_development_data: false, commit_sha: durableUpgrade.commit_sha, predecessor_artifact_set_sha256: durableUpgrade.predecessor_artifact_set_sha256, artifact_set_sha256: durableUpgrade.artifact_set_sha256 } });
      recovery.record({ leg: "upgrade", source: "desktop", command: "C2 retained", stdout: { live_stage: "c2_retained", to_c2_artifact: true, surface: "desktop", seeded_development_data: false, commit_sha: durableUpgrade.commit_sha, predecessor_artifact_set_sha256: durableUpgrade.predecessor_artifact_set_sha256, artifact_set_sha256: durableUpgrade.artifact_set_sha256 } });
      recovery.finish({ runnerStatus: "pass", summary: durableUpgrade });
      const recoveryManifestPath = join(rawRoot, runId, "partial/upgrade-recovery-2.manifest.json");
      const recoveryManifestText = readFileSync(recoveryManifestPath, "utf8");
      const recoveryManifest = JSON.parse(recoveryManifestText);
      const maliciousManifest = { ...recoveryManifest, witness_paths: ["../escape", ...recoveryManifest.witness_paths.slice(1)] };
      writeFileSync(recoveryManifestPath, JSON.stringify(maliciousManifest));
      await expect(publishC2Proof({ root, stateRoot, runId, rawEvidenceRoot: rawRoot, inventoryPath, artifactRoot: value.temp, proofContainer: join(value.temp, "published/C2"), operator: "test" })).rejects.toThrow(/segment is incomplete|witness/);
      writeFileSync(recoveryManifestPath, recoveryManifestText);
      const witnessPath = join(rawRoot, runId, recoveryManifest.witness_paths[0]); const witnessText = readFileSync(witnessPath, "utf8");
      writeFileSync(witnessPath, `${witnessText} `);
      await expect(publishC2Proof({ root, stateRoot, runId, rawEvidenceRoot: rawRoot, inventoryPath, artifactRoot: value.temp, proofContainer: join(value.temp, "published/C2"), operator: "test" })).rejects.toThrow(/raw evidence file changed/);
      writeFileSync(witnessPath, witnessText); unlinkSync(witnessPath); symlinkSync(join(rawRoot, runId, recoveryManifest.witness_paths[1]), witnessPath);
      await expect(publishC2Proof({ root, stateRoot, runId, rawEvidenceRoot: rawRoot, inventoryPath, artifactRoot: value.temp, proofContainer: join(value.temp, "published/C2"), operator: "test" })).rejects.toThrow(/symlink|regular file/);
      unlinkSync(witnessPath); writeFileSync(witnessPath, witnessText);
      const published = await publishC2Proof({ root, stateRoot, runId, rawEvidenceRoot: rawRoot, inventoryPath, artifactRoot: value.temp, proofContainer: join(value.temp, "published/C2"), operator: "test", now: () => "2026-08-23T15:00:00.000Z" });
      expect(published.verdict).toBe("pass");
      expect(existsSync(join(published.path, "manifest.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(published.path, "manifest.json"), "utf8")).run_id).toBe(runId);
    } finally { rmSync(value.temp, { recursive: true, force: true }); }
  });
});
