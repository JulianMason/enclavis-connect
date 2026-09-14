import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openC2RawEvidence } from "../../scripts/c2-raw-evidence.mjs";
import { classifyDaemonError, classifyDaemonModelStreamSettlement, classifyPiCommandSettlement, oauthFailureBoundary, oauthLifecycleExitCode, reopenDesktopBrowserSession } from "../../scripts/oauth-browser-lifecycle-support.mjs";
import { readRefreshProbeDiagnostic } from "../../scripts/oauth-refresh-probe-diagnostic.mjs";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

describe("C2 raw evidence recorder", () => {
  it("redeems a fresh bounded Desktop session before a post-refresh owner action", async () => {
    const calls: unknown[] = [];
    const observer = { name: "observer" };
    const scope = { name: "scope" };
    await reopenDesktopBrowserSession({
      control: async (path: string, method: string) => { calls.push({ path, method }); return { status: 200, body: JSON.stringify({ origin: "http://127.0.0.1:4321", ticket: "a".repeat(43) }) }; },
      observer,
      navigate: async (...args: unknown[]) => { calls.push(args); },
      scope,
    });
    expect(calls).toEqual([
      { path: "/v1/control/browser-ticket", method: "POST" },
      [observer, `http://127.0.0.1:4321/#ticket=${"a".repeat(43)}`, ["One local connection point."], scope],
    ]);
    await expect(reopenDesktopBrowserSession({
      control: async () => ({ status: 200, body: JSON.stringify({ origin: "https://example.com", ticket: "private" }) }),
      observer,
      navigate: async () => undefined,
      scope,
    })).rejects.toThrow("Connect returned an invalid Desktop browser ticket");
  });

  it("classifies a failed Pi refresh probe without retaining child output", () => {
    const error = Object.assign(new Error("child failed"), { status: 1, signal: null, stdout: `${JSON.stringify({ type: "tool_execution_start", toolName: "enclavis_connect_invoke" })}\n${JSON.stringify({ type: "error", status: "failed", message: "private value" })}\n`, stderr: "provider returned 429 with private account data" });
    expect(classifyPiCommandSettlement({ error, tool: "enclavis_connect_invoke" })).toEqual({ child_exit_code: 1, child_signal: "none", pi_event_class: "error", model_terminal_class: "provider_refusal", pi_error_class: "other", tool_called: true, tool_outcome: "started" });
    expect(JSON.stringify(classifyPiCommandSettlement({ error, tool: "enclavis_connect_invoke" }))).not.toContain("private");
    expect(classifyDaemonError("codex_subscription refresh failed with private data")).toBe("model_oauth");
    expect(oauthLifecycleExitCode({ status: "blocked" })).toBe(1);
    expect(oauthFailureBoundary({ error, observer: undefined, liveStage: "oauth_refresh_invoke", releaseBinding: {}, latestPrepareEvidence: { actionId: "agents.attach" } }).result.failure).not.toHaveProperty("prepare");

    const missingTerminal = Object.assign(new Error("child failed"), { status: 1, stderr: "OpenAI Responses stream ended before a terminal response event" });
    expect(classifyPiCommandSettlement({ error: missingTerminal, tool: "enclavis_connect_invoke" }).pi_error_class).toBe("missing_terminal_event");
    expect(JSON.stringify(classifyPiCommandSettlement({ error: missingTerminal, tool: "enclavis_connect_invoke" }))).not.toContain("terminal response event");
    const spoofed = Object.assign(new Error("child failed"), { status: 1, stdout: "OpenAI Responses stream ended before a terminal response event", stderr: "unrelated child failure" });
    expect(classifyPiCommandSettlement({ error: spoofed, tool: "enclavis_connect_invoke" }).pi_error_class).toBe("other");
    const outputLimit = new Error("Pi enclavis_connect_invoke catalogue session exceeded its 73728-byte output limit");
    expect(classifyPiCommandSettlement({ error: outputLimit, tool: "enclavis_connect_invoke" }).pi_error_class).toBe("runner_output_limit");
  });

  it("projects only bounded model stream settlement facts", () => {
    const classified = classifyDaemonModelStreamSettlement('private\n{"event":"model_stream_settlement","settlementClass":"response_failed","outputStarted":true,"responseHeadObserved":true,"responseCompletedObserved":false,"responseDoneObserved":true,"doneMarkerObserved":false,"downstreamClosed":false,"validForwardedEventCount":7,"lastEventClass":"response_done","lastEventContractValid":true,"private":"secret"}\n');
    expect(classified).toEqual({ daemon_model_stream_class: "response_failed", daemon_model_stream_output_started: true, daemon_model_stream_response_head_observed: true, daemon_model_stream_response_completed_observed: false, daemon_model_stream_response_done_observed: true, daemon_model_stream_done_marker_observed: false, daemon_model_stream_downstream_closed: false, daemon_model_stream_valid_forwarded_event_count: 7, daemon_model_stream_last_event_class: "response_done", daemon_model_stream_last_event_contract_valid: true });
    expect(JSON.stringify(classified)).not.toContain("private");
    expect(classifyDaemonModelStreamSettlement("unstructured private output")).toEqual({ daemon_model_stream_class: "none" });
  });

  it("seals independent raw transcript and witness files without claiming C2-LIVE", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-evidence-"));
    try {
      const evidence = openC2RawEvidence({ root });
      evidence.record({ leg: "protocol_inventory", source: "desktop", command: "Desktop approved OpenAPI", stdout: { source: "public-openapi", operations: 1 } });
      const result = evidence.finish({ runnerStatus: "pass", summary: { attached_agents: ["Pi"] } });
      const manifest = JSON.parse(readFileSync(join(result.path, "manifest.json"), "utf8"));
      expect(manifest.schema).toBe("C2PartialRawEvidenceV1");
      expect(manifest.claim).toContain("does not establish C2-LIVE");
      expect(manifest.witness_paths).toHaveLength(1);
      for (const entry of manifest.evidence_files) expect(sha(readFileSync(join(result.path, entry.path))).toString()).toBe(entry.sha256);
      expect(result.manifest_sha256).toBe(sha(readFileSync(join(result.path, "manifest.json"))));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("binds independently recorded packaged journeys to one caller-owned C2 run identity", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-shared-evidence-"));
    try {
      const runId = "c2-live-proof-run";
      const desktop = openC2RawEvidence({ root, runId, segment: "desktop" });
      const upstream = openC2RawEvidence({ root, runId, segment: "upstream" });
      const desktopWitness = desktop.record({ leg: "oauth_lifecycle", source: "desktop", command: "Desktop completed browser authorization", stdout: { authorized: true } });
      const upstreamWitness = upstream.record({ leg: "oauth_lifecycle", source: "upstream", command: "Provider completed token refresh", stdout: { refreshed: true } });
      const desktopResult = desktop.finish({ runnerStatus: "pass", summary: { browser: "Chrome CDP" } });
      const upstreamResult = upstream.finish({ runnerStatus: "pass", summary: { provider: "test" } });

      expect(desktopResult.run_id).toBe(runId);
      expect(upstreamResult.run_id).toBe(runId);
      expect(desktopWitness).toBe("evidence/desktop/000-oauth_lifecycle-witness.json");
      expect(upstreamWitness).toBe("evidence/upstream/000-oauth_lifecycle-witness.json");
      const desktopManifest = JSON.parse(readFileSync(join(desktopResult.path, "partial/desktop.manifest.json"), "utf8"));
      const upstreamManifest = JSON.parse(readFileSync(join(upstreamResult.path, "partial/upstream.manifest.json"), "utf8"));
      expect(desktopManifest.run_id).toBe(runId);
      expect(upstreamManifest.run_id).toBe(runId);
      expect(desktopManifest.witness_paths).toEqual([desktopWitness]);
      expect(upstreamManifest.witness_paths).toEqual([upstreamWitness]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("projects raw observations to typed proof fields before writing", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-evidence-boundary-"));
    try {
      const evidence = openC2RawEvidence({ root });
      evidence.record({ leg: "oauth_lifecycle", source: "upstream", command: "provider https://secret.invalid", stdout: { provider_profile: "google-oauth-v2", authorized: true, refresh_operations: 2, version: "1.2.3", reason: "secret", source: "https://secret.invalid", provider: "https://secret.invalid", agent: "https://secret.invalid", name: "https://secret.invalid", status: "https://secret.invalid", action: "https://secret.invalid", transcript: "secret transcript", token_sha256: "a".repeat(64) }, stderr: "secret stderr" });
      evidence.record({ leg: "artifact_lifecycle", source: "agent", command: "show after restart", stdout: { action: "show", version: 2, daemon_restarted: true } });
      const result = evidence.finish({ runnerStatus: "pass", summary: { authorized: true, reason: "secret" } });
      const rawPath = join(result.path, "raw/000-oauth_lifecycle.json");
      const raw = JSON.parse(readFileSync(rawPath, "utf8"));
      expect(raw.command).toBe("record-oauth_lifecycle");
      expect(raw.stderr).toBe("");
      expect(raw.stdout).toBe(JSON.stringify({ provider_profile: "google-oauth-v2", authorized: true, refresh_operations: 2, version: "1.2.3", token_sha256: "a".repeat(64) }));
      expect(JSON.stringify(raw)).not.toContain("secret");
      const artifactRaw = JSON.parse(readFileSync(join(result.path, "raw/001-artifact_lifecycle.json"), "utf8"));
      expect(JSON.parse(artifactRaw.stdout)).toEqual({ action: "show", version: 2, daemon_restarted: true });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("retains only allowlisted refresh-probe diagnostics", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-refresh-diagnostic-"));
    try {
      const evidence = openC2RawEvidence({ root });
      evidence.record({ leg: "oauth_refresh_probe_diagnostic", source: "agent", command: "private command", stdout: { attempt: 1, probe_phase: "pi_command", child_exit_code: 1, child_signal: "SIGTERM", pi_event_class: "error", pi_error_class: "missing_terminal_event", model_terminal_class: "provider_failure", model_attempt_state: "settled", model_delivery_state: "effect_unknown", model_attempt_output_started: false, provider_status: 502, provider_request_id_observed: true, model_effect_code: "connection_lost", model_failure_code: "none", tool_called: false, tool_outcome: "not_observed", model_connection_state: "connected", model_invocation_count: 2, model_invocation_delta: 1, model_refresh_operation_count: 1, model_refresh_lifecycle_state: "failed", model_refresh_failure_code: "exchange_failed", graph_connection_state: "connected", graph_invocation_count: 1, graph_invocation_delta: 0, graph_invocation_lifecycle_state: "succeeded", graph_invocation_failure_code: "none", graph_refresh_operation_count: 0, graph_refresh_operation_delta: 0, graph_refresh_lifecycle_state: "none", graph_refresh_failure_code: "none", daemon_error_class: "model_oauth", daemon_model_stream_class: "response_failed", daemon_model_stream_output_started: true, daemon_model_stream_response_completed_observed: false, daemon_model_stream_response_done_observed: true, daemon_model_stream_valid_forwarded_event_count: 7, daemon_model_stream_last_event_class: "response_done", daemon_model_stream_last_event_contract_valid: true, refresh: "not_due", transcript: "private transcript" } });
      const result = evidence.finish({ runnerStatus: "fail", summary: { status: "blocked", reason: "REFRESH_DIAGNOSTIC_COMPLETE" } });
      const raw = JSON.parse(readFileSync(join(result.path, "raw/000-oauth_refresh_probe_diagnostic.json"), "utf8"));
      const projected = JSON.parse(raw.stdout);
      expect(projected).toMatchObject({ attempt: 1, child_exit_code: 1, pi_event_class: "error", pi_error_class: "missing_terminal_event", model_terminal_class: "provider_failure", model_attempt_state: "settled", model_delivery_state: "effect_unknown", model_attempt_output_started: false, provider_status: 502, provider_request_id_observed: true, model_effect_code: "connection_lost", model_failure_code: "none", model_invocation_delta: 1, graph_invocation_delta: 0, daemon_error_class: "model_oauth", daemon_model_stream_class: "response_failed", daemon_model_stream_output_started: true, daemon_model_stream_response_completed_observed: false, daemon_model_stream_response_done_observed: true, daemon_model_stream_valid_forwarded_event_count: 7, daemon_model_stream_last_event_class: "response_done", daemon_model_stream_last_event_contract_valid: true, refresh: "not_due" });
      expect(JSON.stringify(projected)).not.toContain("private");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("binds refresh diagnostics to exact model and Graph generations", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-refresh-ledger-"));
    const databasePath = join(root, "connect.sqlite");
    const database = new DatabaseSync(databasePath);
    try {
      database.exec("CREATE TABLE model_connections (connection_id TEXT, generation INTEGER, lifecycle_state TEXT); CREATE TABLE tool_connections (connection_id TEXT, generation INTEGER, lifecycle_state TEXT); CREATE TABLE oauth_operations (connection_id TEXT, operation_kind TEXT, lifecycle_state TEXT, failure_code TEXT, created_at TEXT); CREATE TABLE invocations (selected_connection_id TEXT, selected_connection_generation INTEGER, resource_address TEXT, lifecycle_state TEXT, model_attempts_json TEXT, effect_reason TEXT, failure_reason TEXT, created_at TEXT)");
      const attempt = JSON.stringify([{ connectionId: "model", connectionGeneration: 2, status: "settled", terminalClass: "effect_unknown", outputStarted: false, providerStatus: 502, providerRequestId: "private-request-id" }]).replaceAll("'", "''");
      database.exec(`INSERT INTO model_connections VALUES ('model', 2, 'connected'); INSERT INTO tool_connections VALUES ('graph', 2, 'connected'); INSERT INTO invocations VALUES ('model', 1, '{}', 'failed', '[]', NULL, 'dispatch_failed', '1'); INSERT INTO invocations VALUES ('model', 2, '{}', 'effect_unknown', '${attempt}', 'connection_lost', NULL, '2'); INSERT INTO invocations VALUES (NULL, NULL, '{"connectionId":"graph","connectionGeneration":1,"operationKey":"me"}', 'failed', '[]', NULL, 'dispatch_failed', '1'); INSERT INTO invocations VALUES (NULL, NULL, '{"connectionId":"graph","connectionGeneration":2,"operationKey":"me"}', 'succeeded', '[]', NULL, NULL, '2')`);
      const result = readRefreshProbeDiagnostic({ databasePath, modelConnection: { connectionId: "model", connectionGeneration: 2 }, graph: { connectionId: "graph", connectionGeneration: 2, operationKey: "me" } });
      expect(result).toMatchObject({ model_connection_state: "connected", model_invocation_count: 1, model_invocation_lifecycle_state: "effect_unknown", model_delivery_state: "effect_unknown", model_attempt_state: "settled", model_terminal_class: "effect_unknown", model_attempt_output_started: false, provider_status: 502, provider_request_id_observed: true, model_effect_code: "connection_lost", model_failure_code: "none", graph_connection_state: "connected", graph_invocation_count: 1, graph_invocation_lifecycle_state: "succeeded", graph_invocation_failure_code: "none" });
      expect(JSON.stringify(result)).not.toContain("private-request-id");
    } finally { database.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("fails closed when the witness budget is exhausted", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-evidence-budget-"));
    try {
      const evidence = openC2RawEvidence({ root });
      for (let index = 0; index < 128; index += 1) evidence.record({ leg: "agent_attach", source: "agent", command: "bounded", stdout: { observed: true } });
      expect(() => evidence.record({ leg: "agent_attach", source: "agent", command: "overflow", stdout: { observed: true } })).toThrow(/budget/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
