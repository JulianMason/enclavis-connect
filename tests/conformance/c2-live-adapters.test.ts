import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { adaptAgentProtocolsEvidence, adaptArtifactLifecycleEvidence, adaptC2LegResult, adaptOAuthLifecycleResult, adaptPiOpenCodeEvidence, adaptProtocolInventoryResult, adaptReconciliationResult, adaptRevisionOutageResult, adaptUpgradeResult } from "../../scripts/c2-live-adapters.mjs";
import { protocolAgentRunnerCommand } from "../../scripts/c2-protocol-agent-leg.mjs";
import { oauthLifecycleEnvironment, oauthLifecycleRunnerCommand } from "../../scripts/c2-oauth-lifecycle-leg.mjs";
import { artifactLifecycleEnvironment, artifactLifecycleRunnerCommand } from "../../scripts/c2-artifact-lifecycle-leg.mjs";

const digest = "a".repeat(64);

describe("C2-LIVE runner adapters", () => {
  it("does not promote the existing package smoke, which explicitly is not C2 upgrade proof", () => {
    expect(adaptUpgradeResult({ status: "pass", c2_live_claim: false, journey: {} })).toMatchObject({ status: "blocked" });
  });

  it("requires sealed source identities and content digests before protocol promotion", () => {
    expect(adaptProtocolInventoryResult({ status: "pass", sources: [{ protocol: "mcp", surface: "desktop", identity: "https://example.test", operation_count: 1 }] })).toMatchObject({ status: "blocked" });
  });

  it("promotes protocol inventory only from seven sealed live source observations", () => {
    const protocols = ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"];
    const result = adaptProtocolInventoryResult({ status: "pass", sources: protocols.map((protocol) => ({ protocol, surface: "desktop", identity: `https://${protocol}.test`, source_sha256: digest, operation_count: 1 })) });
    expect(result).toMatchObject({ status: "pass", fact: { sources: [{ protocol: "mcp" }, { protocol: "openapi" }, { protocol: "openapi31" }, { protocol: "graphql" }, { protocol: "discovery" }, { protocol: "website" }, { protocol: "custom" }] } });
  });

  it("promotes reconciliation only from the large-catalogue runner's observed digest and counts", () => {
    const result = adaptReconciliationResult({ status: "pass", reconciliation: { source_operation_count: 17_531, reconciled_operation_count: 17_531, unclassified_operation_count: 0, silently_dropped_operation_count: 0, source_sha256: digest } });
    expect(result).toEqual({ status: "pass", fact: { source_operation_count: 17_531, reconciled_operation_count: 17_531, unclassified_operation_count: 0, silently_dropped_operation_count: 0, source_sha256: digest } });
  });

  it("maps only the observed revision/outage invariants", () => {
    expect(adaptRevisionOutageResult({ status: "pass", changed_revision: 2, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true })).toEqual({ status: "pass", fact: { real_source_revision_changed: true, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true } });
  });

  it("adapts the revision/outage browser runner through the concrete leg wrapper", () => {
    const raw = { schema: "RevisionOutageBrowserSmokeV1", status: "pass", real_source_revision_changed: true, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true };
    const output = execFileSync(process.execPath, ["scripts/c2-live-leg.mjs", "revision_outage", "--", process.execPath, "-e", `console.log(${JSON.stringify(JSON.stringify(raw))})`], { cwd: new URL("../..", import.meta.url).pathname, encoding: "utf8" });
    expect(JSON.parse(output)).toEqual({ status: "pass", fact: { real_source_revision_changed: true, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true } });
  });

  it("provides a single-result executable for c2-live-runner command slots", () => {
    const output = execFileSync(process.execPath, ["scripts/c2-live-adapters.mjs", "revision_outage"], {
      cwd: new URL("../..", import.meta.url).pathname,
      input: JSON.stringify({ status: "pass", changed_revision: 2, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true }),
      encoding: "utf8",
    });
    expect(JSON.parse(output)).toMatchObject({ status: "pass", fact: { real_source_revision_changed: true } });
  });

  it("adapts a raw physical upgrade runner through the executable leg wrapper", () => {
    const raw = { status: "pass", c2_live_claim: true, journey: { from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false } };
    const output = execFileSync(process.execPath, ["scripts/c2-live-leg.mjs", "upgrade", "--", process.execPath, "-e", `console.log(${JSON.stringify(JSON.stringify(raw))})`], { cwd: new URL("../..", import.meta.url).pathname, encoding: "utf8" });
    expect(JSON.parse(output)).toEqual({ status: "pass", fact: { from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false } });
  });

  it("wires the artifact leg to the real Pi browser smoke with isolated-run flags", () => {
    expect(artifactLifecycleRunnerCommand[0]).toBe(process.execPath);
    expect(artifactLifecycleRunnerCommand[1]).toMatch(/oauth-browser-lifecycle-smoke\.mjs$/);
    expect(artifactLifecycleEnvironment({ C2_LIVE_PI: "0", C2_LIVE_PI_ARTIFACTS: "0", C2_LIVE_MODEL_NAME: "direct-model" })).toMatchObject({ C2_LIVE_PI: "1", C2_LIVE_PI_ARTIFACTS: "1", C2_LIVE_MODEL_NAME: "direct-model" });
  });

  it("wires both agent legs to one protocol journey and does not rerun it", () => {
    expect(protocolAgentRunnerCommand("pi_opencode")).toEqual([process.execPath, expect.stringMatching(/c2-protocol-agent-leg\.mjs$/), "pi_opencode"]);
    expect(protocolAgentRunnerCommand("agent_protocols")).toEqual([process.execPath, expect.stringMatching(/c2-protocol-agent-leg\.mjs$/), "agent_protocols"]);
  });

  it("requires explicit external OAuth inputs and routes the OAuth leg through the real browser smoke", () => {
    expect(oauthLifecycleRunnerCommand[0]).toBe(process.execPath);
    expect(oauthLifecycleRunnerCommand[1]).toMatch(/oauth-browser-lifecycle-smoke\.mjs$/);
    expect(oauthLifecycleEnvironment({ C2_LIVE_OAUTH_CLIENT_ID: "public-client" })).toMatchObject({ C2_LIVE_EXTERNAL_OAUTH: "1", C2_LIVE_OAUTH_CLIENT_ID: "public-client" });
    expect(adaptOAuthLifecycleResult({ status: "pass", system_browser: true }, { rawEvidenceRoot: "/tmp/missing-oauth-evidence", runId: "oauth-test" })).toMatchObject({ status: "blocked" });
  });

  it("rejects an OAuth result whose endpoints are not the declared profile origins", () => {
    const result = { status: "pass", system_browser: true, authorized: true, daemon_restarted_before_refresh: true, refreshed: "observed", disconnected: true, agents_reauthorized: false, provider_profile: "google-oauth-v2", provider: "Google", authorization_origin: "https://accounts.google.com", token_origin: "https://attacker.invalid" };
    expect(adaptOAuthLifecycleResult(result, { rawEvidenceRoot: "/tmp/missing-oauth-evidence", runId: "oauth-test" })).toMatchObject({ status: "blocked" });
  });

  it("returns a bounded blocked result for missing OAuth config through the real leg boundary", () => {
    const environment = { ...process.env };
    delete environment.C2_LIVE_OAUTH_PROVIDER;
    delete environment.C2_LIVE_OAUTH_CLIENT_ID;
    const output = execFileSync(process.execPath, ["scripts/c2-live-leg.mjs", "oauth_lifecycle", "--", process.execPath, "scripts/c2-oauth-lifecycle-leg.mjs"], { cwd: new URL("../..", import.meta.url).pathname, env: environment, encoding: "utf8" });
    expect(JSON.parse(output)).toEqual({ status: "blocked", reason: "external OAuth lifecycle requires C2_LIVE_OAUTH_PROVIDER=google-oauth-v2 or microsoft-graph-v1" });
  });

  it("keeps OAuth and unsupported legs blocked rather than inventing adapters", () => {
    expect(adaptC2LegResult("oauth_lifecycle", { status: "pass" })).toMatchObject({ status: "blocked" });
    expect(adaptC2LegResult("agent_protocols", { status: "pass" })).toMatchObject({ status: "blocked" });
    expect(adaptArtifactLifecycleEvidence({ rawEvidenceRoot: "/tmp/missing-c2-evidence", runId: "adapter-test" })).toMatchObject({ status: "blocked" });
  });

  it("promotes artifact lifecycle only from all four raw agent observations", async () => {
    const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const root = await mkdtemp("/tmp/c2-adapter-"); const run = join(root, "adapter-test");
    await mkdir(join(run, "partial"), { recursive: true }); await mkdir(join(run, "evidence", "oauth"), { recursive: true }); await mkdir(join(run, "raw", "oauth"), { recursive: true });
    const values = [{ agent: "Pi", action: "create", sha256: digest }, { agent: "Pi", action: "update", sha256: "b".repeat(64) }, { agent: "Pi", action: "show", sha256: "b".repeat(64), daemon_restarted: true }, { agent: "Pi", action: "delete", lifecycle_state: "tombstoned" }];
    const evidenceFiles: Array<{ path: string }> = [];
    for (const [index, value] of values.entries()) {
      const raw = `raw/oauth/${String(index).padStart(3, "0")}-artifact.json`; const witnessPath = `evidence/oauth/${String(index).padStart(3, "0")}-artifact-witness.json`;
      const transcriptPath = join(run, raw); const witnessAbsolute = join(run, witnessPath);
      const transcript = { schema: "C2RawTranscriptV1", command: "Pi observed artifact lifecycle", stdout: JSON.stringify(value) };
      const witness = { schema: "C2RawWitnessV1", leg: "artifact_lifecycle", source: "agent", transcript_path: raw };
      evidenceFiles.push({ path: raw }, { path: witnessPath });
      await writeFile(transcriptPath, JSON.stringify(transcript)); await writeFile(witnessAbsolute, JSON.stringify(witness));
    }
    await writeFile(join(run, "partial", "oauth.manifest.json"), JSON.stringify({ evidence_files: evidenceFiles }));
    expect(adaptArtifactLifecycleEvidence({ rawEvidenceRoot: root, runId: "adapter-test" })).toMatchObject({ status: "pass", fact: { first_sha256: digest, second_sha256: "b".repeat(64), daemon_restarted_before_replay: true } });
  });

  it("promotes agent canaries and protocol journeys only from the shared raw manifest", async () => {
    const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const root = await mkdtemp("/tmp/c2-agent-adapter-"); const run = join(root, "agent-test");
    await mkdir(join(run, "partial"), { recursive: true }); await mkdir(join(run, "raw", "protocol-integration"), { recursive: true }); await mkdir(join(run, "evidence", "protocol-integration"), { recursive: true });
    const evidenceFiles: Array<{ path: string }> = [];
    const records: Array<{ leg: string; source: string; command: string; value: unknown }> = [];
    for (const agent of ["Pi", "OpenCode"]) {
      records.push({ leg: "pi_opencode", source: "desktop", command: `Desktop attached ${agent}`, value: { agent, model_canary: true, tool_canary: true, terminal: "ready" } });
      records.push({ leg: "pi_opencode", source: "agent", command: `${agent} completed canaries`, value: { agent, model_exchange: true, tool_invocation: true } });
    }
    for (const protocol of ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"]) for (const tool of ["enclavis_connect_search", "enclavis_connect_describe", "enclavis_connect_invoke"]) records.push({ leg: "agent_protocols", source: "agent", command: `Pi ${tool} against ${protocol}`, value: { protocol, tool, tool_called: true, status_completed: tool === "enclavis_connect_invoke" } });
    for (const [index, record] of records.entries()) {
      const raw = `raw/protocol-integration/${String(index).padStart(3, "0")}-${record.leg}.json`; const witnessPath = `evidence/protocol-integration/${String(index).padStart(3, "0")}-${record.leg}-witness.json`;
      const transcript = { schema: "C2RawTranscriptV1", command: record.command, stdout: JSON.stringify(record.value) };
      const witness = { schema: "C2RawWitnessV1", leg: record.leg, source: record.source, transcript_path: raw };
      await writeFile(join(run, raw), JSON.stringify(transcript)); await writeFile(join(run, witnessPath), JSON.stringify(witness)); evidenceFiles.push({ path: raw }, { path: witnessPath });
    }
    await writeFile(join(run, "partial", "protocol-integration.manifest.json"), JSON.stringify({ evidence_files: evidenceFiles }));
    expect(adaptPiOpenCodeEvidence({ rawEvidenceRoot: root, runId: "agent-test" })).toMatchObject({ status: "pass", fact: { agents: [{ name: "pi" }, { name: "opencode" }] } });
    const protocolResult = adaptAgentProtocolsEvidence({ rawEvidenceRoot: root, runId: "agent-test" });
    expect(protocolResult).toMatchObject({ status: "pass" });
    expect(protocolResult.fact?.protocols).toEqual(expect.arrayContaining([expect.objectContaining({ protocol: "mcp", search: true, describe: true, invoke: true }), expect.objectContaining({ protocol: "openapi", search: true, describe: true, invoke: true })]));
  });
});
