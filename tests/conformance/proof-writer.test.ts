import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { currentLiveProofSchema, writeProof } from "../../scripts/c0-live.mjs";
process.env.ENCLAVIS_FIXTURE_IMPORT = "1";
const { makeBlocked, validateBare } = await import("./live-proof.test");
const { makeRichPass, validateSelected } = await import("./live-proof-negatives.test");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

const upgradePassFixtureToV5 = (fixture: { bundle: string }) => {
  const manifestPath = `${fixture.bundle}/manifest.json`;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const healthy = { daemon: "connectd is healthy", connections: "0 models · 0 tool sources", catalogue: "0 models · 0 tools", agents: "0 attached agents", indicator: "healthy", indicator_color: "rgb(136, 213, 167)", transport: "unix-domain · database owner connectd" };
  const unavailable = { daemon: "connectd is unavailable", connections: "Unavailable while connectd is stopped", catalogue: "Unavailable while connectd is stopped", agents: "Unavailable while connectd is stopped", indicator: "unavailable", indicator_color: "rgb(224, 122, 122)", transport: "Waiting for the one local owner" };
  const preflight = { production: { label_loaded: false, plist_exists: false, control_socket_exists: false, data_directory_exists: false, launch_agent_plist_path: "<private-redacted>", control_socket_path: "<private-redacted>", data_directory_path: "<private-redacted>", install_destination: { path: "<production-app-destination>", exists: false } }, sandbox: { label_loaded: false, plist_exists: false, control_socket_exists: false, data_directory_exists: false, install_destination: { path: "<acceptance-app-destination>", exists: false } } };
  const writeEvidence = (name: string, value: unknown) => writeFileSync(`${fixture.bundle}/evidence/${name}`, `${JSON.stringify(value)}\n`);
  const browserPath = `${fixture.bundle}/evidence/public-browser.json`;
  const browser = JSON.parse(readFileSync(browserPath, "utf8")); browser.rendered_projection = healthy; browser.unavailable_rendered_projection = unavailable; writeEvidence("public-browser.json", browser);
  const tauriPath = `${fixture.bundle}/evidence/tauri-ui.json`;
  const tauri = JSON.parse(readFileSync(tauriPath, "utf8")); tauri.rendered_projection = healthy; tauri.unavailable_rendered_projection = unavailable; writeEvidence("tauri-ui.json", tauri);
  const lifecyclePath = `${fixture.bundle}/evidence/lifecycle.json`;
  const lifecycle = JSON.parse(readFileSync(lifecyclePath, "utf8")); lifecycle.recovery.browser_rendered_projection = healthy; lifecycle.recovery.tauri_rendered_projection = healthy; writeEvidence("lifecycle.json", lifecycle);
  const ownerPath = `${fixture.bundle}/evidence/owner-snapshots.json`;
  const owner = JSON.parse(readFileSync(ownerPath, "utf8")); owner.recovery.digest = sha(JSON.stringify(lifecycle.recovery)); writeEvidence("owner-snapshots.json", owner);
  writeEvidence("preflight.json", preflight);
  const acceptancePath = `${fixture.bundle}/evidence/acceptance-observations.json`;
  const acceptance = JSON.parse(readFileSync(acceptancePath, "utf8")); acceptance.preflight = preflight; writeEvidence("acceptance-observations.json", acceptance);
  manifest.schema = "LiveProofV5";
  manifest.acceptance_observations.preflight = preflight;
  manifest.host_adapters = { browser: { status: "pass", database_owner: "connectd", ui_build_sha256: manifest.host_adapters.browser.ui_build_sha256, rendered_projection: healthy, real_browser_observer: "Chrome CDP" }, tauri: { status: "pass", database_owner: "connectd", ui_build_sha256: manifest.host_adapters.tauri.ui_build_sha256, rendered_projection: healthy, launch_services: true } };
  manifest.evidence_files = manifest.evidence_files.map((entry: { path: string }) => ({ ...entry, sha256: sha(readFileSync(`${fixture.bundle}/${entry.path}`)) }));
  writeFileSync(manifestPath, JSON.stringify(manifest));
};

const refreshManifestEvidence = (fixture: { bundle: string }) => {
  const manifestPath = `${fixture.bundle}/manifest.json`;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.evidence_files = manifest.evidence_files.map((entry: { path: string }) => ({ ...entry, sha256: sha(readFileSync(`${fixture.bundle}/${entry.path}`)) }));
  writeFileSync(manifestPath, JSON.stringify(manifest));
};

describe("production proof writer", () => {
  it.each(["pass", "fail", "blocked"])("writes and validates a %s staged bundle", (verdict) => {
    const fixture = verdict === "pass" ? makeRichPass() : makeBlocked();
    if (verdict === "pass") upgradePassFixtureToV5(fixture);
    const inventoryPath = `${fixture.temp}/inventory-copy.json`;
    copyFileSync(`${fixture.bundle}/artifact_inventory.json`, inventoryPath);
    const manifestPath = `${fixture.bundle}/manifest.json`;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.schema = currentLiveProofSchema;
    manifest.verdict = verdict;
    if (verdict === "pass") { delete manifest.blockers; delete manifest.executed_attempts; delete manifest.unexecuted_requirements; }
    writeProof({ activeProofRoot: fixture.bundle, inventoryPath, evidence: manifest.evidence_files.map((entry: { path: string }) => entry.path), manifest });
    expect(JSON.parse(readFileSync(manifestPath, "utf8")).schema).toBe("LiveProofV5");
    try {
      if (verdict === "pass") expect(() => validateSelected(fixture)).not.toThrow();
      else if (verdict === "blocked") expect(() => validateBare(fixture)).not.toThrow();
      else expect(() => validateBare(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a V5 public listener even when the raw and structured evidence agree", () => {
    const fixture = makeRichPass();
    try {
      upgradePassFixtureToV5(fixture);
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

  it("compares the complete V5 rendered projection across hosts", () => {
    const fixture = makeRichPass();
    try {
      upgradePassFixtureToV5(fixture);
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

  it("requires the V5 production preflight facts", () => {
    const fixture = makeRichPass();
    try {
      upgradePassFixtureToV5(fixture);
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
