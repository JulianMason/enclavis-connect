import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptAgentProtocolRecords, adaptAgentProtocolsEvidence, adaptArtifactLifecycleEvidence, adaptArtifactLifecycleRecords, adaptC2LegResult, adaptReconciliationEvidence, adaptOAuthLifecycleResult, adaptPiOpenCodeEvidence, adaptProtocolInventoryResult, adaptReconciliationResult, adaptRevisionOutageResult, adaptUpgradeResult } from "../../scripts/c2-live-adapters.mjs";
import { protocolAgentRunnerCommand } from "../../scripts/c2-protocol-agent-leg.mjs";
import { oauthLifecycleEnvironment, oauthLifecycleRunnerCommand, parseOAuthTerminalResult } from "../../scripts/c2-oauth-lifecycle-leg.mjs";
import { artifactLifecycleEnvironment, artifactLifecycleRunnerCommand } from "../../scripts/c2-artifact-lifecycle-leg.mjs";

const digest = "a".repeat(64);
const fileSha = (value: string) => createHash("sha256").update(value).digest("hex");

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
    const raw = { status: "pass", c2_live_claim: true, journey: { from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false, source_commit: "a".repeat(40), c1_artifact_set_sha256: "b".repeat(64), c2_artifact_set_sha256: "c".repeat(64) } };
    const output = execFileSync(process.execPath, ["scripts/c2-live-leg.mjs", "upgrade", "--", process.execPath, "-e", `console.log(${JSON.stringify(JSON.stringify(raw))})`], { cwd: new URL("../..", import.meta.url).pathname, env: { ...process.env, C2_LIVE_ADMITTED_COMMIT_SHA: "a".repeat(40), C2_LIVE_ADMITTED_C1_ARTIFACT_SET_SHA256: "b".repeat(64), C2_LIVE_ADMITTED_C2_ARTIFACT_SET_SHA256: "c".repeat(64) }, encoding: "utf8" });
    expect(JSON.parse(output)).toEqual({ status: "pass", fact: { from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false, commit_sha: "a".repeat(40), predecessor_artifact_set_sha256: "b".repeat(64), artifact_set_sha256: "c".repeat(64) } });
  });

  it("emits a failed JSON result and exit code when the raw leg exits nonzero", () => {
    let failure: { status?: number; stdout?: string } | undefined;
    try {
      execFileSync(process.execPath, ["scripts/c2-live-leg.mjs", "upgrade", "--", process.execPath, "-e", "process.exitCode = 7"], { cwd: new URL("../..", import.meta.url).pathname, encoding: "utf8" });
    } catch (error) {
      // SAFETY: execFileSync errors expose status/stdout/stderr on the child-process error contract.
      failure = error as { status?: number; stdout?: string };
    }
    expect(failure?.status).toBe(1);
    expect(JSON.parse(failure?.stdout ?? "")).toEqual({ status: "failed", reason: "C2_LEG_EXECUTION_FAILED" });
  });

  it("fails a successful raw child that emits malformed output", () => {
    let failure: { status?: number; stdout?: string } | undefined;
    try {
      execFileSync(process.execPath, ["scripts/c2-live-leg.mjs", "upgrade", "--", process.execPath, "-e", "process.stdout.write('not-json')"], { cwd: new URL("../..", import.meta.url).pathname, encoding: "utf8" });
    } catch (error) {
      // SAFETY: execFileSync errors expose status/stdout/stderr on the child-process error contract.
      failure = error as { status?: number; stdout?: string };
    }
    expect(failure?.status).toBe(1);
    expect(JSON.parse(failure?.stdout ?? "")).toEqual({ status: "failed", reason: "C2_LEG_OUTPUT_INVALID" });
  });

  it("propagates a nested wrapper deadline before its enclosing boundary", () => {
    const root = mkdtempSync(join(tmpdir(), "c2-deadline-"));
    const marker = join(root, "deadline.txt");
    const parentDeadline = Date.now() + 5_000;
    const raw = { status: "pass", changed_revision: 2, stale_cursor_rejected: true, stale_invocation_rejected: true, network_interrupted: true, source_unavailable: true, last_complete_revision_retained: true };
    try {
      const output = execFileSync(process.execPath, ["scripts/c2-live-leg.mjs", "revision_outage", "--", process.execPath, "-e", `require('node:fs').writeFileSync(process.argv[1], process.env.C2_LIVE_DEADLINE_MS); console.log(${JSON.stringify(JSON.stringify(raw))})`, marker], { cwd: new URL("../..", import.meta.url).pathname, env: { ...process.env, C2_LIVE_DEADLINE_MS: String(parentDeadline), C2_LIVE_CLEANUP_MS: "1000" }, encoding: "utf8" });
      expect(JSON.parse(output)).toMatchObject({ status: "pass" });
      expect(Number(readFileSync(marker, "utf8"))).toBeLessThan(parentDeadline);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("wires the artifact leg to the real Pi browser smoke with isolated-run flags", () => {
    expect(artifactLifecycleRunnerCommand[0]).toBe(process.execPath);
    expect(artifactLifecycleRunnerCommand[1]).toMatch(/oauth-browser-lifecycle-smoke\.mjs$/);
    expect(artifactLifecycleEnvironment({ C2_LIVE_EXTERNAL_OAUTH: "1", C2_LIVE_PI: "0", C2_LIVE_PI_ARTIFACTS: "0", C2_LIVE_OPENCODE: "1", C2_LIVE_OPENCODE_HUMAN: "1", C2_LIVE_MODEL_NAME: "direct-model" })).toMatchObject({ C2_LIVE_EXTERNAL_OAUTH: "0", C2_LIVE_EVIDENCE_SEGMENT: "artifact-lifecycle", C2_LIVE_PI: "1", C2_LIVE_PI_ARTIFACTS: "1", C2_LIVE_OPENCODE: "0", C2_LIVE_OPENCODE_HUMAN: "0", C2_LIVE_MODEL_NAME: "direct-model" });
  });

  it("wires both agent legs to one protocol journey and does not rerun it", () => {
    expect(protocolAgentRunnerCommand("pi_opencode")).toEqual([process.execPath, expect.stringMatching(/c2-protocol-agent-leg\.mjs$/), "pi_opencode"]);
    expect(protocolAgentRunnerCommand("agent_protocols")).toEqual([process.execPath, expect.stringMatching(/c2-protocol-agent-leg\.mjs$/), "agent_protocols"]);
  });

  it("emits one bounded failed JSON object from a protocol-agent CLI failure", () => {
    let failure: { status?: number; stdout?: string } | undefined;
    try {
      execFileSync(process.execPath, ["scripts/c2-protocol-agent-leg.mjs", "pi_opencode"], { cwd: new URL("../..", import.meta.url).pathname, env: { ...process.env, C2_LIVE_DEADLINE_MS: String(Date.now() - 1) }, encoding: "utf8" });
    } catch (error) {
      // SAFETY: execFileSync errors expose status/stdout on the child-process error contract.
      failure = error as { status?: number; stdout?: string };
    }
    expect(failure?.status).toBe(1);
    expect(JSON.parse(failure?.stdout ?? "")).toEqual({ status: "failed", reason: "C2_PROTOCOL_AGENT_EXECUTION_FAILED" });
  });

  it("emits one bounded failed JSON object from an artifact-lifecycle CLI failure", () => {
    let failure: { status?: number; stdout?: string } | undefined;
    try {
      execFileSync(process.execPath, ["scripts/c2-artifact-lifecycle-leg.mjs"], { cwd: new URL("../..", import.meta.url).pathname, env: { ...process.env, C2_LIVE_DEADLINE_MS: String(Date.now() - 1) }, encoding: "utf8" });
    } catch (error) {
      // SAFETY: execFileSync errors expose status/stdout on the child-process error contract.
      failure = error as { status?: number; stdout?: string };
    }
    expect(failure?.status).toBe(1);
    expect(JSON.parse(failure?.stdout ?? "")).toEqual({ status: "failed", reason: "C2_ARTIFACT_LIFECYCLE_EXECUTION_FAILED" });
  });

  it("requires explicit external OAuth inputs and routes the OAuth leg through the real browser smoke", () => {
    expect(oauthLifecycleRunnerCommand[0]).toBe(process.execPath);
    expect(oauthLifecycleRunnerCommand[1]).toMatch(/oauth-browser-lifecycle-smoke\.mjs$/);
    expect(oauthLifecycleEnvironment({ C2_LIVE_OAUTH_CLIENT_ID: "public-client", C3_LIVE_CODEX: "1", C3_LIVE_CLAUDE: "1" })).toMatchObject({ C2_LIVE_EXTERNAL_OAUTH: "1", C2_LIVE_PI: "1", C3_LIVE_CODEX: "0", C3_LIVE_CLAUDE: "0", C2_LIVE_OAUTH_CLIENT_ID: "public-client" });
    expect(adaptOAuthLifecycleResult({ status: "pass", system_browser: true }, { rawEvidenceRoot: "/tmp/missing-oauth-evidence", runId: "oauth-test" })).toMatchObject({ status: "blocked" });
  });

  it("parses the OAuth wrapper terminal result structurally", () => {
    expect(parseOAuthTerminalResult(`${JSON.stringify({ status: "pass", note: 'literal "status":"failed" text' })}\n`)).toMatchObject({ status: "pass" });
    expect(parseOAuthTerminalResult("not-json\n")).toBeUndefined();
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
    const values = [{ agent: "Pi", action: "create", sha256: digest, version: 1 }, { agent: "Pi", action: "update", sha256: "b".repeat(64), version: 2 }, { agent: "Pi", action: "show", sha256: "b".repeat(64), daemon_restarted: true }, { agent: "Pi", action: "delete", lifecycle_state: "tombstoned", tombstone_version: 3 }];
    const evidenceFiles: Array<{ path: string; sha256: string }> = [];
    const witnessPaths: string[] = [];
    for (const [index, value] of values.entries()) {
      const raw = `raw/oauth/${String(index).padStart(3, "0")}-artifact.json`; const witnessPath = `evidence/oauth/${String(index).padStart(3, "0")}-artifact-witness.json`;
      const transcriptPath = join(run, raw); const witnessAbsolute = join(run, witnessPath);
      const transcript = { schema: "C2RawTranscriptV1", producer: "c2-proof", run_id: "adapter-test", recorded_at: "2026-01-01T00:00:00.000Z", command: "record-artifact_lifecycle", exit_code: 0, stdout: JSON.stringify(value), stderr: "" };
      const transcriptText = JSON.stringify(transcript); const witness = { schema: "C2RawWitnessV1", leg: "artifact_lifecycle", run_id: "adapter-test", source: "agent", observed_at: "2026-01-01T00:00:00.000Z", transcript_path: raw, transcript_sha256: fileSha(transcriptText) };
      const witnessText = JSON.stringify(witness);
      evidenceFiles.push({ path: raw, sha256: fileSha(transcriptText) }, { path: witnessPath, sha256: fileSha(witnessText) });
      witnessPaths.push(witnessPath);
      await writeFile(transcriptPath, transcriptText); await writeFile(witnessAbsolute, witnessText);
    }
    await writeFile(join(run, "partial", "oauth.manifest.json"), JSON.stringify({ schema: "C2PartialRawEvidenceV1", run_id: "adapter-test", producer: "c2-proof", runner_status: "pass", evidence_files: evidenceFiles, witness_paths: witnessPaths }));
    expect(adaptArtifactLifecycleEvidence({ rawEvidenceRoot: root, runId: "adapter-test" })).toMatchObject({ status: "pass", fact: { first_sha256: digest, second_sha256: "b".repeat(64), daemon_restarted_before_replay: true } });
  });

  it("rejects an artifact lifecycle with mismatched replay bytes", () => {
    const values = [{ agent: "Pi", action: "create", sha256: digest, version: 1 }, { agent: "Pi", action: "update", sha256: "b".repeat(64), version: 2 }, { agent: "Pi", action: "show", sha256: "c".repeat(64), daemon_restarted: true }, { agent: "Pi", action: "delete", lifecycle_state: "tombstoned", tombstone_version: 3 }];
    const rows = values.map((value, index) => ({ value, witness: { source: "agent", transcript_path: `raw/recovery/${index}.json` }, transcript: { exit_code: 0 }, segment: "recovery", runner_status: "pass" }));
    expect(adaptArtifactLifecycleRecords(rows)).toMatchObject({ status: "blocked" });
  });

  it("promotes agent canaries and protocol journeys only from the shared raw manifest", async () => {
    const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const root = await mkdtemp("/tmp/c2-agent-adapter-"); const run = join(root, "agent-test");
    await mkdir(join(run, "partial"), { recursive: true }); await mkdir(join(run, "raw", "protocol-integration"), { recursive: true }); await mkdir(join(run, "evidence", "protocol-integration"), { recursive: true });
    const evidenceFiles: Array<{ path: string; sha256: string }> = [];
    const witnessPaths: string[] = [];
    const records: Array<{ leg: string; source: string; command: string; value: unknown }> = [];
    for (const agent of ["Pi", "OpenCode"]) {
      records.push({ leg: "pi_opencode", source: "desktop", command: `Desktop attached ${agent}`, value: { agent, model_canary: true, tool_canary: true, terminal: "ready", version: "1", executable_sha256: agent === "Pi" ? digest : "b".repeat(64) } });
      records.push({ leg: "pi_opencode", source: "agent", command: `${agent} completed canaries`, value: { agent, model_exchange: true, tool_invocation: true, version: "1", executable_sha256: agent === "Pi" ? digest : "b".repeat(64) } });
      records.push({ leg: "pi_opencode", source: "agent", command: `${agent} identity`, value: { agent, command_kind: "agent_identity", observed: true, version: "1", executable_sha256: agent === "Pi" ? digest : "b".repeat(64) } });
    }
    records.push({ leg: "reconciliation", source: "upstream", command: "reconciled source inventory", value: { source_operation_count: 3300, reconciled_operation_count: 3300, unclassified_operation_count: 0, silently_dropped_operation_count: 0, source_sha256: digest } });
    for (const protocol of ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"]) for (const tool of ["enclavis_connect_search", "enclavis_connect_describe", "enclavis_connect_invoke"]) records.push({ leg: "agent_protocols", source: "agent", command: `Pi ${tool} against ${protocol}`, value: { protocol, tool } });
    for (const [index, record] of records.entries()) {
      const raw = `raw/protocol-integration/${String(index).padStart(3, "0")}-${record.leg}.json`; const witnessPath = `evidence/protocol-integration/${String(index).padStart(3, "0")}-${record.leg}-witness.json`;
      const transcript = { schema: "C2RawTranscriptV1", producer: "c2-proof", run_id: "agent-test", recorded_at: "2026-01-01T00:00:00.000Z", command: `record-${record.leg}`, exit_code: 0, stdout: JSON.stringify(record.value), stderr: "" };
      const transcriptText = JSON.stringify(transcript); const witness = { schema: "C2RawWitnessV1", leg: record.leg, run_id: "agent-test", source: record.source, observed_at: "2026-01-01T00:00:00.000Z", transcript_path: raw, transcript_sha256: fileSha(transcriptText) };
      const witnessText = JSON.stringify(witness); await writeFile(join(run, raw), transcriptText); await writeFile(join(run, witnessPath), witnessText); evidenceFiles.push({ path: raw, sha256: fileSha(transcriptText) }, { path: witnessPath, sha256: fileSha(witnessText) });
      witnessPaths.push(witnessPath);
    }
    await writeFile(join(run, "partial", "protocol-integration.manifest.json"), JSON.stringify({ schema: "C2PartialRawEvidenceV1", run_id: "agent-test", producer: "c2-proof", evidence_files: evidenceFiles, witness_paths: witnessPaths }));
    expect(adaptPiOpenCodeEvidence({ status: "pass", agents: [{ name: "pi", version: "1", executable_sha256: digest }, { name: "opencode", version: "1", executable_sha256: "b".repeat(64) }] }, { rawEvidenceRoot: root, runId: "agent-test" })).toMatchObject({ status: "pass", fact: { agents: [{ name: "pi", version: "1", executable_sha256: digest }, { name: "opencode", version: "1", executable_sha256: "b".repeat(64) }] } });
    expect(adaptReconciliationEvidence({ rawEvidenceRoot: root, runId: "agent-test" })).toMatchObject({ status: "pass", fact: { source_operation_count: 3300, source_sha256: digest } });
    expect(adaptC2LegResult("reconciliation", { status: "pass" }, { rawEvidenceRoot: root, runId: "agent-test" })).toMatchObject({ status: "pass", fact: { source_operation_count: 3300, source_sha256: digest } });
    const protocolResult = adaptAgentProtocolsEvidence({ rawEvidenceRoot: root, runId: "agent-test" });
    expect(protocolResult).toMatchObject({ status: "pass" });
    expect(protocolResult.fact?.protocols).toEqual(expect.arrayContaining([expect.objectContaining({ protocol: "mcp", search: true, describe: true, invoke: true }), expect.objectContaining({ protocol: "openapi", search: true, describe: true, invoke: true })]));
  });

  it("rejects missing, duplicate, or nonzero agent protocol records", () => {
    const protocols = ["mcp", "openapi", "openapi31", "graphql", "discovery", "website", "custom"];
    const tools = ["enclavis_connect_search", "enclavis_connect_describe", "enclavis_connect_invoke"];
    const rows = protocols.flatMap((protocol) => tools.map((tool, index) => ({
      value: { protocol, tool },
      witness: { source: "agent", transcript_path: `raw/${protocol}-${index}.json` },
      transcript: { exit_code: 0 },
    })));
    expect(adaptAgentProtocolRecords(rows)).toMatchObject({ status: "pass" });
    expect(adaptAgentProtocolRecords(rows.slice(1))).toMatchObject({ status: "blocked" });
    expect(adaptAgentProtocolRecords([...rows, rows[0]])).toMatchObject({ status: "blocked" });
    expect(adaptAgentProtocolRecords(rows.map((row, index) => index === 0 ? { ...row, transcript: { exit_code: 1 } } : row))).toMatchObject({ status: "blocked" });
  });
});
