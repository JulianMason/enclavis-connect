import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
process.env.ENCLAVIS_FIXTURE_IMPORT = "1";
const { makeBlocked, makePassShape, passMeasurementV8, png, refreshEvidenceHash, validateBare, validateSelected, writeEvidence } = await import("./live-proof.test");
const { makeCurrentV10RichPass: makeCurrentV10Fixture } = await import("./live-proof-v10-fixture");

const root = new URL("../..", import.meta.url).pathname;
const profile = JSON.parse(readFileSync(join(root, "docs/live-proof/resource-profile-v1.json"), "utf8"));
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const inventoryDigest = (inventory: Record<string, any>) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const writeArtifacts = (fixture: { temp: string }) => {
  mkdirSync(join(fixture.temp, "artifacts"), { recursive: true });
  writeFileSync(join(fixture.temp, "artifacts/preview.dmg"), "dmg");
  writeFileSync(join(fixture.temp, "artifacts/preview.tgz"), "npm");
};
const makeRichPass = () => { const fixture = makePassShape(); const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8")); writeEvidence(fixture, { "public-browser.json": { observer: "Chrome CDP", status: "pass", browser_status_owner: "connectd", rendered_projection: { indicator: "healthy", indicator_color: "rgb(136, 213, 167)" }, unavailable_rendered_projection: { indicator: "unavailable", indicator_color: "rgb(224, 122, 122)", connections: "Unavailable while connectd is stopped", catalogue: "Unavailable while connectd is stopped", agents: "Unavailable while connectd is stopped" }, rendered_text: "0 attached agents", initial_status_requests: 1, visible_cadence_baseline_status_requests: 2, before_hidden_status_requests: 3, hidden_status_requests: 3, after_foreground_status_requests: 4 }, "browser-security.json": { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, never_issued_capability: 401, all_rejected: true }, "tauri-ui.json": { status: "pass", launch_services: "open -na <installed-app>", rendered_window_title: "Enclavis Connect", refresh_process_id: 1234, refresh_count_before_background: 1, refresh_count_after_hidden: 1, refresh_count_after_foreground: 2, indicator_state: "healthy" }, "owner-snapshots.json": { browser: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, tauri: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, recovery: { digest: "recovery" } }, "public-transcript.json": { schema: "C0PublicTranscriptV3", all_paths_redacted: true, events: [{ surface: "browser", action: "hidden for one bounded cadence then foregrounded", outcome: { before: { status_requests: 3 }, during: { status_requests: 3 }, after: { status_requests: 4 } } }, {}, {}, {}] }, "npx-real-browser-open.json": { status: "pass", owner: "connectd", rendered_projection: { daemon: "connectd is healthy", indicator: "healthy" } }, "lifecycle.json": { database_owner: "connectd", daemon_kill_recovery: true, browser_quit_survives: true, tauri_quit_survives: true, preserved_projection: true }, "cleanup.json": { state_preserved_then_removed: true, public_ui_actions_completed: true }, "release.json": { release_status: "Developer Preview — not notarized", artifact_sizes: inventory.sizes, dmg_sha256: inventory.artifacts[0].sha256, npm_sha256: inventory.artifacts[1].sha256, resource_profile_sha256: inventory.resource_profile_sha256 } }); return fixture; };
const makeCurrentRichPass = () => {
  const fixture = makeRichPass();
  const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
  const healthyStatus = { schema: "ControlStatusV1", product: { schema: "ProductProjectionV1", daemon: { status: "healthy", mode: "empty", socketTransport: "unix-domain" }, connections: { schema: "ConnectionSnapshotV1", authorityId: "local", status: "empty", generation: 0, models: [], toolSources: [] }, catalogue: { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [], modelCount: 0, toolCount: 0 }, agentAccess: { schema: "AgentSnapshotV1", status: "empty", agents: [] } }, database: { owner: "connectd", schemaVersion: 1 }, credentialStore: { mode: "os-credential-store", available: true, secretMaterialRead: false }, browser: { origin: "http://127.0.0.1:12345", transport: "authenticated-same-origin" } };
  const healthyProjection = { daemon: "connectd is healthy", connections: "0 models · 0 tool sources", catalogue: "0 models · 0 tools", agents: "0 attached agents", indicator: "healthy", indicator_color: "rgb(136, 213, 167)", transport: "unix-domain · database owner connectd" };
  const unavailableProjection = { daemon: "connectd is unavailable", connections: "Unavailable while connectd is stopped", catalogue: "Unavailable while connectd is stopped", agents: "Unavailable while connectd is stopped", indicator: "unavailable", indicator_color: "rgb(224, 122, 122)", transport: "Waiting for the one local owner" };
  const digest = (value: unknown) => sha(JSON.stringify(value));
  const write = (name: string, value: unknown) => writeFileSync(join(fixture.bundle, `evidence/${name}`), `${JSON.stringify(value)}\n`);
  const browser = JSON.parse(readFileSync(join(fixture.bundle, "evidence/public-browser.json"), "utf8"));
  const publicHandoff = { schema: "BrowserOpenReceiptV1", status: "pass", mechanism: "macos-open-command", open_exit_status: 0, target_origin: "http://127.0.0.1:12345", target_fragment: "#ticket=<redacted>", ticket_sha256: "a".repeat(64), issued_at: "2026-01-01T00:00:00.000Z", open_returned_at: "2026-01-01T00:00:01.000Z", redeemed_at: "2026-01-01T00:00:02.000Z", session_issued: true, raw_capability_persisted: false };
  const healthyRenderedText = "connectd is healthy\nunix-domain · database owner connectd\nConnections\n0 models · 0 tool sources\nCatalogue\n0 models · 0 tools\nAgents\n0 attached agents";
  const ownedRenderObservation = { status: "pass", browser: "Chrome", ticket_sha256: "b".repeat(64), isolated_profile: true, owned_child: true, child_pid: 1234, child_start_identity: "Mon Jan  1 00:00:00 2026", rendered_projection: healthyProjection, rendered_text: healthyRenderedText, status_snapshot: healthyStatus, owner: "connectd" };
  Object.assign(browser, { public_command: "installed enclavis-connect open", public_handoff: publicHandoff, owned_render_observation: ownedRenderObservation, rendered_projection: healthyProjection, foreground_rendered_projection: healthyProjection, unavailable_rendered_projection: unavailableProjection, unavailable_status_snapshot: null, rendered_text: healthyRenderedText, browser_status_snapshot: healthyStatus, browser_status_snapshot_digest: digest(healthyStatus), foreground_status_snapshot: healthyStatus, foreground_status_snapshot_digest: digest(healthyStatus), exact_ui_build_sha256: inventory.ui_build_sha256, initial_status_generation: 1, initial_completed_request_count: 1, foreground_baseline_status_generation: 2, foreground_baseline_completed_request_count: 2, foreground_status_generation: 3, foreground_completed_request_count: 3, browser_request_trace: { status: 3, inFlight: 0, maxInFlight: 1, completedRequestCount: 3, completedGeneration: 3, requests: [1, 2, 3].map((generation) => ({ request_id: `request-${generation}`, generation, outcome: "finished", http_status: 200, body: healthyStatus })) } });
  write("public-browser.json", browser);
  const tauri = JSON.parse(readFileSync(join(fixture.bundle, "evidence/tauri-ui.json"), "utf8"));
  Object.assign(tauri, { rendered_projection: healthyProjection, foreground_rendered_projection: healthyProjection, unavailable_rendered_projection: unavailableProjection, unavailable_status_snapshot: null, rendered_text: "connectd is healthy\nunix-domain · database owner connectd\nConnections\n0 models · 0 tool sources\nCatalogue\n0 models · 0 tools\nAgents\n0 attached agents", status_snapshot: healthyStatus, foreground_status_snapshot: healthyStatus, foreground_status_snapshot_present: true, foreground_status_snapshot_digest: digest(healthyStatus), tauri_status_snapshot_digest: digest(healthyStatus), exact_app_executable_sha256: inventory.app_executable_sha256, exact_sidecar_sha256: inventory.daemon_sidecar_sha256, exact_ui_build_sha256: inventory.ui_build_sha256, screenshot_evidence: "evidence/tauri-refresh-proof.png", screenshot_sha256: sha("phase-initial"), foreground_indicator_state: "healthy", indicator_state: "healthy" });
  write("tauri-ui.json", tauri);
  const lifecycle = JSON.parse(readFileSync(join(fixture.bundle, "evidence/lifecycle.json"), "utf8"));
  lifecycle.recovery = { browser_status_snapshot: healthyStatus, browser_rendered_projection: healthyProjection, tauri_status_snapshot: healthyStatus, tauri_rendered_projection: healthyProjection };
  Object.assign(lifecycle, { owner_before_pid: 11, owner_after_browser_quit_pid: 11, recovered_pid: 12, owner_after_tauri_quit_pid: 12 });
  write("lifecycle.json", lifecycle);
  const owner = JSON.parse(readFileSync(join(fixture.bundle, "evidence/owner-snapshots.json"), "utf8"));
  Object.assign(owner, { browser: { digest: digest(healthyStatus), daemon_status: "healthy", indicator_state: "healthy" }, tauri: { digest: digest(healthyStatus), daemon_status: "healthy", indicator_state: "healthy" }, recovery: { digest: digest(lifecycle.recovery) } });
  write("owner-snapshots.json", owner);
  const npx = JSON.parse(readFileSync(join(fixture.bundle, "evidence/npx-real-browser-open.json"), "utf8"));
  Object.assign(npx, { schema: "NpxRealBrowserOpenSmokeV1", status: "pass", status_snapshot: healthyStatus, rendered_projection: healthyProjection, rendered_text: healthyRenderedText, owner: "connectd", public_command: "npx --yes --package <exact-tgz> -- enclavis-connect open", default_browser_open_suppressed: true, loopback_url_returned: true, browser_observer: "Chrome", public_handoff: { ...publicHandoff, ticket_sha256: "c".repeat(64), redemption: { redeemed: true, session_issued: true, redeemed_at: publicHandoff.redeemed_at } }, owned_render_observation: { ...ownedRenderObservation, ticket_sha256: "d".repeat(64), rendered_projection: healthyProjection, rendered_text: healthyRenderedText, status_snapshot: healthyStatus, owner: "connectd" } });
  write("npx-real-browser-open.json", npx);
  const transcript = JSON.parse(readFileSync(join(fixture.bundle, "evidence/public-transcript.json"), "utf8"));
  transcript.command_forms = ["npm install <exact-tgz>", "installed enclavis-connect open", "npx --yes --package <exact-tgz> -- enclavis-connect open", "open -na <installed-app>"];
  write("public-transcript.json", transcript);
  const phaseText = {
    healthy: healthyRenderedText,
    unavailable: "connectd is unavailable\nWaiting for the one local owner\nConnections\nUnavailable while connectd is stopped\nCatalogue\nUnavailable while connectd is stopped\nAgents\nUnavailable while connectd is stopped",
  };
  const phaseData = [
    ["tauri-refresh-proof", phaseText.healthy, "healthy", "rgb(136, 213, 167)", [136, 213, 167]],
    ["tauri-recovered", phaseText.healthy, "healthy", "rgb(136, 213, 167)", [136, 213, 167]],
    ["tauri-preserve", phaseText.unavailable, "unavailable", "rgb(224, 122, 122)", [224, 122, 122]],
    ["tauri-remove", phaseText.unavailable, "unavailable", "rgb(224, 122, 122)", [224, 122, 122]],
  ] as const;
  for (const [name, rendered_text, indicator_state, indicator_color, indicatorColour] of phaseData) {
    const screenshotPath = `evidence/${name}.png`;
    writeFileSync(join(fixture.bundle, screenshotPath), png(200, 100, false, indicatorColour));
    write(name + ".json", { rendered_text, indicator_state, indicator_color, screenshot_path: screenshotPath });
  }
  tauri.screenshot_sha256 = sha(readFileSync(join(fixture.bundle, "evidence/tauri-refresh-proof.png")));
  write("tauri-ui.json", tauri);
  rmSync(join(fixture.bundle, "evidence/tauri.png"));
  rmSync(join(fixture.bundle, "evidence/tauri.json"));
  const preflight = { production: { label_loaded: false, plist_exists: false, control_socket_exists: false, data_directory_exists: false, launch_agent_plist_path: "<private-redacted>", control_socket_path: "<private-redacted>", data_directory_path: "<private-redacted>", install_destination: { path: "<production-app-destination>", exists: false } }, sandbox: { label_loaded: false, plist_exists: false, control_socket_exists: false, data_directory_exists: false, install_destination: { path: "<acceptance-app-destination>", exists: false } } };
  write("preflight.json", preflight);
  const acceptancePath = join(fixture.bundle, "evidence/acceptance-observations.json");
  const acceptance = JSON.parse(readFileSync(acceptancePath, "utf8"));
  acceptance.preflight = preflight;
  acceptance.process_executable_hashes.recovery.daemon.pid = 12;
  acceptance.listener_observations.recovery = { ...acceptance.listener_observations.recovery, daemon_pid: 12, connections: ["connectd 12 user 9u IPv4 0 0 TCP 127.0.0.1:12345 (LISTEN)"], observations: [{ pid: 12, loopback: true, listening: true }] };
  write("acceptance-observations.json", acceptance);
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.schema = "LiveProofV8";
  manifest.resource_measurement = passMeasurementV8();
  write("resource-measurement.json", manifest.resource_measurement);
  manifest.acceptance_observations = acceptance;
  manifest.host_adapters = { browser: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: healthyProjection, foreground_rendered_projection: healthyProjection, unavailable_rendered_projection: unavailableProjection, real_browser_observer: "Chrome CDP" }, tauri: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: healthyProjection, foreground_rendered_projection: healthyProjection, unavailable_rendered_projection: unavailableProjection, launch_services: true } };
  manifest.evidence_files = manifest.evidence_files.filter((entry: { path: string }) => !["evidence/tauri.png", "evidence/tauri.json"].includes(entry.path));
  for (const [name] of phaseData) manifest.evidence_files.push({ path: `evidence/${name}.json`, sha256: sha(readFileSync(join(fixture.bundle, `evidence/${name}.json`))) }, { path: `evidence/${name}.png`, sha256: sha(readFileSync(join(fixture.bundle, `evidence/${name}.png`))) });
  manifest.evidence_files = manifest.evidence_files.map((entry: { path: string }) => ({ ...entry, sha256: sha(readFileSync(join(fixture.bundle, entry.path))) }));
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return fixture;
};
const makeCurrentV10RichPass = () => makeCurrentV10Fixture(makeCurrentRichPass);
const readEvidence = (fixture: { bundle: string }, name: string) => JSON.parse(readFileSync(join(fixture.bundle, `evidence/${name}`), "utf8"));
const writeEvidenceJson = (fixture: { bundle: string }, name: string, value: unknown) => writeFileSync(join(fixture.bundle, `evidence/${name}`), `${JSON.stringify(value)}\n`);
const resealEvidence = (fixture: { bundle: string }) => {
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.evidence_files = manifest.evidence_files.map((entry: { path: string }) => ({ ...entry, sha256: sha(readFileSync(join(fixture.bundle, entry.path))) }));
  writeFileSync(manifestPath, JSON.stringify(manifest));
};
const reconcileStatusSurface = (fixture: { bundle: string }, snapshot: Record<string, any>, projection: Record<string, string>) => {
  const digest = sha(JSON.stringify(snapshot));
  const browser = readEvidence(fixture, "public-browser.json");
  Object.assign(browser, { browser_status_snapshot: snapshot, browser_status_snapshot_digest: digest, foreground_status_snapshot: snapshot, foreground_status_snapshot_digest: digest, rendered_projection: projection, foreground_rendered_projection: projection });
  writeEvidenceJson(fixture, "public-browser.json", browser);
  const tauri = readEvidence(fixture, "tauri-ui.json");
  Object.assign(tauri, { status_snapshot: snapshot, tauri_status_snapshot_digest: digest, foreground_status_snapshot: snapshot, foreground_status_snapshot_digest: digest, rendered_projection: projection, foreground_rendered_projection: projection });
  writeEvidenceJson(fixture, "tauri-ui.json", tauri);
  const lifecycle = readEvidence(fixture, "lifecycle.json");
  lifecycle.recovery = { browser_status_snapshot: snapshot, browser_rendered_projection: projection, tauri_status_snapshot: snapshot, tauri_rendered_projection: projection };
  writeEvidenceJson(fixture, "lifecycle.json", lifecycle);
  const owner = readEvidence(fixture, "owner-snapshots.json");
  owner.browser.digest = digest; owner.tauri.digest = digest; owner.recovery.digest = sha(JSON.stringify(lifecycle.recovery));
  writeEvidenceJson(fixture, "owner-snapshots.json", owner);
  const npx = readEvidence(fixture, "npx-real-browser-open.json");
  Object.assign(npx, { status_snapshot: snapshot, rendered_projection: projection });
  writeEvidenceJson(fixture, "npx-real-browser-open.json", npx);
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.host_adapters.browser.rendered_projection = projection; manifest.host_adapters.browser.foreground_rendered_projection = projection;
  manifest.host_adapters.tauri.rendered_projection = projection; manifest.host_adapters.tauri.foreground_rendered_projection = projection;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  resealEvidence(fixture);
};
describe("C0-LIVE negative evidence validation", () => {
  const mutateV8Measurement = (fixture: { bundle: string }, mutate: (measurement: Record<string, any>) => void) => {
    const manifestPath = join(fixture.bundle, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const measurement = JSON.parse(readFileSync(join(fixture.bundle, "evidence/resource-measurement.json"), "utf8"));
    mutate(measurement);
    manifest.resource_measurement = measurement;
    writeFileSync(join(fixture.bundle, "evidence/resource-measurement.json"), `${JSON.stringify(measurement)}\n`);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    refreshEvidenceHash(fixture, "resource-measurement.json");
  };

  it.each([
    ["owned membership", (measurement: Record<string, any>) => { measurement.owned_webkit_pids = [13]; }, /V8 measured membership/],
    ["foreign derivation", (measurement: Record<string, any>) => { measurement.process_attribution.after.foreign_webkit_pids = [91]; }, /foreign derivation is not exact/],
    ["comparator mismatch", (measurement: Record<string, any>) => { measurement.process_attribution.owned_comparison = { stable: false, violations: [{ code: "process_set_changed", pid: 12, field: "pid_set", before: true, after: false }] }; }, /successful attribution comparisons are not stable/],
    ["wrong outcome", (measurement: Record<string, any>) => { measurement.process_attribution.outcome = "product_failure"; }, /successful measurement attribution is incomplete/],
  ])("rejects V8 %s mutations", (_label, mutate, expected) => {
    const fixture = makeCurrentRichPass();
    try { mutateV8Measurement(fixture, mutate); expect(() => validateSelected(fixture)).toThrow(expected); } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("requires a diagnostic when a V8 resource bundle is blocked", () => {
    const fixture = makeCurrentRichPass();
    try {
      const path = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.verdict = "blocked";
      manifest.blockers = [{ code: "RESOURCE", detail: "measurement blocked", observedAt: "2026-01-01T00:00:00.000Z", executed: true }];
      manifest.executed_attempts = ["measurement"];
      manifest.unexecuted_requirements = ["pass"];
      writeFileSync(path, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/V8 resource measurement diagnostic is missing/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a V8 manifest diagnostic that disagrees with resource evidence", () => {
    const fixture = makeCurrentRichPass();
    try {
      const path = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.resource_measurement_diagnostic = {
        schema: "C0IdleResourceDiagnosticV1",
        stage: "measured_window",
        classification: "environment_blocked",
        code: "webkit_attribution_unavailable",
        message: "idle resource measurement blocked: {\"stage\":\"measured_window\",\"violations\":[{\"code\":\"webkit_attribution_unavailable\"}]}",
        window_ms: 5000,
        actual_window_ms: 5000,
        settling: manifest.resource_measurement.settling,
        process_attribution: { method: "launchd_pid_domain", status: "unavailable", before: null, after: null, owned_comparison: { stable: false, violations: [] }, foreign_comparison: { stable: false, violations: [] }, outcome: "environment_blocked" },
        window_comparison: { stable: false, violations: [{ code: "webkit_attribution_unavailable" }] },
      };
      writeFileSync(path, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/diagnostic does not reconcile between manifest and evidence/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects browser raw rendered text that contradicts the accepted projection", () => {
    const fixture = makeCurrentRichPass();
    try {
      const path = join(fixture.bundle, "evidence/public-browser.json");
      const browser = JSON.parse(readFileSync(path, "utf8"));
      browser.rendered_text = "connectd is unavailable\nWaiting for the one local owner\n99 models · 88 tool sources\n77 models · 66 tools\n55 attached agents";
      writeFileSync(path, JSON.stringify(browser));
      refreshEvidenceHash(fixture, "public-browser.json");
      expect(() => validateSelected(fixture)).toThrow(/initial browser raw rendered observation/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects npx raw rendered text that contradicts the accepted projection", () => {
    const fixture = makeCurrentRichPass();
    try {
      const path = join(fixture.bundle, "evidence/npx-real-browser-open.json");
      const npx = JSON.parse(readFileSync(path, "utf8"));
      npx.rendered_text = "connectd is unavailable\nWaiting for the one local owner\n99 models · 88 tool sources\n77 models · 66 tools\n55 attached agents";
      writeFileSync(path, JSON.stringify(npx));
      refreshEvidenceHash(fixture, "npx-real-browser-open.json");
      expect(() => validateSelected(fixture)).toThrow(/npx browser raw rendered observation/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it.each([
    ["refresh-proof", "unavailable", "rgb(224, 122, 122)", /initial Tauri raw rendered observation/],
    ["remove", "healthy", "rgb(136, 213, 167)", /remove Tauri raw rendered observation/],
    ["recovered", "unavailable", "rgb(224, 122, 122)", /recovery Tauri raw rendered observation/],
    ["preserve", "healthy", "rgb(136, 213, 167)", /preserve Tauri raw rendered observation/],
  ])("rejects a %s screenshot companion observation that contradicts its phase", (phase, state, color, errorPattern) => {
    const fixture = makeCurrentRichPass();
    try {
      const path = join(fixture.bundle, `evidence/tauri-${phase}.json`);
      const companion = JSON.parse(readFileSync(path, "utf8"));
      companion.rendered_text = state === "healthy"
        ? "connectd is healthy\nunix-domain · database owner connectd\nConnections\n0 models · 0 tool sources\nCatalogue\n0 models · 0 tools\nAgents\n0 attached agents"
        : "connectd is unavailable\nWaiting for the one local owner\nConnections\nUnavailable while connectd is stopped\nCatalogue\nUnavailable while connectd is stopped\nAgents\nUnavailable while connectd is stopped";
      companion.indicator_state = state;
      companion.indicator_color = color;
      writeFileSync(path, JSON.stringify(companion));
      refreshEvidenceHash(fixture, `tauri-${phase}.json`);
      expect(() => validateSelected(fixture)).toThrow(errorPattern);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects phase screenshot pixels exchanged between healthy and unavailable states", () => {
    const fixture = makeCurrentRichPass();
    try {
      expect(() => validateSelected(fixture)).not.toThrow();
      const healthyPath = join(fixture.bundle, "evidence/tauri-recovered.png");
      const unavailablePath = join(fixture.bundle, "evidence/tauri-preserve.png");
      const healthy = readFileSync(healthyPath);
      const unavailable = readFileSync(unavailablePath);
      writeFileSync(healthyPath, unavailable);
      writeFileSync(unavailablePath, healthy);
      refreshEvidenceHash(fixture, "tauri-recovered.png");
      refreshEvidenceHash(fixture, "tauri-preserve.png");
      expect(() => validateSelected(fixture)).toThrow(/recovery Tauri screenshot pixels/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects rendered projection text forged away from an empty status snapshot", () => {
    const fixture = makeCurrentRichPass();
    try {
      const path = join(fixture.bundle, "evidence/public-browser.json");
      const browser = JSON.parse(readFileSync(path, "utf8"));
      browser.rendered_projection.connections = "7 models · 9 tool sources";
      writeFileSync(path, JSON.stringify(browser));
      const tauriPath = join(fixture.bundle, "evidence/tauri-ui.json");
      const tauri = JSON.parse(readFileSync(tauriPath, "utf8"));
      tauri.rendered_projection.connections = browser.rendered_projection.connections;
      writeFileSync(tauriPath, JSON.stringify(tauri));
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.host_adapters.browser.rendered_projection.connections = browser.rendered_projection.connections;
      manifest.host_adapters.tauri.rendered_projection.connections = tauri.rendered_projection.connections;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      refreshEvidenceHash(fixture, "public-browser.json");
      refreshEvidenceHash(fixture, "tauri-ui.json");
      expect(() => validateSelected(fixture)).toThrow(/initial browser projection derivation: initial browser\.connections observed=7 models · 9 tool sources expected=0 models · 0 tool sources/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects matching non-empty snapshots behind empty rendered projections", () => {
    const fixture = makeCurrentRichPass();
    try {
      const snapshot = { product: { daemon: { status: "healthy", socketTransport: "unix-domain" }, connections: { models: ["forged-model"], toolSources: ["forged-source"] }, catalogue: { models: ["forged-model"], tools: ["forged-tool"] }, agentAccess: { agents: ["forged-agent"] } }, database: { owner: "connectd" } };
      for (const [name, field] of [["public-browser.json", "browser_status_snapshot"], ["tauri-ui.json", "status_snapshot"]] as const) {
        const path = join(fixture.bundle, `evidence/${name}`);
        const value = JSON.parse(readFileSync(path, "utf8"));
        value[field] = snapshot;
        if (name === "public-browser.json") value.browser_status_snapshot_digest = sha(JSON.stringify(snapshot));
        else value.tauri_status_snapshot_digest = sha(JSON.stringify(snapshot));
        writeFileSync(path, JSON.stringify(value));
        refreshEvidenceHash(fixture, name);
      }
      const ownerPath = join(fixture.bundle, "evidence/owner-snapshots.json");
      const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
      owner.browser.digest = sha(JSON.stringify(snapshot)); owner.tauri.digest = sha(JSON.stringify(snapshot));
      writeFileSync(ownerPath, JSON.stringify(owner));
      refreshEvidenceHash(fixture, "owner-snapshots.json");
      expect(() => validateSelected(fixture)).toThrow(/initial browser projection derivation: initial browser\.connections observed=0 models · 0 tool sources expected=1 models · 1 tool sources/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a non-empty catalogue.models snapshot with reconciled projections", () => {
    const fixture = makeCurrentRichPass();
    try {
      const snapshot = { product: { daemon: { status: "healthy", socketTransport: "unix-domain" }, connections: { models: [], toolSources: [] }, catalogue: { models: ["forged-catalogue-model"], tools: [] }, agentAccess: { agents: [] } }, database: { owner: "connectd" } };
      const projection = { daemon: "connectd is healthy", connections: "0 models · 0 tool sources", catalogue: "1 models · 0 tools", agents: "0 attached agents", indicator: "healthy", indicator_color: "rgb(136, 213, 167)", transport: "unix-domain · database owner connectd" };
      reconcileStatusSurface(fixture, snapshot, projection);
      expect(() => validateSelected(fixture)).toThrow(/initial browser C0 empty product: initial browser\.catalogue\.models observed=1 expected=0/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a socketTransport forged to tcp with reconciled transport projections", () => {
    const fixture = makeCurrentRichPass();
    try {
      const snapshot = { product: { daemon: { status: "healthy", socketTransport: "tcp" }, connections: { models: [], toolSources: [] }, catalogue: { models: [], tools: [] }, agentAccess: { agents: [] } }, database: { owner: "connectd" } };
      const projection = { daemon: "connectd is healthy", connections: "0 models · 0 tool sources", catalogue: "0 models · 0 tools", agents: "0 attached agents", indicator: "healthy", indicator_color: "rgb(136, 213, 167)", transport: "tcp · database owner connectd" };
      reconcileStatusSurface(fixture, snapshot, projection);
      expect(() => validateSelected(fixture)).toThrow(/initial browser C0 empty product: initial browser\.daemon\.socketTransport observed=tcp expected=unix-domain/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a forged foreground projection", () => {
    const fixture = makeCurrentRichPass();
    try {
      const path = join(fixture.bundle, "evidence/public-browser.json");
      const browser = JSON.parse(readFileSync(path, "utf8"));
      browser.foreground_rendered_projection.catalogue = "7 models · 42 tools";
      writeFileSync(path, JSON.stringify(browser));
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.host_adapters.browser.foreground_rendered_projection.catalogue = browser.foreground_rendered_projection.catalogue;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      refreshEvidenceHash(fixture, "public-browser.json");
      expect(() => validateSelected(fixture)).toThrow(/foreground browser projection derivation: foreground browser\.catalogue observed=7 models · 42 tools expected=0 models · 0 tools/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a forged unavailable projection", () => {
    const fixture = makeCurrentRichPass();
    try {
      const path = join(fixture.bundle, "evidence/tauri-ui.json");
      const tauri = JSON.parse(readFileSync(path, "utf8"));
      tauri.unavailable_rendered_projection.transport = "tcp · database owner someone-else";
      writeFileSync(path, JSON.stringify(tauri));
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.host_adapters.tauri.unavailable_rendered_projection.transport = tauri.unavailable_rendered_projection.transport;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      refreshEvidenceHash(fixture, "tauri-ui.json");
      expect(() => validateSelected(fixture)).toThrow(/unavailable Tauri projection derivation: unavailable Tauri\.transport observed=tcp · database owner someone-else expected=Waiting for the one local owner/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("proves the current-schema acceptance path with real temporary artifacts", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      writeArtifacts(fixture);
      const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
      inventory.sizes.dmg_bytes = 3;
      inventory.sizes.npm_bytes = 3;
      inventory.artifact_set_sha256 = inventoryDigest(inventory);
      writeFileSync(join(fixture.bundle, "artifact_inventory.json"), JSON.stringify(inventory));
      const selectedBundle = join(fixture.docs, "C0", inventory.artifact_set_sha256);
      renameSync(fixture.bundle, selectedBundle);
      fixture.bundle = selectedBundle;
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.artifact_set_sha256 = inventory.artifact_set_sha256;
      manifest.artifact_sizes = inventory.sizes;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const releasePath = join(fixture.bundle, "evidence/release.json");
      const release = JSON.parse(readFileSync(releasePath, "utf8"));
      release.artifact_sizes = inventory.sizes;
      writeFileSync(releasePath, JSON.stringify(release));
      refreshEvidenceHash(fixture, "release.json");
      const result = execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), "--require-pass", "--bundle-root", fixture.bundle, "--artifact-root", fixture.temp], { cwd: root, encoding: "utf8" });
      expect(result.trim()).toBe("LiveProof validation: pass=1 blocked=0 structural=0 fail=0 total=1");
      expect(inventory.artifact_set_sha256).toBeTruthy();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("packaged public CLI rejects contradictory and unknown uninstall flags without invoking lifecycle", () => {
    const fixture = makeBlocked();
    try {
      const cli = join(root, "packages/connect/dist/public/cli.js");
      expect(existsSync(cli)).toBe(true);
      const recorder = join(fixture.temp, "recorder.mjs");
      const output = join(fixture.temp, "recorder-output");
      writeFileSync(recorder, "#!/usr/bin/env node\nimport { appendFileSync } from \"node:fs\"; appendFileSync(process.env.RECORDER_OUTPUT, process.argv.slice(2).join(\" \") + \"\\n\");\n");
      chmodSync(recorder, 0o755);
      for (const flags of [["--preserve", "--remove"], ["--remove", "--preserve"], ["--unknown"]]) {
        const result = spawnSync(process.execPath, [cli, "uninstall", ...flags], { cwd: root, encoding: "utf8", env: { ...process.env, ENCLAVIS_CONNECT_SIDECAR: recorder, RECORDER_OUTPUT: output } });
        expect(result.status).toBe(2);
        expect(result.stderr.trim()).toBe("Usage: enclavis-connect uninstall --preserve | --remove");
        expect(existsSync(output)).toBe(false);
      }
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects an artifact set directory with a forged basename under artifact set selection", () => {
    const fixture = makeBlocked();
    try {
      const forged = join(fixture.docs, "C0", "0".repeat(64));
      renameSync(fixture.bundle, forged);
      fixture.bundle = forged;
      expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--artifact-set", "0".repeat(64)], { cwd: root, stdio: "pipe" })).toThrow(/artifact selector, bundle basename, manifest and inventory artifact sets disagree/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects an artifact set directory with a forged basename under bundle root selection", () => {
    const fixture = makeBlocked();
    try {
      const forged = join(fixture.docs, "C0", "f".repeat(64));
      renameSync(fixture.bundle, forged);
      expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--bundle-root", forged], { cwd: root, stdio: "pipe" })).toThrow(/artifact selector, bundle basename, manifest and inventory artifact sets disagree/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects a manifest artifact set that disagrees with inventory", () => {
    const fixture = makeBlocked();
    try {
      const path = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.artifact_set_sha256 = "a".repeat(64);
      writeFileSync(path, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/artifact selector/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects conflicting selectors", () => {
    const fixture = makeBlocked();
    try {
      const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
       expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--artifact-set", inventory.artifact_set_sha256, "--bundle-root", fixture.bundle], { cwd: root, stdio: "pipe" })).toThrow(/--artifact-set and --bundle-root are conflicting selectors/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects an artifact root without an explicit selector", () => {
    const fixture = makeBlocked();
     try { expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--artifact-root", fixture.temp], { cwd: root, stdio: "pipe" })).toThrow(/--artifact-root requires an explicit bundle selector/); }
    finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects legacy inventory digest shape", () => {
    const fixture = makeBlocked();
    try {
      const path = join(fixture.bundle, "artifact_inventory.json");
      const inventory = JSON.parse(readFileSync(path, "utf8"));
      delete inventory.release_status; delete inventory.signing; delete inventory.notarization; delete inventory.resource_profile_sha256;
      writeFileSync(path, JSON.stringify(inventory));
      expect(() => validateBare(fixture)).toThrow(/legacy artifact inventory digest shape/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects a V2 bundle when it is offered for acceptance", () => {
    const fixture = makePassShape();
    try {
       const path = join(fixture.bundle, "manifest.json");
       const manifest = JSON.parse(readFileSync(path, "utf8"));
       manifest.schema = "LiveProofV2";
       delete manifest.acceptance_observations;
       delete manifest.security_negative.never_issued_capability;
       delete manifest.artifact_sizes.npm_bytes;
       for (const sample of [...manifest.resource_measurement.before, ...manifest.resource_measurement.after]) delete sample.executable_sha256;
       for (const delta of manifest.resource_measurement.per_pid_deltas) { delete delta.executable_sha256_before; delete delta.executable_sha256_after; }
       delete manifest.resource_measurement.network.observations;
       writeFileSync(path, JSON.stringify(manifest));
       writeArtifacts(fixture);
       expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--bundle-root", fixture.bundle, "--artifact-root", fixture.temp, "--require-pass"], { cwd: root, stdio: "pipe" })).toThrow(/live proof schema is not current for acceptance/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects aggregate CPU values that exceed the raw samples", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/resource-measurement.json");
      const measurement = JSON.parse(readFileSync(path, "utf8"));
      measurement.cpu_percent_sum_sample = 999;
      writeFileSync(path, JSON.stringify(measurement));
      refreshEvidenceHash(fixture, "resource-measurement.json");
      const manifest = JSON.parse(readFileSync(join(fixture.bundle, "manifest.json"), "utf8"));
      manifest.resource_measurement = measurement;
      writeFileSync(join(fixture.bundle, "manifest.json"), JSON.stringify(manifest));
       expect(() => validateSelected(fixture)).toThrow(/idle resource recorded aggregate does not reconcile with lowest-level samples/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it.each(["process_count", "total_rss_bytes", "total_phys_footprint_bytes", "network_count", "file_activity_count"])("rejects a forged reconstructed aggregate: %s", (aggregate) => {
    const fixture = makeRichPass();
    try {
      const measurementPath = join(fixture.bundle, "evidence/resource-measurement.json");
      const measurement = JSON.parse(readFileSync(measurementPath, "utf8"));
      if (aggregate === "process_count") measurement.process_count = 999;
      if (aggregate === "total_rss_bytes") measurement.total_rss_bytes = 999;
       if (aggregate === "total_phys_footprint_bytes") measurement.footprint.total_phys_footprint_bytes = 999;
       if (aggregate === "network_count") measurement.network.count = 999;
      if (aggregate === "file_activity_count") measurement.file_activity.count = 999;
      writeFileSync(measurementPath, JSON.stringify(measurement));
      refreshEvidenceHash(fixture, "resource-measurement.json");
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.resource_measurement = measurement;
      writeFileSync(manifestPath, JSON.stringify(manifest));
       expect(() => validateSelected(fixture)).toThrow(aggregate === "total_phys_footprint_bytes" ? /idle resource footprint samples do not cover the measured process set/ : aggregate === "network_count" ? /initial listener observations do not reconcile with resource measurement/ : /idle resource recorded aggregate does not reconcile with lowest-level samples/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects budgets declared by a bundle instead of the profile", () => {
    const fixture = makeRichPass();
    try {
      const measurementPath = join(fixture.bundle, "evidence/resource-measurement.json");
      const measurement = JSON.parse(readFileSync(measurementPath, "utf8"));
      measurement.budgets.max_process_count = 999;
      writeFileSync(measurementPath, JSON.stringify(measurement));
      refreshEvidenceHash(fixture, "resource-measurement.json");
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.resource_measurement = measurement;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/budgets are not bound/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("does not treat a Tauri rendering digest as a UI build digest", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/tauri-ui.json");
      const tauri = JSON.parse(readFileSync(path, "utf8"));
      const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
      tauri.ui_build_sha256 = inventory.ui_build_sha256;
      writeFileSync(path, JSON.stringify(tauri));
      refreshEvidenceHash(fixture, "tauri-ui.json");
       expect(() => validateSelected(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("accepts equal status snapshot digests from two honest surfaces", () => {
    const fixture = makeRichPass();
    try {
      const browser = JSON.parse(readFileSync(join(fixture.bundle, "evidence/public-browser.json"), "utf8"));
      const tauriPath = join(fixture.bundle, "evidence/tauri-ui.json");
      const tauri = JSON.parse(readFileSync(tauriPath, "utf8"));
      tauri.tauri_status_snapshot_digest = browser.browser_status_snapshot_digest;
      writeFileSync(tauriPath, JSON.stringify(tauri));
      refreshEvidenceHash(fixture, "tauri-ui.json");
      const ownerPath = join(fixture.bundle, "evidence/owner-snapshots.json");
      const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
      owner.tauri.digest = owner.browser.digest;
      writeFileSync(ownerPath, JSON.stringify(owner));
      refreshEvidenceHash(fixture, "owner-snapshots.json");
       expect(() => validateSelected(fixture)).not.toThrow();
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it.each(["app_bytes", "dmg_bytes", "tauri_executable_bytes", "daemon_sidecar_bytes", "shared_ui_bytes"])("rejects a release size over the %s ceiling", (key) => {
    const fixture = makeBlocked();
    try {
      const path = join(fixture.bundle, "artifact_inventory.json");
       const inventory = JSON.parse(readFileSync(path, "utf8"));
       inventory.sizes[key] = profile.budgets[key] + 1;
       inventory.artifact_set_sha256 = inventoryDigest(inventory);
       writeFileSync(path, JSON.stringify(inventory));
       const manifestPath = join(fixture.bundle, "manifest.json");
       const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
       manifest.artifact_set_sha256 = inventory.artifact_set_sha256;
       writeFileSync(manifestPath, JSON.stringify(manifest));
       writeArtifacts(fixture);
       const selectedBundle = join(fixture.docs, "C0", inventory.artifact_set_sha256);
       renameSync(fixture.bundle, selectedBundle);
       fixture.bundle = selectedBundle;
        expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--artifact-set", inventory.artifact_set_sha256, "--artifact-root", fixture.temp], { cwd: root, stdio: "pipe" })).toThrow(/release artifact size exceeds resource profile ceiling|inventory artifact sizes do not match artifact files/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects an unsupported transcript schema under bundle root selection", () => {
    const fixture = makeRichPass();
    try {
      const transcriptPath = join(fixture.bundle, "evidence/public-transcript.json");
      writeFileSync(transcriptPath, JSON.stringify({ schema: "C0PublicTranscriptV99", all_paths_redacted: true, events: [] }));
      refreshEvidenceHash(fixture, "public-transcript.json");
       expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--bundle-root", fixture.bundle], { cwd: root, stdio: "pipe" })).toThrow(/transcript\.schema observed=C0PublicTranscriptV99/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("reports an unselected V2 bundle as structural", () => {
    const fixture = makePassShape();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.schema = "LiveProofV2";
      delete manifest.security_negative.never_issued_capability;
      delete manifest.artifact_sizes.npm_bytes;
      for (const sample of [...manifest.resource_measurement.before, ...manifest.resource_measurement.after]) delete sample.executable_sha256;
      for (const delta of manifest.resource_measurement.per_pid_deltas) { delete delta.executable_sha256_before; delete delta.executable_sha256_after; }
      delete manifest.resource_measurement.network.observations;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const result = spawnSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs], { cwd: root, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("structural=1 fail=0");
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects zero exact host identity digests", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/tauri-ui.json");
      const tauri = JSON.parse(readFileSync(path, "utf8"));
      tauri.exact_sidecar_sha256 = "0".repeat(64);
      writeFileSync(path, JSON.stringify(tauri));
      refreshEvidenceHash(fixture, "tauri-ui.json");
      expect(() => validateSelected(fixture)).toThrow(new RegExp(`tauri\\.exact_sidecar_sha256 observed=${"0".repeat(64)} expected=${sha("sidecar")}`));
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("reports both UI digest bindings when both are wrong", () => {
    const fixture = makeRichPass();
    try {
      const wrong = "f".repeat(64);
      const tauriPath = join(fixture.bundle, "evidence/tauri-ui.json");
      const tauri = JSON.parse(readFileSync(tauriPath, "utf8"));
      tauri.exact_ui_build_sha256 = wrong;
      writeFileSync(tauriPath, JSON.stringify(tauri));
      refreshEvidenceHash(fixture, "tauri-ui.json");
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.host_adapters.tauri.ui_build_sha256 = wrong;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      let error: unknown;
      try { validateSelected(fixture); } catch (caught) { error = caught; }
      expect(error).toBeDefined();
      expect(String(error)).toContain(`tauri.exact_ui_build_sha256 observed=${wrong} expected=${sha("ui")}`);
      expect(String(error)).toContain(`manifest.host_adapters.tauri.ui_build_sha256 observed=${wrong} expected=${sha("ui")}`);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("reports a missing browser status snapshot without a type error", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/public-browser.json");
      const browser = JSON.parse(readFileSync(path, "utf8"));
      delete browser.browser_status_snapshot;
      writeFileSync(path, JSON.stringify(browser));
      refreshEvidenceHash(fixture, "public-browser.json");
       expect(() => validateSelected(fixture)).toThrow(/initial cross-host agreement|browser\.browser_status_snapshot observed=<missing> expected=object/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("reports a missing owner recovery snapshot without a type error", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/owner-snapshots.json");
      const owner = JSON.parse(readFileSync(path, "utf8"));
      delete owner.recovery;
      writeFileSync(path, JSON.stringify(owner));
      refreshEvidenceHash(fixture, "owner-snapshots.json");
       expect(() => validateSelected(fixture)).toThrow(/owner\.recovery observed=<missing> expected=object/);
     } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
   });
  it("reports a null owner recovery snapshot without claiming presence", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/owner-snapshots.json");
      const owner = JSON.parse(readFileSync(path, "utf8"));
      owner.recovery = null;
      writeFileSync(path, JSON.stringify(owner));
      refreshEvidenceHash(fixture, "owner-snapshots.json");
      expect(() => validateSelected(fixture)).toThrow(/owner\.recovery observed=null expected=object/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("reports the exact release UI digest binding", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/release.json");
      const release = JSON.parse(readFileSync(path, "utf8"));
      release.ui_build_sha256 = "e".repeat(64);
      writeFileSync(path, JSON.stringify(release));
      refreshEvidenceHash(fixture, "release.json");
      expect(() => validateSelected(fixture)).toThrow(/release\.ui_build_sha256 observed=e{64}/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("reports the exact cleanup fact group", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/cleanup.json");
      const cleanup = JSON.parse(readFileSync(path, "utf8"));
      cleanup.terminal_facts.data_directory_exists = true;
      writeFileSync(path, JSON.stringify(cleanup));
      refreshEvidenceHash(fixture, "cleanup.json");
      expect(() => validateSelected(fixture)).toThrow(/cleanup\.terminal_facts observed=false expected=true/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it.each(["corrupt", "truncated"])("rejects a %s PNG", (kind) => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/tauri.png");
      writeFileSync(path, kind === "corrupt" ? Buffer.from("not png") : png(200, 100).subarray(0, 20));
      refreshEvidenceHash(fixture, "tauri.png");
      expect(() => validateSelected(fixture)).toThrow(/PNG/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects a pixel-uniform coloured PNG", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/tauri.png");
      writeFileSync(path, png(200, 100, true));
      refreshEvidenceHash(fixture, "tauri.png");
      expect(() => validateSelected(fixture)).toThrow(/pixels are uniform/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects a screenshot without a sibling projection", () => {
    const fixture = makeRichPass();
    try {
      rmSync(join(fixture.bundle, "evidence/tauri.json"));
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.evidence_files = manifest.evidence_files.filter((entry: { path: string }) => entry.path !== "evidence/tauri.json");
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/projection/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects a private path in a screenshot projection", () => {
    const fixture = makeRichPass();
    try {
      const path = join(fixture.bundle, "evidence/tauri.json");
      writeFileSync(path, JSON.stringify({ rendered_text: `${process.env.HOME}/private`, indicator_color: "red" }));
      refreshEvidenceHash(fixture, "tauri.json");
      expect(() => validateSelected(fixture)).toThrow(/private account/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  const mutateEvidence = (fixture: { bundle: string }, name: string, mutate: (value: any) => void) => {
    const path = join(fixture.bundle, `evidence/${name}`);
    const value = JSON.parse(readFileSync(path, "utf8"));
    mutate(value);
    writeFileSync(path, `${JSON.stringify(value)}\n`);
    refreshEvidenceHash(fixture, name);
    return value;
  };
  const mutateManifest = (fixture: { bundle: string }, mutate: (manifest: any) => void) => {
    const path = join(fixture.bundle, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    mutate(manifest);
    writeFileSync(path, JSON.stringify(manifest));
  };
  it.each([
    {
      name: "clean-state preflight",
      mutate: (fixture: { bundle: string }) => {
        const preflight = mutateEvidence(fixture, "preflight.json", (value) => { value.production_plist_exists = true; });
        mutateEvidence(fixture, "acceptance-observations.json", (value) => { value.preflight = preflight; });
        mutateManifest(fixture, (manifest) => { manifest.acceptance_observations.preflight = preflight; });
      },
      expected: /clean-state preflight: preflight\.production_plist_exists/,
    },
    {
      name: "lock outcome",
      mutate: (fixture: { bundle: string }) => {
        mutateEvidence(fixture, "acceptance-observations.json", (value) => { value.lock_probes.initial = "acquired"; });
        mutateManifest(fixture, (manifest) => { manifest.acceptance_observations.lock_probes.initial = "acquired"; });
      },
      expected: /acceptance observations: lock\.initial/,
    },
    {
      name: "exact listener count",
      mutate: (fixture: { bundle: string }) => {
        mutateEvidence(fixture, "acceptance-observations.json", (value) => { value.listener_observations.initial.observed_count = 2; });
        mutateManifest(fixture, (manifest) => { manifest.acceptance_observations.listener_observations.initial.observed_count = 2; });
      },
      expected: /initial listener observations: initial\.observed_count/,
    },
    {
      name: "PID executable identity",
      mutate: (fixture: { bundle: string }) => {
        mutateEvidence(fixture, "acceptance-observations.json", (value) => { value.process_executable_hashes.initial.tauri.sha256 = "0".repeat(64); });
        mutateManifest(fixture, (manifest) => { manifest.acceptance_observations.process_executable_hashes.initial.tauri.sha256 = "0".repeat(64); });
      },
      expected: /initial executable identities: initial\.tauri_sha256/,
    },
    {
      name: "never-issued capability",
      mutate: (fixture: { bundle: string }) => mutateEvidence(fixture, "browser-security.json", (value) => { value.never_issued_capability = 200; }),
      expected: /security-negative evidence is incomplete/,
    },
    {
      name: "initial cross-host snapshot agreement",
      mutate: (fixture: { bundle: string }) => mutateEvidence(fixture, "tauri-ui.json", (value) => { value.status_snapshot.product.daemon.status = "degraded"; }),
      expected: /initial cross-host agreement: initial\.product_snapshot/,
    },
    {
      name: "recovery cross-host snapshot agreement",
      mutate: (fixture: { bundle: string }) => mutateEvidence(fixture, "lifecycle.json", (value) => { value.recovery.tauri_status_snapshot.product.daemon.status = "degraded"; }),
      expected: /recovery cross-host agreement: recovery\.product_snapshot/,
    },
    {
      name: "process continuity",
      mutate: (fixture: { bundle: string }) => {
        const measurement = mutateEvidence(fixture, "resource-measurement.json", (value) => { value.after[0].process_start_identity = "reused"; });
        mutateManifest(fixture, (manifest) => { manifest.resource_measurement = measurement; });
      },
      expected: /idle resource process identity changed for pid 10/,
    },
    {
      name: "screenshot generation",
      mutate: (fixture: { bundle: string }) => mutateEvidence(fixture, "tauri-ui.json", (value) => { value.screenshot_captured_at_refresh_count = 999; }),
      expected: /host observations: tauri\.screenshot_generation/,
    },
    {
      name: "foreground indicator",
      mutate: (fixture: { bundle: string }) => mutateEvidence(fixture, "tauri-ui.json", (value) => { value.foreground_indicator_state = "unavailable"; }),
      expected: /Tauri foreground health: tauri\.foreground_indicator_state/,
    },
    {
      name: "foreground snapshot semantics",
      mutate: (fixture: { bundle: string }) => mutateEvidence(fixture, "tauri-ui.json", (value) => {
        value.foreground_status_snapshot.product.daemon.status = "unavailable";
        value.foreground_status_snapshot_digest = sha(JSON.stringify(value.foreground_status_snapshot));
      }),
      expected: /Tauri foreground health: tauri\.foreground_status_snapshot\.product\.daemon\.status/,
    },
    {
      name: "snapshot digest reconciliation",
      mutate: (fixture: { bundle: string }) => mutateEvidence(fixture, "owner-snapshots.json", (value) => { value.browser.digest = "f".repeat(64); }),
      expected: /owner snapshots: owner\.browser\.digest/,
    },
  ])("fails closed for a forged $name invariant", ({ mutate, expected }) => {
    const fixture = makeRichPass();
    try {
      mutate(fixture);
      expect(() => validateSelected(fixture)).toThrow(expected);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
});
export { makeCurrentRichPass, makeCurrentV10RichPass, makeRichPass, readEvidence, resealEvidence, validateSelected, writeEvidenceJson };
