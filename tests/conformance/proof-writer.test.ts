import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { currentLiveProofSchema, writeProof } from "../../scripts/c0-live.mjs";
process.env.ENCLAVIS_FIXTURE_IMPORT = "1";
const { makeBlocked, validateBare } = await import("./live-proof.test");
const { makeCurrentRichPass, makeCurrentV10RichPass, validateSelected } = await import("./live-proof-negatives.test");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

const refreshManifestEvidence = (fixture: { bundle: string }) => {
  const manifestPath = `${fixture.bundle}/manifest.json`;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.evidence_files = manifest.evidence_files.map((entry: { path: string }) => ({ ...entry, sha256: sha(readFileSync(`${fixture.bundle}/${entry.path}`)) }));
  writeFileSync(manifestPath, JSON.stringify(manifest));
};

describe("production proof writer", () => {
  it.each(["pass", "fail", "blocked"])("writes and validates a %s staged bundle", (verdict) => {
    const fixture = verdict === "pass" ? makeCurrentV10RichPass() : makeBlocked();
    const inventoryPath = `${fixture.temp}/inventory-copy.json`;
    copyFileSync(`${fixture.bundle}/artifact_inventory.json`, inventoryPath);
    const manifestPath = `${fixture.bundle}/manifest.json`;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.schema = currentLiveProofSchema;
    manifest.verdict = verdict;
    if (verdict === "pass") { delete manifest.blockers; delete manifest.executed_attempts; delete manifest.unexecuted_requirements; }
    writeProof({ activeProofRoot: fixture.bundle, inventoryPath, evidence: manifest.evidence_files.map((entry: { path: string }) => entry.path), manifest });
    expect(JSON.parse(readFileSync(manifestPath, "utf8")).schema).toBe(currentLiveProofSchema);
    try {
      if (verdict === "pass") expect(() => validateSelected(fixture)).not.toThrow();
      else if (verdict === "blocked") expect(() => validateBare(fixture)).not.toThrow();
      else expect(() => validateBare(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("writes and validates a V10 blocked resource-observation diagnostic", () => {
    const fixture = makeBlocked();
    try {
      const manifestPath = `${fixture.bundle}/manifest.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const violations = [{ code: "measurement_observation_unavailable", field: "measurement", before: null, after: false }];
      const diagnostic = {
        schema: "C0IdleResourceDiagnosticV2",
        stage: "settling",
        classification: "environment_blocked",
        code: "measurement_observation_unavailable",
        message: `idle resource measurement blocked: ${JSON.stringify({ stage: "settling", violations })}`,
        window_ms: 5000,
        actual_window_ms: 0,
        violations,
        settling: { timeout_ms: 30000, poll_ms: 100, quiescence_ms: 5000, snapshots: [], outcome: "blocked" },
        process_attribution: { method: "launchd_pid_domain", status: "unavailable", before: null, after: null, owned_comparison: { stable: false, violations: [] }, foreign_comparison: { stable: false, violations: [] }, outcome: "environment_blocked" },
        window_comparison: { stable: false, violations },
      };
      writeFileSync(`${fixture.bundle}/evidence/resource-measurement.json`, `${JSON.stringify(diagnostic)}\n`);
      manifest.schema = currentLiveProofSchema;
      manifest.resource_measurement_diagnostic = diagnostic;
      manifest.evidence_files.push({ path: "evidence/resource-measurement.json", sha256: sha(readFileSync(`${fixture.bundle}/evidence/resource-measurement.json`)) });
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const inventoryPath = `${fixture.temp}/inventory-copy.json`;
      copyFileSync(`${fixture.bundle}/artifact_inventory.json`, inventoryPath);
      writeProof({ activeProofRoot: fixture.bundle, inventoryPath, evidence: manifest.evidence_files.map((entry: { path: string }) => entry.path), manifest });
      expect(() => validateBare(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("writes and validates a V10 baseline resource-budget diagnostic", () => {
    const fixture = makeBlocked();
    try {
      const manifestPath = `${fixture.bundle}/manifest.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const violations = [{ code: "resource_budget_exceeded", field: "total_phys_footprint_bytes", before: false, after: true }];
      const diagnostic = {
        schema: "C0IdleResourceDiagnosticV2",
        stage: "baseline",
        classification: "product_failure",
        code: "resource_budget_exceeded",
        message: `idle resource measurement failed: ${JSON.stringify({ stage: "baseline", violations })}`,
        window_ms: 5000,
        actual_window_ms: 0,
        app_pid: 10,
        daemon_pid: 11,
        pids: [10, 11, 12],
        roles: { "10": "tauri", "11": "connectd", "12": "webkit-webcontent" },
        footprint: { available: true, total_phys_footprint_bytes: 130000000, per_pid: [] },
        total_phys_footprint_bytes: 130000000,
        max_total_footprint_bytes: 128000000,
        violations,
        settling: { timeout_ms: 30000, poll_ms: 100, quiescence_ms: 5000, snapshots: [], outcome: "quiescent" },
        process_attribution: { method: "launchd_pid_domain", status: "unavailable", before: null, after: null, owned_comparison: { stable: false, violations: [] }, foreign_comparison: { stable: false, violations: [] }, outcome: "product_failure" },
        window_comparison: { stable: false, violations },
      };
      writeFileSync(`${fixture.bundle}/evidence/resource-measurement.json`, `${JSON.stringify(diagnostic)}\n`);
      manifest.schema = currentLiveProofSchema;
      manifest.verdict = "fail";
      manifest.resource_measurement_diagnostic = diagnostic;
      manifest.evidence_files.push({ path: "evidence/resource-measurement.json", sha256: sha(readFileSync(`${fixture.bundle}/evidence/resource-measurement.json`)) });
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const inventoryPath = `${fixture.temp}/inventory-copy.json`;
      copyFileSync(`${fixture.bundle}/artifact_inventory.json`, inventoryPath);
      writeProof({ activeProofRoot: fixture.bundle, inventoryPath, evidence: manifest.evidence_files.map((entry: { path: string }) => entry.path), manifest });
      expect(() => validateBare(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a V6 public listener even when the raw and structured evidence agree", () => {
    const fixture = makeCurrentRichPass();
    try {
      const measurementPath = `${fixture.bundle}/evidence/resource-measurement.json`;
      const measurement = JSON.parse(readFileSync(measurementPath, "utf8"));
      const publicListener = "connectd 99 user 9u IPv4 0 0 TCP *:9999 (LISTEN)";
      measurement.network.connections.push(publicListener);
      measurement.network.observations.push({ pid: 99, loopback: false, listening: true });
      measurement.network.observed_count = 2;
      measurement.network.count = 1;
      writeFileSync(measurementPath, `${JSON.stringify(measurement)}\n`);
      const acceptancePath = `${fixture.bundle}/evidence/acceptance-observations.json`;
      const acceptance = JSON.parse(readFileSync(acceptancePath, "utf8"));
      acceptance.listener_observations.initial = { ...acceptance.listener_observations.initial, connections: measurement.network.connections, observations: measurement.network.observations, observed_count: 2, count: 1 };
      writeFileSync(acceptancePath, `${JSON.stringify(acceptance)}\n`);
      const manifestPath = `${fixture.bundle}/manifest.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.resource_measurement = measurement;
      manifest.acceptance_observations = acceptance;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      refreshManifestEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/initial listener observations: initial\.unexpected_traffic_count/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("accepts multiple loopback services when the one daemon owns every listener", () => {
    const fixture = makeCurrentRichPass();
    try {
      const measurementPath = `${fixture.bundle}/evidence/resource-measurement.json`;
      const measurement = JSON.parse(readFileSync(measurementPath, "utf8"));
      const connection = measurement.network.connections[0];
      const observation = measurement.network.observations[0];
      measurement.network.connections = Array(4).fill(connection);
      measurement.network.observations = Array(4).fill(observation);
      measurement.network.observed_count = 4;
      measurement.network.allowed_loopback_count = 4;
      writeFileSync(measurementPath, `${JSON.stringify(measurement)}\n`);
      const acceptancePath = `${fixture.bundle}/evidence/acceptance-observations.json`;
      const acceptance = JSON.parse(readFileSync(acceptancePath, "utf8"));
      acceptance.listener_observations.initial = { ...acceptance.listener_observations.initial, connections: measurement.network.connections, observations: measurement.network.observations, observed_count: 4, allowed_loopback_count: 4 };
      writeFileSync(acceptancePath, `${JSON.stringify(acceptance)}\n`);
      const manifestPath = `${fixture.bundle}/manifest.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.resource_measurement = measurement;
      manifest.acceptance_observations = acceptance;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      refreshManifestEvidence(fixture);
      expect(() => validateSelected(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("derives zero attached agents from an inactive discovered agent catalogue", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const inactiveCatalogue = { schema: "AgentSnapshotV1", status: "ready", agents: [{ agentId: "codex", displayName: "Codex", installed: false, attached: false, certified: false, generation: 0, lastGeneration: 0 }] };
      for (const name of ["public-browser.json", "npx-real-browser-open.json"]) {
        const path = `${fixture.bundle}/evidence/${name}`;
        const evidence = JSON.parse(readFileSync(path, "utf8"));
        evidence.owned_render_observation.status_snapshot.product.agentAccess = inactiveCatalogue;
        writeFileSync(path, `${JSON.stringify(evidence)}\n`);
      }
      refreshManifestEvidence(fixture);
      expect(() => validateSelected(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("compares the complete V6 rendered projection across hosts", () => {
    const fixture = makeCurrentRichPass();
    try {
      const tauriPath = `${fixture.bundle}/evidence/tauri-ui.json`;
      const tauri = JSON.parse(readFileSync(tauriPath, "utf8"));
      tauri.rendered_projection.indicator_color = "rgb(0, 0, 255)";
      writeFileSync(tauriPath, `${JSON.stringify(tauri)}\n`);
      const manifestPath = `${fixture.bundle}/manifest.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.host_adapters.tauri.rendered_projection.indicator_color = "rgb(0, 0, 255)";
      writeFileSync(manifestPath, JSON.stringify(manifest));
      refreshManifestEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/initial cross-host agreement: initial\.rendered_projection/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("requires the V6 production preflight facts", () => {
    const fixture = makeCurrentRichPass();
    try {
      const preflightPath = `${fixture.bundle}/evidence/preflight.json`;
      const preflight = JSON.parse(readFileSync(preflightPath, "utf8"));
      preflight.production.data_directory_exists = true;
      writeFileSync(preflightPath, `${JSON.stringify(preflight)}\n`);
      const acceptancePath = `${fixture.bundle}/evidence/acceptance-observations.json`;
      const acceptance = JSON.parse(readFileSync(acceptancePath, "utf8")); acceptance.preflight = preflight;
      writeFileSync(acceptancePath, `${JSON.stringify(acceptance)}\n`);
      const manifestPath = `${fixture.bundle}/manifest.json`;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")); manifest.acceptance_observations.preflight = preflight;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      refreshManifestEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/clean-state preflight: preflight\.production\.data_directory_exists/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
});
