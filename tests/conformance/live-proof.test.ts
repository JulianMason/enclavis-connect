import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import { command, fileActivity, IdleResourceBudgetError, IdleResourceQuiescenceError, measureIdleResources, nonGrowingQuiescenceSnapshot, resourceDeltas, rusageSnapshot, validateMeasurementWindow, validateRequiredCoverage, validateRusageSamples } from "../../scripts/idle-resource-measure.mjs";
import { containsHostPath } from "../../scripts/host-path.mjs";
import { parseJsonWithoutDuplicateKeys } from "../../scripts/strict-json.mjs";
import { passMeasurementV9 } from "./live-proof-v9-fixture";
import { blockedLiveError, failedLiveError, finalizeBlockedProof } from "../../scripts/c0-live-blocked.mjs"; import { tauriLaunchArguments } from "../../scripts/c0-live.mjs";
const root = new URL("../..", import.meta.url).pathname;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const png = (width: number, height: number, uniform = false, indicatorColour: readonly [number, number, number] = [255, 96, 64]) => { const crc = (value: Buffer) => { let result = 0xffffffff; for (const byte of value) { result ^= byte; for (let bit = 0; bit < 8; bit++) result = (result >>> 1) ^ (result & 1 ? 0xedb88320 : 0); } return (result ^ 0xffffffff) >>> 0; }; const chunk = (type: string, data: Buffer) => { const header = Buffer.alloc(8); header.writeUInt32BE(data.length, 0); Buffer.from(type).copy(header, 4); const checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc(Buffer.concat([Buffer.from(type), data])), 0); return Buffer.concat([header, data, checksum]); }; const rows = Buffer.alloc(height * (width * 4 + 1)); for (let row = 0; row < height; row++) { rows[row * (width * 4 + 1)] = 0; for (let column = 0; column < width; column++) { const offset = row * (width * 4 + 1) + 1 + column * 4; const isIndicatorPixel = row === column % height; rows[offset] = uniform ? 255 : isIndicatorPixel ? indicatorColour[0] : 32; rows[offset + 1] = uniform ? 96 : isIndicatorPixel ? indicatorColour[1] : 96; rows[offset + 2] = uniform ? 64 : isIndicatorPixel ? indicatorColour[2] : 64; rows[offset + 3] = 255; } } const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6; return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]); };
const inventoryDigest = (inventory: Record<string, unknown>) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const resourceProfile = JSON.parse(readFileSync(join(root, "docs/live-proof/resource-profile-v2.json"), "utf8"));
const passMeasurement = () => ({ schema: "C0IdleResourceMeasurementV1", window_ms: 5000, actual_window_ms: 5000, app_pid: 10, daemon_pid: 11, pids: [10, 11, 12], webkit_child_pids: [12], roles: { "10": "tauri", "11": "connectd", "12": "webkit" }, settling: { timeout_ms: 30000, poll_ms: 100, quiescence_ms: 5000, snapshots: [], outcome: "quiescent" }, quiescence: { baseline_processes: [], baseline_rusage: {}, streak_ms: 5000, outcome: "accepted" }, process_count: 3, before: [10, 11, 12].map((pid) => ({ pid, ppid: 1, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit") })), after: [10, 11, 12].map((pid) => ({ pid, ppid: 1, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit") })), per_pid_deltas: [10, 11, 12].map((pid) => ({ pid, process_start_identity_before: "start", process_start_identity_after: "start", executable_sha256_before: pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit"), executable_sha256_after: pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit"), disk_read_bytes_before: 0, disk_read_bytes_after: 0, disk_read_bytes_delta: 0, disk_write_bytes_before: 0, disk_write_bytes_after: 0, disk_write_bytes_delta: 0 })), total_rss_bytes: 3, cpu_percent_sum_sample: 0, cpu_samples: [10, 11, 12].map((pid) => ({ pid, cpu_percent: 0 })), footprint: { available: true, samples: [10, 11, 12].map((pid) => ({ pid, phys_footprint_bytes: 1 })), total_phys_footprint_bytes: 3 }, network: { available: true, count: 0, observed_count: 1, allowed_loopback_count: 1, connections: ["connectd 11 user 9u IPv4 0 0 TCP 127.0.0.1:12345 (LISTEN)"], observations: [{ pid: 11, loopback: true, listening: true }] }, file_activity: { available: true, count: 0 }, budgets: resourceProfile.budgets, budget_pass: true, wakeups: {} });
const passMeasurementV8 = () => { const measurement = passMeasurement() as Record<string, any>; const endpoint = () => ({ global_before: [12, 90], global_after: [12, 90], owned_webkit_services: [{ pid: 12, role: "WebContent" }], tauri_descendant_pids: [], foreign_webkit_pids: [90], capture_comparison: { stable: true, violations: [] } }); const comparison = { stable: true, violations: [] }; delete measurement.webkit_child_pids; return { ...measurement, schema: "C0IdleResourceMeasurementV2", owned_webkit_pids: [12], tauri_descendant_pids: [], roles: { "10": "tauri", "11": "connectd", "12": "webkit-webcontent" }, process_attribution: { method: "launchd_pid_domain", status: "attributed", before: endpoint(), after: endpoint(), owned_comparison: comparison, foreign_comparison: comparison, outcome: "accepted" }, window_comparison: comparison }; };
const makeBlocked = () => {
  const temp = mkdtempSync(join(tmpdir(), "enclavis-live-proof-test-"));
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
   const inventory = { schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: sourceCommit, release_status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", resource_profile_sha256: sha(readFileSync(join(root, "docs/live-proof/resource-profile-v2.json"))), artifacts: [{ name: "DMG", relative_path: "artifacts/preview.dmg", sha256: sha("dmg") }, { name: "npm", relative_path: "artifacts/preview.tgz", sha256: sha("npm") }], app_executable_sha256: sha("app"), daemon_sidecar_sha256: sha("sidecar"), ui_build_sha256: sha("ui"), sizes: { app_bytes: 1, dmg_bytes: 1, npm_bytes: 1, tauri_executable_bytes: 1, daemon_sidecar_bytes: 1, shared_ui_bytes: 1, ui_file_bytes: { "index.html": 1, "app.js": 0, "preset-directory.js": 0, "render.js": 0, "styles.css": 0, "refresh-controller.js": 0 } } };
  inventory.artifact_set_sha256 = inventoryDigest(inventory);
  const bundle = join(temp, "docs/live-proof/C0", inventory.artifact_set_sha256);
  mkdirSync(join(bundle, "evidence"), { recursive: true });
  const evidence = JSON.stringify({ detail: "Observed blocked execution boundary." }) + "\n";
  const preflight = JSON.stringify({ production_label_loaded: false, production_plist_exists: false, configured_socket_exists: false, configured_data_location_exists: false }) + "\n";
  writeFileSync(join(bundle, "evidence/failure.json"), evidence);
  writeFileSync(join(bundle, "evidence/preflight.json"), preflight);
  writeFileSync(join(bundle, "artifact_inventory.json"), `${JSON.stringify(inventory)}\n`);
    writeFileSync(join(bundle, "manifest.json"), `${JSON.stringify({ schema: "LiveProofV3", milestone: "C0-LIVE", commit_sha: sourceCommit, plan_sha256: sha(readFileSync(join(root, "docs/PLAN.md"))), artifact_set_sha256: inventory.artifact_set_sha256, expires_at: "2099-01-01T00:00:00.000Z", operator: "test", started_at: "2026-01-01T00:00:00.000Z", finished_at: "2026-01-01T00:00:01.000Z", verdict: "blocked", blockers: [{ code: "TEST", detail: "not a pass", observedAt: "2026-01-01T00:00:00.000Z", executed: true }], executed_attempts: ["validator test"], unexecuted_requirements: ["live journey"], evidence_files: [{ path: "evidence/preflight.json", sha256: sha(preflight) }, { path: "evidence/failure.json", sha256: sha(evidence) }] }, null, 2)}\n`);
  return { temp, docs: join(temp, "docs/live-proof"), bundle };
};
const makePassShape = () => {
  const fixture = makeBlocked();
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
  rmSync(join(fixture.bundle, "evidence/failure.json"));
  const names = ["public-browser.json", "browser-security.json", "tauri-ui.json", "owner-snapshots.json", "public-transcript.json", "npx-real-browser-open.json", "resource-measurement.json", "lifecycle.json", "cleanup.json", "release.json", "preflight.json", "acceptance-observations.json"];
  const evidenceFiles = names.map((name) => {
    const evidence = "{}\n";
    writeFileSync(join(fixture.bundle, `evidence/${name}`), evidence);
    return { path: `evidence/${name}`, sha256: sha(evidence) };
  });
  manifest.schema = "LiveProofV4";
  manifest.verdict = "pass";
  delete manifest.blockers;
  delete manifest.executed_attempts;
  delete manifest.unexecuted_requirements;
  manifest.evidence_files = evidenceFiles;
  manifest.artifacts = { dmg_sha256: inventory.artifacts[0].sha256, npm_sha256: inventory.artifacts[1].sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 };
  manifest.release = { status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, c5_claim_eligible: false };
  manifest.artifact_sizes = inventory.sizes;
  manifest.resource_measurement = passMeasurement();
  manifest.idle_behavior = { schema: "C0IdleRefreshBehaviorV1", status: "pass", hidden_periodic_calls: 0, overlap_calls: 1 };
  manifest.security_negative = { missing_capability: "rejected", wrong_host: "rejected", wrong_origin: "rejected", expired_ticket: "rejected", replayed_ticket: "rejected", get_status: "rejected", never_issued_capability: "rejected" };
  manifest.lifecycle = Object.fromEntries(["single_owner", "recovery", "reload_preserves_state", "state_preserved", "cleanup_preserve", "cleanup_remove", "command_exit_no_second_owner", "daemon_survived_browser_quit", "daemon_survived_tauri_quit", "browser_hidden_no_periodic", "tauri_background_no_periodic"].map((key) => [key, true]));
   manifest.host_adapters = { browser: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: true }, tauri: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: true } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return fixture;
};
const validateSelected = (fixture: { docs: string; bundle: string }) => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--artifact-set", JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8")).artifact_set_sha256], { cwd: root, stdio: "pipe" });
const validateBare = (fixture: { docs: string }) => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs], { cwd: root, stdio: "pipe" });
const writeEvidence = (fixture: { bundle: string }, values: Record<string, unknown>) => {
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
  const measurement = values["resource-measurement.json"];
  const browserValue = values["public-browser.json"] as Record<string, any>; if (browserValue) Object.assign(browserValue, { initial_status_requests: 1, visible_cadence_baseline_status_requests: 1, before_hidden_status_requests: 2, hidden_status_requests: 2, after_foreground_status_requests: 3 });
  const transcriptValue = values["public-transcript.json"] as Record<string, any>; const cadenceValue = transcriptValue?.events?.find((entry: any) => entry.action === "hidden for one bounded cadence then foregrounded")?.outcome; if (cadenceValue) Object.assign(cadenceValue, { before: { status_requests: 2 }, during: { status_requests: 2 }, after: { status_requests: 3 } });
  if (measurement && typeof measurement === "object") {
    const value = measurement as Record<string, any>;
    const pids = [10, 11, 12];
    Object.assign(value, { ...passMeasurement(), ...value });
    value.window_ms = 5000;
    value.actual_window_ms = Math.max(5000, value.actual_window_ms ?? 0);
    value.settling = { ...passMeasurement().settling, ...value.settling };
    value.quiescence = { ...passMeasurement().quiescence, ...value.quiescence };
    value.budgets = resourceProfile.budgets;
    value.schema ??= "C0IdleResourceMeasurementV1";
    value.roles ??= {};
    value.cpu_samples ??= {};
    value.wakeups ??= {};
      const executableHash = (pid: number) => pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit");
      const strictMeasurement = manifest.schema === "LiveProofV4" || manifest.schema === "LiveProofV8";
      value.before = (value.before?.length ? value.before : pids.map((pid) => ({ pid, process_start_identity: "start", rss_bytes: 1, cpu_percent: 0 }))).map((sample: any) => ({ pid: sample.pid, ppid: sample.ppid ?? 1, rss_bytes: sample.rss_bytes ?? 1, cpu_percent: sample.cpu_percent ?? 0, process_start_identity: sample.process_start_identity ?? "start", ...(strictMeasurement ? { executable_sha256: sample.executable_sha256 ?? executableHash(sample.pid) } : {}) }));
      value.after = (value.after?.length ? value.after : pids.map((pid) => ({ pid, process_start_identity: "start", rss_bytes: 1, cpu_percent: 0 }))).map((sample: any) => ({ pid: sample.pid, ppid: sample.ppid ?? 1, rss_bytes: sample.rss_bytes ?? 1, cpu_percent: sample.cpu_percent ?? 0, process_start_identity: sample.process_start_identity ?? "start", ...(strictMeasurement ? { executable_sha256: sample.executable_sha256 ?? executableHash(sample.pid) } : {}) }));
      if (!value.per_pid_deltas?.length) value.per_pid_deltas = pids.map((pid) => ({ pid, process_start_identity_before: "start", process_start_identity_after: "start", ...(strictMeasurement ? { executable_sha256_before: executableHash(pid), executable_sha256_after: executableHash(pid) } : {}), disk_read_bytes_before: 0, disk_read_bytes_after: 0, disk_read_bytes_delta: 0, disk_write_bytes_before: 0, disk_write_bytes_after: 0, disk_write_bytes_delta: 0 }));
      if (strictMeasurement) for (const delta of value.per_pid_deltas) { delta.executable_sha256_before ??= executableHash(delta.pid); delta.executable_sha256_after ??= executableHash(delta.pid); }
      if (!value.footprint?.samples?.length) value.footprint = { available: true, samples: pids.map((pid) => ({ pid, phys_footprint_bytes: 1 })), total_phys_footprint_bytes: 3 };
      if (value.process_count === undefined || value.process_count < 1) value.process_count = 3;
      if (value.total_rss_bytes === undefined || value.total_rss_bytes < 1) value.total_rss_bytes = 3;
      if (value.cpu_percent_sum_sample === undefined) value.cpu_percent_sum_sample = 0;
      if (!value.cpu_samples?.length) value.cpu_samples = [{ pid: 10, cpu_percent: 0 }];
       value.network = { available: true, count: 0, observed_count: 1, allowed_loopback_count: 1, connections: ["connectd 11 user 9u IPv4 0 0 TCP 127.0.0.1:12345 (LISTEN)"], observations: [{ pid: 11, loopback: true, listening: true }], ...value.network };
       if (!value.network.observations?.length) { value.network.observed_count = 1; value.network.allowed_loopback_count = 1; value.network.connections = ["connectd 11 user 9u IPv4 0 0 TCP 127.0.0.1:12345 (LISTEN)"]; value.network.observations = [{ pid: 11, loopback: true, listening: true }]; }
      if (!value.file_activity) value.file_activity = { available: true, count: 0 };
     value.budgets ??= resourceProfile.budgets;
    value.budget_pass = true;
  }
   const isV4 = manifest.schema === "LiveProofV4" || manifest.schema === "LiveProofV8";
   if (!isV4) {
     delete manifest.acceptance_observations;
     if (manifest.security_negative) delete manifest.security_negative.never_issued_capability;
     for (const sample of [...(manifest.resource_measurement?.before ?? []), ...(manifest.resource_measurement?.after ?? [])]) delete sample.executable_sha256;
     for (const delta of manifest.resource_measurement?.per_pid_deltas ?? []) { delete delta.executable_sha256_before; delete delta.executable_sha256_after; }
     delete manifest.resource_measurement?.network?.observations;
     if (measurement && typeof measurement === "object") {
       for (const sample of [...(measurement as any).before ?? [], ...(measurement as any).after ?? []]) delete sample.executable_sha256;
       for (const delta of (measurement as any).per_pid_deltas ?? []) { delete delta.executable_sha256_before; delete delta.executable_sha256_after; }
       delete (measurement as any).network?.observations;
     }
   }
   const measurementValue = measurement && typeof measurement === "object" ? measurement : manifest.resource_measurement;
   const preflightValue = values["preflight.json"] ?? { production_label_loaded: false, production_plist_exists: false, configured_socket_exists: false, configured_data_location_exists: false };
   const acceptanceValue = { preflight: preflightValue, lock_probes: { initial: "contended", recovery: "contended", terminal: "acquired" }, listener_observations: { initial: { daemon_pid: measurementValue.daemon_pid, available: true, count: measurementValue.network.count, observed_count: measurementValue.network.observed_count, allowed_loopback_count: measurementValue.network.allowed_loopback_count, connections: measurementValue.network.connections, observations: measurementValue.network.observations }, recovery: { daemon_pid: 11, available: true, count: 0, observed_count: 1, allowed_loopback_count: 1, connections: ["connectd 11 user 9u IPv4 0 0 TCP 127.0.0.1:12345 (LISTEN)"], observations: [{ pid: 11, loopback: true, listening: true }] } }, process_executable_hashes: { initial: { tauri: { pid: 10, sha256: inventory.app_executable_sha256 }, daemon: { pid: 11, sha256: inventory.daemon_sidecar_sha256 } }, recovery: { tauri: { pid: 10, sha256: inventory.app_executable_sha256 }, daemon: { pid: 11, sha256: inventory.daemon_sidecar_sha256 } } } };
   if (isV4) {
     values["preflight.json"] = preflightValue;
     values["acceptance-observations.json"] = acceptanceValue;
     manifest.acceptance_observations = acceptanceValue;
   }
   for (const [name, value] of Object.entries(values)) writeFileSync(join(fixture.bundle, `evidence/${name}`), `${JSON.stringify(value)}\n`);
   if (!measurement) writeFileSync(join(fixture.bundle, "evidence/resource-measurement.json"), `${JSON.stringify(manifest.resource_measurement)}\n`);
   const screenshot = "evidence/tauri.png";
   const screenshotBytes = png(200, 100);
   writeFileSync(join(fixture.bundle, screenshot), screenshotBytes);
   const projectionPath = "evidence/tauri.json";
   writeFileSync(join(fixture.bundle, projectionPath), JSON.stringify({ rendered_text: "Enclavis Connect connectd is healthy 0 attached agents", indicator_state: "healthy", indicator_color: "rgb(136, 213, 167)" }));
  const browser = JSON.parse(readFileSync(join(fixture.bundle, "evidence/public-browser.json"), "utf8"));
  const tauri = JSON.parse(readFileSync(join(fixture.bundle, "evidence/tauri-ui.json"), "utf8"));
  const owner = JSON.parse(readFileSync(join(fixture.bundle, "evidence/owner-snapshots.json"), "utf8"));
    Object.assign(tauri, { exact_app_executable_sha256: inventory.app_executable_sha256, exact_sidecar_sha256: inventory.daemon_sidecar_sha256, exact_ui_build_sha256: inventory.ui_build_sha256, unavailable_rendered_projection: { text: "Unavailable while connectd is stopped", indicator: "unavailable", indicator_color: "rgb(224, 122, 122)" } }); browser.exact_ui_build_sha256 = inventory.ui_build_sha256;
  if (browser.unavailable_rendered_projection) Object.assign(browser.unavailable_rendered_projection, { connections: "Unavailable while connectd is stopped", catalogue: "Unavailable while connectd is stopped", agents: "Unavailable while connectd is stopped" });
   browser.browser_status_snapshot = { product: { daemon: { status: "healthy" }, connections: { models: [], toolSources: [] }, catalogue: { models: [], tools: [] }, agentAccess: { agents: [] } }, database: { owner: "connectd" } };
   tauri.status_snapshot = JSON.parse(JSON.stringify(browser.browser_status_snapshot));
   const healthyProjection = { daemon: "connectd is healthy", connections: "0 models · 0 tool sources", catalogue: "0 models · 0 tools", agents: "0 attached agents", indicator: "healthy", indicator_color: "rgb(136, 213, 167)" };
   browser.rendered_projection = { ...healthyProjection, ...(browser.rendered_projection ?? {}) };
   tauri.rendered_projection = { text: "Enclavis Connect connectd is healthy 0 models · 0 tool sources 0 models · 0 tools 0 attached agents", ...healthyProjection, ...(tauri.rendered_projection ?? {}) };
   tauri.refresh_process_id_after_hidden = tauri.refresh_process_id; tauri.refresh_process_id_after_foreground = tauri.refresh_process_id; tauri.screenshot_refresh_count = tauri.refresh_count_before_background;
   tauri.screenshot_captured_at_refresh_count = tauri.screenshot_refresh_count; tauri.foreground_screenshot_captured_at_refresh_count = tauri.refresh_count_after_foreground; tauri.foreground_indicator_state = tauri.indicator_state ?? "healthy";
   tauri.foreground_status_snapshot_present = true; tauri.foreground_status_snapshot = tauri.status_snapshot; tauri.foreground_status_snapshot_digest = sha(JSON.stringify(tauri.foreground_status_snapshot));
   tauri.screenshot_evidence = screenshot;
  tauri.screenshot_sha256 = sha(readFileSync(join(fixture.bundle, screenshot)));
   tauri.tauri_status_snapshot_digest = sha(JSON.stringify(tauri.status_snapshot));
   browser.browser_status_snapshot_digest = sha(JSON.stringify(browser.browser_status_snapshot));
   owner.browser.digest = browser.browser_status_snapshot_digest;
   owner.tauri.digest = tauri.tauri_status_snapshot_digest;
    const lifecycle = values["lifecycle.json"] as Record<string, any>; if (lifecycle) { Object.assign(lifecycle, { owner_before_pid: 10, owner_after_browser_quit_pid: 10, recovered_pid: 11, owner_after_tauri_quit_pid: 11, recovery: { browser_status_snapshot: browser.browser_status_snapshot, browser_rendered_projection: browser.rendered_projection, tauri_status_snapshot: tauri.status_snapshot, tauri_rendered_projection: tauri.rendered_projection } }); owner.recovery.digest = sha(JSON.stringify(lifecycle.recovery)); }
    const cleanup = values["cleanup.json"] as Record<string, any>; if (cleanup) { const preserved = { launch_agent_loaded: false, launch_agent_plist_exists: false, configured_socket_exists: false, data_directory_exists: true, connect_database_exists: true, connect_database_valid: true }; const removed = { launch_agent_loaded: false, launch_agent_plist_exists: false, configured_socket_exists: false, data_directory_exists: false, connect_database_exists: false, connect_database_valid: false }; Object.assign(cleanup, { browser_preserve_facts: preserved, browser_remove_facts: removed, tauri_preserve_facts: preserved, tauri_remove_facts: removed, terminal_facts: removed }); }
   const release = values["release.json"] as Record<string, any>;
   if (release) Object.assign(release, { release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, c5_claim_eligible: false, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256, artifact_sizes: inventory.sizes, dmg_sha256: inventory.artifacts[0].sha256, npm_sha256: inventory.artifacts[1].sha256 });
  writeFileSync(join(fixture.bundle, "evidence/public-browser.json"), `${JSON.stringify(browser)}\n`);
  writeFileSync(join(fixture.bundle, "evidence/tauri-ui.json"), `${JSON.stringify(tauri)}\n`);
   writeFileSync(join(fixture.bundle, "evidence/owner-snapshots.json"), `${JSON.stringify(owner)}\n`);
   if (lifecycle) writeFileSync(join(fixture.bundle, "evidence/lifecycle.json"), `${JSON.stringify(lifecycle)}\n`);
   if (cleanup) writeFileSync(join(fixture.bundle, "evidence/cleanup.json"), `${JSON.stringify(cleanup)}\n`);
   if (release) writeFileSync(join(fixture.bundle, "evidence/release.json"), `${JSON.stringify(release)}\n`);
   manifest.evidence_files = manifest.evidence_files.map((entry: { path: string }) => ({ ...entry, sha256: sha(readFileSync(join(fixture.bundle, entry.path))) }));
  manifest.evidence_files = manifest.evidence_files.filter((entry: { path: string }) => entry.path !== screenshot && entry.path !== projectionPath).map((entry: { path: string }) => ({ ...entry, sha256: sha(readFileSync(join(fixture.bundle, entry.path))) }));
   manifest.evidence_files.push({ path: screenshot, sha256: sha(readFileSync(join(fixture.bundle, screenshot))) });
   manifest.evidence_files.push({ path: projectionPath, sha256: sha(readFileSync(join(fixture.bundle, projectionPath))) });
   manifest.resource_measurement = values["resource-measurement.json"] ?? measurement ?? manifest.resource_measurement;
    manifest.host_adapters = { browser: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: true }, tauri: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: true } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
};
const refreshEvidenceHash = (fixture: { bundle: string }, name: string) => {
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const path = join(fixture.bundle, `evidence/${name}`);
  manifest.evidence_files = manifest.evidence_files.map((entry: { path: string; sha256: string }) => entry.path === `evidence/${name}` ? { ...entry, sha256: sha(readFileSync(path)) } : entry);
  writeFileSync(manifestPath, JSON.stringify(manifest));
}; const syntheticSample = (footprint: number, diskRead = 0) => ({ processes: [10, 11, 12].map((pid) => ({ pid, ppid: 1, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit") })), rusage: { available: true, samples: [10, 11, 12].map((pid) => ({ pid, process_start_identity: "start", executable_sha256: pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit"), phys_footprint_bytes: pid === 12 ? footprint : 1, disk_read_bytes: pid === 10 ? diskRead : 0, disk_write_bytes: 0 })), by_pid: Object.fromEntries([10, 11, 12].map((pid) => [pid, { pid, process_start_identity: "start", executable_sha256: pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit"), disk_read_bytes: pid === 10 ? diskRead : 0, disk_write_bytes: 0 }])) } });
const syntheticAdapters = (sample: (phase: "settling" | "window") => unknown, options: { tickMs?: number } = {}) => {
  let clock = 0; let phase: "settling" | "window" = "settling";
  const tickMs = options.tickMs ?? 100; return { listGlobalWebkitPids: async () => [12, 90], listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }], tauriDescendantPids: async () => [], processIds: async () => [10, 11, 12], helper: { available: true }, sample: async () => { const result = await sample(phase); clock += tickMs; return result; }, sleep: async (milliseconds: number) => { if (milliseconds === 5 || milliseconds === 5000) phase = "window"; clock += milliseconds; }, now: () => clock, networkConnections: async () => ({ available: true, count: 0, observed_count: 1, allowed_loopback_count: 1, connections: ["connectd 11 user 9u IPv4 127.0.0.1:12345 (LISTEN)"], observations: [{ pid: 11, loopback: true, listening: true }] }) };
}; const rejected = async (operation: () => Promise<unknown>) => { try { await operation(); } catch (error) { return error; } throw new Error("expected rejection"); }; const stableMembership = { listGlobalWebkitPids: async () => [12, 90], listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }], tauriDescendantPids: async () => [] }; const membershipAdapters = ({ beforeGlobal, afterGlobal, beforeServices, afterServices, attributionFailure = false }: { beforeGlobal: readonly number[]; afterGlobal: readonly number[]; beforeServices: readonly { pid: number; role: string }[]; afterServices?: readonly { pid: number; role: string }[]; attributionFailure?: boolean }) => { let clock = 0; let measuredWindow = false; const servicesAfter = afterServices ?? beforeServices; const membership = () => measuredWindow ? { global: afterGlobal, services: servicesAfter } : { global: beforeGlobal, services: beforeServices }; const makeSample = (pids: number[]) => { const digest = sha("membership-test"); const samples = pids.map((pid) => ({ pid, process_start_identity: "start", executable_sha256: digest, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 })); return { processes: pids.map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: digest })), rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((sample) => [sample.pid, sample])) } }; }; return { listGlobalWebkitPids: async () => membership().global, listClientWebkitServices: async () => { if (measuredWindow && attributionFailure) throw new Error("pid-domain parser drift"); return membership().services; }, tauriDescendantPids: async () => [], processIds: async (_appPid: number, _daemonPid: number, webkitPids: number[]) => [10, 11, ...webkitPids], helper: { available: true }, sample: async (pids: number[]) => makeSample(pids), sleep: async (milliseconds: number) => { if (milliseconds === 5) measuredWindow = true; clock += milliseconds; }, now: () => clock, networkConnections: async () => ({ available: true, count: 0, observed_count: 1, allowed_loopback_count: 1, connections: ["connectd 11 user 9u IPv4 127.0.0.1:12345 (LISTEN)"], observations: [{ pid: 11, loopback: true, listening: true }] }) }; };
const makeValidPassShape = () => {
  const fixture = makePassShape();
  writeEvidence(fixture, {
    "public-browser.json": { observer: "Chrome CDP", status: "pass", browser_status_owner: "connectd", rendered_projection: { indicator: "healthy", indicator_color: "rgb(136, 213, 167)" }, unavailable_rendered_projection: { indicator: "unavailable", indicator_color: "rgb(224, 122, 122)", connections: "Unavailable while connectd is stopped", catalogue: "Unavailable while connectd is stopped", agents: "Unavailable while connectd is stopped" }, rendered_text: "0 attached agents", initial_status_requests: 1, visible_cadence_baseline_status_requests: 2, before_hidden_status_requests: 2, hidden_status_requests: 2, after_foreground_status_requests: 3 },
    "browser-security.json": { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, never_issued_capability: 401, all_rejected: true },
    "tauri-ui.json": { status: "pass", launch_services: "open -na <installed-app>", rendered_window_title: "Enclavis Connect", refresh_process_id: 10, refresh_count_before_background: 1, refresh_count_after_hidden: 1, refresh_count_after_foreground: 2, indicator_state: "healthy" },
    "owner-snapshots.json": { browser: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, tauri: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, recovery: { digest: "recovery" } },
    "public-transcript.json": { schema: "C0PublicTranscriptV3", all_paths_redacted: true, events: [{ surface: "browser", action: "hidden for one bounded cadence then foregrounded", outcome: { before: { status_requests: 2 }, during: { status_requests: 2 }, after: { status_requests: 3 } } }, {}, {}, {}] },
    "npx-real-browser-open.json": { status: "pass", owner: "connectd", rendered_projection: { daemon: "connectd is healthy", indicator: "healthy" } },
    "lifecycle.json": { database_owner: "connectd", daemon_kill_recovery: true, browser_quit_survives: true, tauri_quit_survives: true, preserved_projection: true },
    "cleanup.json": { state_preserved_then_removed: true, public_ui_actions_completed: true },
    "release.json": { release_status: "Developer Preview — not notarized", artifact_sizes: JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8")).sizes, dmg_sha256: "", npm_sha256: "", resource_profile_sha256: "" },
  });
  return fixture;
};
if (!process.env.ENCLAVIS_FIXTURE_IMPORT) describe("C0-LIVE fail-closed validation", () => {
  const tracked = execFileSync("git", ["ls-files", "docs/live-proof"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
  const bundleSegments = new Set(tracked
    .filter((file) => /^docs\/live-proof\/C0\/[^/]+\/manifest\.json$/.test(file))
    .map((file) => file.split("/")[3]));
  const expected = bundleSegments.size;
  const enumerationTimeoutMs = Math.max(5_000, expected * 1_000);
  it.each([failedLiveError("executed assertion"), blockedLiveError("unavailable prerequisite")])("records the typed live verdict and exits nonzero", async (error) => {
    let exitCode = 0;
    const verdict = error.verdict;
    await expect(finalizeBlockedProof({ detail: error.message, verdict, evidence: [], recordFailure: () => "evidence/failure.json", writeProof: () => undefined, validate: async () => undefined, publish: () => undefined, setExitCode: (code) => { exitCode = code; } })).resolves.toBe(verdict);
    expect(verdict).toBe(error.verdict === "blocked" ? "blocked" : "fail");
    expect(exitCode).toBe(verdict === "blocked" ? 2 : 1);
  });
  it("does not overwrite a previous attempt for the same artifact set", () => {
    const attempts = new Set<string>();
    const publish = (artifactSet: string, attempt: string) => { const path = `${artifactSet}/${attempt}`; if (attempts.has(path)) throw new Error("attempt overwritten"); attempts.add(path); };
    publish("same-artifact-set", "first");
    publish("same-artifact-set", "second");
    expect(attempts).toEqual(new Set(["same-artifact-set/first", "same-artifact-set/second"]));
  });
  it.each([
    ["new pid", [{ pid: 10, process_start_identity: "a", executable_sha256: sha("x"), disk_read_bytes: 0, disk_write_bytes: 0 }, { pid: 11, process_start_identity: "a", executable_sha256: sha("x"), disk_read_bytes: 0, disk_write_bytes: 0 }]],
    ["disappeared pid", [{ pid: 10, process_start_identity: "a", executable_sha256: sha("x"), disk_read_bytes: 0, disk_write_bytes: 0 }]],
  ])("rejects a measured process set change: %s", (_description, afterSamples) => {
    const beforeSamples = _description === "new pid" ? [{ pid: 10, process_start_identity: "a", executable_sha256: sha("x"), disk_read_bytes: 0, disk_write_bytes: 0 }] : [{ pid: 10, process_start_identity: "a", executable_sha256: sha("x"), disk_read_bytes: 0, disk_write_bytes: 0 }, { pid: 11, process_start_identity: "a", executable_sha256: sha("x"), disk_read_bytes: 0, disk_write_bytes: 0 }];
    const error = (() => { try { validateMeasurementWindow({ samples: beforeSamples }, { samples: afterSamples }); return undefined; } catch (value) { return value as Error & { violations?: unknown[] }; } })();
    expect(error?.violations).toEqual([expect.objectContaining({ code: "process_set_changed", pid: _description === "new pid" ? 11 : 11, field: "pid_set", before: _description === "new pid" ? false : true, after: _description === "new pid" ? true : false })]);
  });
  it("rejects non-zero cumulative reads from a new pid", () => {
    expect(() => fileActivity({ available: true, samples: [{ pid: 10, process_start_identity: "a", executable_sha256: sha("x"), disk_read_bytes: 0, disk_write_bytes: 0 }], by_pid: { 10: { disk_read_bytes: 0, disk_write_bytes: 0 } } }, { available: true, samples: [{ pid: 10, process_start_identity: "a", executable_sha256: sha("x"), disk_read_bytes: 0, disk_write_bytes: 0 }, { pid: 11, process_start_identity: "a", executable_sha256: sha("y"), disk_read_bytes: 4, disk_write_bytes: 0 }] })).toThrowError(expect.objectContaining({ violations: [expect.objectContaining({ code: "process_set_changed", pid: 11, field: "pid_set", before: false, after: true })] }));
  });
  it("rejects a reused pid with a different start identity", () => {
    expect(() => validateMeasurementWindow({ samples: [{ pid: 10, process_start_identity: "old", executable_sha256: sha("x") }] }, { samples: [{ pid: 10, process_start_identity: "new", executable_sha256: sha("x") }] })).toThrowError(expect.objectContaining({ violations: [expect.objectContaining({ code: "process_start_identity_changed", pid: 10, field: "process_start_identity", before: "old", after: "new" })] }));
  });
  it("keeps gathered evidence and reports the original journey cause", async () => {
    const temp = mkdtempSync(join(tmpdir(), "enclavis-blocked-handler-test-"));
    const root = join(temp, "bundle");
    mkdirSync(join(root, "evidence"), { recursive: true });
    const evidence: string[] = [];
    const reports: string[] = [];
    const writeProof = (paths: string[]) => {
      const evidenceFiles = paths.map((path) => ({ path, sha256: sha(readFileSync(join(root, path))) }));
      writeFileSync(join(root, "manifest.json"), JSON.stringify({ verdict: "blocked", executed_attempts: paths, evidence_files: evidenceFiles }));
    };
    try {
      for (const path of ["public-browser.json", "browser-security.json"]) { const evidencePath = `evidence/${path}`; writeFileSync(join(root, evidencePath), `${evidencePath}\n`); evidence.push(evidencePath); }
      let result: string | undefined;
      try { throw new Error("real journey cause"); } catch (error) {
        result = await finalizeBlockedProof({
          detail: error instanceof Error ? error.message : String(error),
          evidence,
          recordFailure: () => { const path = "evidence/failure.json"; writeFileSync(join(root, path), JSON.stringify({ error: "real journey cause" })); return path; },
          writeProof,
          validate: async () => undefined,
          publish: () => undefined,
          report: (message) => reports.push(message),
          setExitCode: () => undefined,
        });
      }
      expect(result).toBe("blocked");
      expect(existsSync(root)).toBe(true);
      expect(existsSync(join(root, "manifest.json"))).toBe(true);
      const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
      expect(manifest.executed_attempts).toEqual(["evidence/public-browser.json", "evidence/browser-security.json", "evidence/failure.json"]);
      for (const entry of manifest.evidence_files) expect(entry.sha256).toBe(sha(readFileSync(join(root, entry.path))));
      expect(JSON.parse(readFileSync(join(root, "evidence/failure.json"), "utf8")).error).toBe("real journey cause");
      expect(reports[0]).toBe("C0-LIVE blocked: real journey cause");
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
  it("reports the original cause when blocked proof writing fails", async () => {
    const reports: string[] = [];
    let exitCode = 0;
    const result = await finalizeBlockedProof({ detail: "original journey cause", evidence: [], recordFailure: () => "evidence/failure.json", writeProof: () => { throw new Error("proof write cause"); }, validate: async () => undefined, publish: () => undefined, report: (message) => reports.push(message), setExitCode: (code) => { exitCode = code; } });
    expect(result).toBe("internal-error");
    expect(exitCode).toBe(1);
    expect(reports).toEqual(["C0-LIVE blocked: original journey cause", "C0-LIVE blocked handler internal error: proof write cause"]);
  }); it("preserves timeout and non-zero sampler failures instead of producing zero", async () => {
    const timeout = await command(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { timeout: 10, killSignal: "SIGKILL" });
    const nonZero = await command(process.execPath, ["-e", "process.stderr.write('probe failed'); process.exit(7)"]);
    expect(timeout).toMatchObject({ ok: false, timed_out: true });
    expect(nonZero).toMatchObject({ ok: false, status: 7, stderr: "probe failed" });
    expect(timeout.stdout).toBe("");
    expect(nonZero.stdout).toBe("");
  }); it("does not turn an unavailable privileged-style probe into zero activity", () => {
    const unavailable = fileActivity({ available: false, error: { status: 1, stderr: "operation not permitted" } }, { available: false, error: { status: 1, stderr: "operation not permitted" } });
    expect(unavailable).toMatchObject({ available: false, count: 0 });
    expect(unavailable.reason).toContain("unavailable");
  }); it("blocks empty WebKit ownership and missing connectd coverage", () => {
    expect(() => validateRequiredCoverage({ appPid: 10, daemonPid: 12, webkitPids: [], observedPids: [10, 12] })).toThrow(/WebKit process set is empty/);
    expect(() => validateRequiredCoverage({ appPid: 10, daemonPid: 12, webkitPids: [11], observedPids: [10, 11] })).toThrow(/connectd:12/);
  }); it("settles successfully when WebKit coverage arrives after empty polls", async () => {
    let clock = 0;
    let listCalls = 0;
    let samples = 0;
    const sleeps: number[] = [];
    const sample = async (pids: number[]) => {
      samples += 1;
      expect(pids).toEqual([10, 11, 12]);
      return syntheticSample(1);
    };
    const report = await measureIdleResources({
      appPid: 10,
      daemonPid: 11,
      durationMs: 5000,
      settlePollMs: 100,
      quiescenceMs: 5000,
      adapters: {
        listGlobalWebkitPids: async () => [[90], [90], [90, 12]][listCalls++] ?? [90, 12],
        listClientWebkitServices: async () => listCalls < 3 ? [] : [{ pid: 12, role: "WebContent" }],
        tauriDescendantPids: async () => [],
        processIds: async (_appPid: number, _daemonPid: number, webkitPids: number[]) => [10, 11, ...webkitPids],
        helper: { available: true },
        sample,
        sleep: async (milliseconds: number) => { sleeps.push(milliseconds); clock += milliseconds; },
        now: () => clock,
        networkConnections: async () => ({ available: true, count: 0 }),
      },
    });
    expect(sleeps.slice(0, 2)).toEqual([100, 100]);
    expect(samples).toBeGreaterThan(2);
    expect(report.quiescence.streak_ms).toBeGreaterThanOrEqual(5000);
    expect(report.before.map(({ pid }) => pid)).toEqual([10, 11, 12]);
    expect(report.after.map(({ pid }) => pid)).toEqual([10, 11, 12]);
    expect(report.pids).toContain(12);
    expect(report.owned_webkit_pids).toEqual([12]);
    expect(report.tauri_descendant_pids).toEqual([]);
    expect(report.footprint.samples.map(({ pid }) => pid)).toContain(12);
    expect(report.budgets.max_network_connections).toBe(0);
    expect(report.budgets.max_file_activity_events).toBe(0);
    expect(sleeps).toContain(5000);
  }); it("scopes readiness quiescence to the app and daemon while measuring WebKit fully", async () => {
    let clock = 0;
    let calls = 0;
    let measuring = false;
    const executableDigest = sha("test executable");
    const oldPredicateResults: boolean[] = [];
    const sample = () => {
      const webkitRead = measuring ? 0 : calls;
      const webkitFootprint = measuring ? 1 : calls + 1;
      const samples = [10, 11, 12].map((pid) => ({ pid, process_start_identity: "start", executable_sha256: executableDigest, phys_footprint_bytes: pid === 12 ? webkitFootprint : 1, disk_read_bytes: pid === 12 ? webkitRead : 0, disk_write_bytes: 0 }));
      if (!measuring && calls > 0) oldPredicateResults.push(nonGrowingQuiescenceSnapshot(previousSamples, samples));
      previousSamples = samples;
      calls += 1;
      return { processes: [10, 11, 12].map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: executableDigest })), rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((entry) => [entry.pid, entry])) } };
    };
    let previousSamples = [{ pid: 10, process_start_identity: "start", executable_sha256: executableDigest, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }, { pid: 11, process_start_identity: "start", executable_sha256: executableDigest, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }, { pid: 12, process_start_identity: "start", executable_sha256: executableDigest, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }];
    const report = await measureIdleResources({
      appPid: 10,
      daemonPid: 11,
      adapters: {
        ...stableMembership,
        processIds: async () => [10, 11, 12],
        helper: { available: true },
        sample,
        sleep: async (milliseconds: number) => { measuring ||= milliseconds === 5000; clock += milliseconds; },
        now: () => clock,
        networkConnections: async () => ({ available: true, count: 0 }),
      },
    });
    expect(oldPredicateResults.length).toBeGreaterThan(1);
    expect(oldPredicateResults.every((stable) => stable === false)).toBe(true);
    expect(report.quiescence.outcome).toBe("accepted");
    expect(report.settling.readiness).toEqual({ pids: [10, 11], roles: { "10": "tauri", "11": "connectd" } });
    expect(report.pids).toEqual([10, 11, 12]);
    expect(report.owned_webkit_pids).toEqual([12]);
    expect(report.tauri_descendant_pids).toEqual([]);
    expect(report.footprint.samples.map(({ pid }) => pid)).toEqual([10, 11, 12]);
  }); it.each([["app", 10], ["daemon", 11]] as const)("still resets readiness when the %s moves", async (_role, movingPid) => {
    let clock = 0;
    let calls = 0;
    const executableDigest = sha("test executable");
    let error: unknown;
    try {
      await measureIdleResources({
        appPid: 10,
        daemonPid: 11,
        adapters: {
          ...stableMembership,
          processIds: async () => [10, 11, 12],
          helper: { available: true },
          sample: async () => {
            calls += 1;
            const samples = [10, 11, 12].map((pid) => ({ pid, process_start_identity: "start", executable_sha256: executableDigest, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: pid === movingPid ? calls : 0 }));
            return { processes: [10, 11, 12].map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: executableDigest })), rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((entry) => [entry.pid, entry])) } };
          },
          sleep: async (milliseconds: number) => { clock += milliseconds; },
          now: () => clock,
        },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(IdleResourceQuiescenceError);
    const violations = (error as IdleResourceQuiescenceError).report.settling.snapshots.flatMap((snapshot: { violations?: Array<Record<string, unknown>> }) => snapshot.violations ?? []);
    expect(violations).toContainEqual(expect.objectContaining({ code: "disk_write_bytes_changed", role: movingPid === 10 ? "tauri" : "connectd", pid: movingPid, field: "disk_write_bytes", before: 1, after: 2 }));
  });
  it("keeps WebKit activity in the measured window budget", async () => {
    let clock = 0;
    let measuring = false;
    const executableDigest = sha("test executable");
    await expect(measureIdleResources({
      appPid: 10,
      daemonPid: 11,
      adapters: {
        ...stableMembership,
        processIds: async () => [10, 11, 12],
        helper: { available: true },
        sample: async () => {
          const samples = [10, 11, 12].map((pid) => ({ pid, process_start_identity: "start", executable_sha256: executableDigest, phys_footprint_bytes: 1, disk_read_bytes: pid === 12 && measuring ? 1 : 0, disk_write_bytes: 0 }));
          return { processes: [10, 11, 12].map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start", executable_sha256: executableDigest })), rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((entry) => [entry.pid, entry])) } };
        },
        sleep: async (milliseconds: number) => { measuring ||= milliseconds === 5000; clock += milliseconds; },
        now: () => clock,
        networkConnections: async () => ({ available: true, count: 0 }),
      },
    })).rejects.toMatchObject({ name: "IdleResourceBudgetError", report: { pids: [10, 11, 12], owned_webkit_pids: [12], tauri_descendant_pids: [], footprint: { samples: [{ pid: 10 }, { pid: 11 }, { pid: 12 }] }, file_activity: { count: 1 }, budget_pass: false } });
  });  it("blocks persistent absence after consuming the immutable settling deadline", async () => { let clock = 0; let samples = 0; let settledSleep = 0; const error = await rejected(() => measureIdleResources({ appPid: 10, daemonPid: 11, settleTimeoutMs: 15000, settlePollMs: 100, adapters: { listGlobalWebkitPids: async () => [90], listClientWebkitServices: async () => [], tauriDescendantPids: async () => [], processIds: async () => [10, 11], helper: { available: true }, sample: async () => { samples += 1; return syntheticSample(1); }, sleep: async (milliseconds: number) => { settledSleep += milliseconds; clock += milliseconds; }, now: () => clock } })); expect(error).toBeInstanceOf(IdleResourceQuiescenceError); expect(error).toMatchObject({ report: { settling: { outcome: "quiescence_not_reached" } } }); expect((error as IdleResourceQuiescenceError).report.settling.snapshots.at(-1).violations).toContainEqual(expect.objectContaining({ code: "webkit_attribution_unavailable" })); expect(settledSleep).toBe(15000); expect(samples).toBe(0); });
  it.each([["owned addition", { beforeGlobal: [12, 90], afterGlobal: [12, 13, 90], beforeServices: [{ pid: 12, role: "WebContent" }], afterServices: [{ pid: 12, role: "WebContent" }, { pid: 13, role: "GPU" }], verdict: "fail", code: "process_set_changed" }, /idle resource measurement failed/], ["owned removal", { beforeGlobal: [12, 13, 90], afterGlobal: [12, 90], beforeServices: [{ pid: 12, role: "WebContent" }, { pid: 13, role: "GPU" }], afterServices: [{ pid: 12, role: "WebContent" }], verdict: "fail", code: "process_set_changed" }, /idle resource measurement failed/], ["foreign addition", { beforeGlobal: [12, 90], afterGlobal: [12, 90, 91], beforeServices: [{ pid: 12, role: "WebContent" }], verdict: "blocked", code: "foreign_webkit_process_set_changed" }, /idle resource measurement blocked/], ["foreign substitution", { beforeGlobal: [12, 90], afterGlobal: [12, 91], beforeServices: [{ pid: 12, role: "WebContent" }], verdict: "blocked", code: "foreign_webkit_process_set_changed" }, /idle resource measurement blocked/], ["simultaneous owned and foreign change", { beforeGlobal: [12, 90], afterGlobal: [12, 13, 91], beforeServices: [{ pid: 12, role: "WebContent" }], afterServices: [{ pid: 12, role: "WebContent" }, { pid: 13, role: "GPU" }], verdict: "fail", code: "process_set_changed" }, /idle resource measurement failed/]] as const)("classifies %s membership changes with owned precedence", async (_label, options, message) => { const error = await rejected(() => measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settlePollMs: 1, quiescenceMs: 100, adapters: membershipAdapters(options) })); expect(error).toMatchObject({ verdict: options.verdict }); expect(error.violations).toContainEqual(expect.objectContaining({ code: options.code })); expect(error.message).toMatch(message); });
  it("blocks and retains a validator-reconciled report when attribution fails in the measured window", async () => { const error = await rejected(() => measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settlePollMs: 1, quiescenceMs: 100, adapters: membershipAdapters({ beforeGlobal: [12, 90], afterGlobal: [12, 90], beforeServices: [{ pid: 12, role: "WebContent" }], attributionFailure: true }) })); expect(error).toMatchObject({ verdict: "blocked", report: { schema: "C0IdleResourceMeasurementV2", process_attribution: { status: "unavailable", outcome: "environment_blocked" } }, diagnostic: { schema: "C0IdleResourceDiagnosticV2", classification: "environment_blocked", stage: "measured_window" } }); expect(error.report.process_attribution.before).toBeTruthy(); expect(error.report.process_attribution.after).toBeTruthy(); expect(error.diagnostic.message).toBe(error.message); });
  it("fails when an owned WebKit PID disappears from the global observation after settling", async () => {
    let clock = 0;
    let measuring = false;
    const error = await measureIdleResources({
      appPid: 10,
      daemonPid: 11,
      durationMs: 5000,
      settlePollMs: 100,
      quiescenceMs: 100,
      adapters: {
        listGlobalWebkitPids: async () => measuring ? [] : [12, 90],
        listClientWebkitServices: async () => measuring ? [] : [{ pid: 12, role: "WebContent" }],
        tauriDescendantPids: async () => [],
        processIds: async (_appPid: number, _daemonPid: number, webkitPids: number[]) => [10, 11, ...webkitPids],
        helper: { available: true },
        sample: async () => syntheticSample(1),
        sleep: async (milliseconds: number) => { measuring ||= milliseconds === 5000; clock += milliseconds; },
        now: () => clock,
        networkConnections: async () => ({ available: true, count: 0 }),
      },
    }).catch((value) => value);
    expect(error).toMatchObject({ verdict: "fail", code: "owned_pid_missing_from_global_set", diagnostic: { classification: "product_failure" }, report: { process_attribution: { outcome: "product_failure" } } });
    expect(error.violations).toContainEqual(expect.objectContaining({ code: "owned_pid_missing_from_global_set", pid: 12 }));
  });
  it("waits past the incident-shaped late footprint growth without weakening the five second claim", async () => { const incidentAdapters = () => { let clock = 0; let sampleCount = 0; return { listGlobalWebkitPids: async () => clock < 11_000 ? [90] : [12, 90], listClientWebkitServices: async () => clock < 11_000 ? [] : [{ pid: 12, role: "WebContent" }], tauriDescendantPids: async () => [], processIds: async () => [10, 11, 12], helper: { available: true }, sample: async () => { const current = syntheticSample(1); current.rusage.samples[0].phys_footprint_bytes = ++sampleCount <= 4 ? sampleCount + 1 : 5; clock += 100; return current; }, sleep: async (milliseconds: number) => { clock += milliseconds; }, now: () => clock, networkConnections: async () => ({ available: true, count: 0 }) }; }; const error = await rejected(() => measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settleTimeoutMs: 15_000, settlePollMs: 100, quiescenceMs: 5_000, adapters: incidentAdapters() })); expect(error).toBeInstanceOf(IdleResourceQuiescenceError); const failedViolations = (error as IdleResourceQuiescenceError).report.settling.snapshots.flatMap((snapshot: { violations?: Array<Record<string, unknown>> }) => snapshot.violations ?? []); expect(failedViolations).toContainEqual(expect.objectContaining({ code: "phys_footprint_bytes_grew", role: "tauri", pid: 10, field: "phys_footprint_bytes", before: 2, after: 3 })); expect(failedViolations.some(({ code }) => code === "disk_read_bytes_changed" || code === "disk_write_bytes_changed")).toBe(false); const report = await measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settlePollMs: 100, adapters: incidentAdapters() }); expect(report.settling.timeout_ms).toBe(30_000); expect(report.settling.quiescence_ms).toBe(5_000); expect(report.quiescence.streak_ms).toBeGreaterThanOrEqual(5_000); expect(report.file_activity).toMatchObject({ available: true, count: 0, disk_read_bytes: 0, disk_write_bytes: 0 }); const settlingText = JSON.stringify(report.settling); expect(containsHostPath(settlingText)).toBe(false); for (const privateValue of new Set([process.env.HOME, process.env.USER, process.env.LOGNAME].filter((value): value is string => Boolean(value)))) expect(settlingText).not.toContain(privateValue); });
  it("fails closed under persistent readiness activity with the production settling bound", async () => { let calls = 0; let windowSamples = 0; const adapters = syntheticAdapters((phase) => { if (phase === "window") windowSamples += 1; const current = syntheticSample(1); current.rusage.samples[0].phys_footprint_bytes = ++calls; return current; }, { tickMs: 5_000 }); const error = await rejected(() => measureIdleResources({ appPid: 10, daemonPid: 11, settlePollMs: 0, adapters })); expect(error).toBeInstanceOf(IdleResourceQuiescenceError); const report = (error as IdleResourceQuiescenceError).report; expect(report.budget_pass).toBe(false); expect(report.quiescence).toEqual({ outcome: "blocked" }); expect(report.before).toBeUndefined(); expect(report.after).toBeUndefined(); expect(windowSamples).toBe(0); expect(report.settling.timeout_ms).toBe(30_000); });
  it("records a sampler overrun but never accepts its post-deadline stable sample", async () => { let clock = 0; let calls = 0; const adapters = { listGlobalWebkitPids: async () => [12, 90], listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }], tauriDescendantPids: async () => [], processIds: async () => [10, 11, 12], helper: { available: true }, sample: async () => { clock = ++calls === 1 ? 100 : 1_001; return syntheticSample(1); }, sleep: async () => undefined, now: () => clock }; const error = await rejected(() => measureIdleResources({ appPid: 10, daemonPid: 11, settleTimeoutMs: 1_000, settlePollMs: 0, quiescenceMs: 500, adapters })); expect(error).toBeInstanceOf(IdleResourceQuiescenceError); const report = (error as IdleResourceQuiescenceError).report; expect(report.settling.snapshots).toHaveLength(2); expect(report.settling.snapshots[1]).toMatchObject({ elapsed_ms: 1_001, streak_ms_after_sample: 0, violations: [] }); expect(report.quiescence).toEqual({ outcome: "blocked" }); });
  it("blocks non-positive and implausibly large physical footprints", () => {
    expect(() => validateRusageSamples([{ pid: 1413, phys_footprint_bytes: 0 }])).toThrow(/pid 1413: 0/);
    expect(() => validateRusageSamples([{ pid: 4314, phys_footprint_bytes: 2 ** 40 + 1 }])).toThrow(/pid 4314: 1099511627777/);
  });
  it("calculates exact per-process and aggregate physical I/O deltas", () => {
    const executableDigest = sha("test executable");
    const before = { samples: [{ pid: 10, process_start_identity: "a", executable_sha256: executableDigest, disk_read_bytes: 100, disk_write_bytes: 200 }] };
    const after = { samples: [{ pid: 10, process_start_identity: "a", executable_sha256: executableDigest, disk_read_bytes: 113, disk_write_bytes: 205 }] };
    expect(resourceDeltas(before, after)[0]).toMatchObject({ disk_read_bytes_delta: 13, disk_write_bytes_delta: 5 });
    expect(fileActivity({ ...before, available: true, by_pid: { 10: before.samples[0] } }, { ...after, available: true })).toMatchObject({ disk_read_bytes: 13, disk_write_bytes: 5 });
  });
  it("rejects PID reuse instead of treating it as a zero delta", () => {
    expect(nonGrowingQuiescenceSnapshot([{ pid: 10, process_start_identity: "a", disk_read_bytes: 1, disk_write_bytes: 1 }], [{ pid: 10, process_start_identity: "b", disk_read_bytes: 1, disk_write_bytes: 1 }])).toBe(false);
    expect(resourceDeltas({ samples: [{ pid: 10, process_start_identity: "a", disk_read_bytes: 10, disk_write_bytes: 20 }] }, { samples: [{ pid: 10, process_start_identity: "b", disk_read_bytes: 10, disk_write_bytes: 20 }] })[0].process_start_identity_after).toBe("b");
  });
  it("accepts strictly decreasing per-process footprints", async () => {
    const settlePollMs = 0;
    const quiescenceMs = 500;
    const tickMs = 100;
    const settleTimeoutMs = 15_000;
    const startingFootprint = Math.ceil((settleTimeoutMs + quiescenceMs + settlePollMs) / tickMs) + 1;
    let calls = 0;
    const adapters = syntheticAdapters(() => syntheticSample(startingFootprint - calls++), { tickMs });
    const report = await measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settleTimeoutMs, settlePollMs, quiescenceMs, adapters });
    expect(report.quiescence.outcome).toBe("accepted");
  });
  it("rejects one process growth even when aggregate footprint falls", () => {
    const before = [10, 10, 10].map((phys_footprint_bytes, index) => ({ pid: index + 10, process_start_identity: "start", phys_footprint_bytes, disk_read_bytes: 0, disk_write_bytes: 0 }));
    const after = [11, 8, 10].map((phys_footprint_bytes, index) => ({ pid: index + 10, process_start_identity: "start", phys_footprint_bytes, disk_read_bytes: 0, disk_write_bytes: 0 }));
    expect(after.reduce((sum, sample) => sum + sample.phys_footprint_bytes, 0)).toBeLessThan(before.reduce((sum, sample) => sum + sample.phys_footprint_bytes, 0));
    expect(nonGrowingQuiescenceSnapshot(before, after)).toBe(false);
  });
  it("confines startup I/O to settling and never retries a dirty measurement window", async () => {
    const executableDigest = sha("test executable");
    const sample = (read: number) => ({ processes: [{ pid: 10, rss_bytes: 1, cpu_percent: 0, process_start_identity: "a", executable_sha256: executableDigest, command: "tauri" }, { pid: 11, rss_bytes: 1, cpu_percent: 0, process_start_identity: "a", executable_sha256: executableDigest, command: "connectd" }, { pid: 12, rss_bytes: 1, cpu_percent: 0, process_start_identity: "a", executable_sha256: executableDigest, command: "webkit" }], rusage: { available: true, samples: [{ pid: 10, process_start_identity: "a", executable_sha256: executableDigest, phys_footprint_bytes: 1, disk_read_bytes: read, disk_write_bytes: 0 }, { pid: 11, process_start_identity: "a", executable_sha256: executableDigest, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }, { pid: 12, process_start_identity: "a", executable_sha256: executableDigest, phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }], by_pid: Object.fromEntries([10, 11, 12].map((pid) => [pid, { pid, executable_sha256: executableDigest, disk_read_bytes: pid === 10 ? read : 0, disk_write_bytes: 0 }])) } });
     let calls = 0;
     let clock = 0;
     let measuring = false;
     await expect(measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settlePollMs: 0, adapters: { listGlobalWebkitPids: async () => [12, 90], listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }], tauriDescendantPids: async () => [], processIds: async () => [10, 11, 12], helper: { available: true }, sample: async () => { calls += 1; return sample(measuring ? 100 : 1); }, sleep: async (milliseconds) => { measuring ||= milliseconds === 5; clock += 100; }, now: () => (clock += 100), networkConnections: async () => ({ available: true, count: 0 }) } })).rejects.toBeInstanceOf(IdleResourceBudgetError);
     expect(calls).toBeGreaterThan(3);
   });
   it("blocks when bounded quiescence cannot be established", async () => {
    await expect(measureIdleResources({ appPid: 10, daemonPid: 11, settleTimeoutMs: -1, adapters: { listGlobalWebkitPids: async () => [12, 90], listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }], tauriDescendantPids: async () => [], processIds: async () => [10, 11, 12], helper: { available: true }, sample: async () => ({ processes: [], rusage: { available: true, samples: [{ pid: 10, process_start_identity: "a", disk_read_bytes: Date.now(), disk_write_bytes: 0 }] } }), sleep: async () => undefined } })).rejects.toMatchObject({ name: "IdleResourceQuiescenceError", report: { settling: { outcome: "quiescence_not_reached" } } });
   });
   it("resets quiescence when rusage is unavailable", async () => {
    await expect(measureIdleResources({ appPid: 10, daemonPid: 11, settleTimeoutMs: 1000, settlePollMs: 0, quiescenceMs: 500, adapters: { listGlobalWebkitPids: async () => [12, 90], listClientWebkitServices: async () => [{ pid: 12, role: "WebContent" }], tauriDescendantPids: async () => [], processIds: async () => [10, 11, 12], helper: { available: true }, sample: async () => ({ processes: [10, 11, 12].map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start" })), rusage: { available: false, samples: [] } }), sleep: async () => undefined } })).rejects.toMatchObject({ name: "IdleResourceQuiescenceError", report: { settling: { outcome: "quiescence_not_reached" } } });
   });
   it("fails closed when available rusage samples contain no readiness pids", async () => {
    let clock = 0;
    await expect(measureIdleResources({
      appPid: 10,
      daemonPid: 11,
      adapters: {
        ...stableMembership,
        processIds: async () => [10, 11, 12],
        helper: { available: true },
        sample: async () => {
          const samples = [77, 88, 99].map((pid) => ({ pid, process_start_identity: "start", phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }));
          return { processes: [10, 11, 12].map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start" })), rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((entry) => [entry.pid, entry])) } };
        },
        sleep: async (milliseconds: number) => { clock += milliseconds; },
        now: () => clock,
      },
    })).rejects.toMatchObject({ name: "IdleResourceQuiescenceError", report: { settling: { outcome: "quiescence_not_reached", readiness: { missing_pids: [10, 11] } } } });
   });
   it("fails closed when one readiness pid is absent from available samples", async () => {
    let clock = 0;
    await expect(measureIdleResources({
      appPid: 10,
      daemonPid: 11,
      adapters: {
        ...stableMembership,
        processIds: async () => [10, 11, 12],
        helper: { available: true },
        sample: async () => {
          const samples = [10, 12, 77].map((pid) => ({ pid, process_start_identity: "start", phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }));
          return { processes: [10, 11, 12].map((pid) => ({ pid, rss_bytes: 1, cpu_percent: 0, process_start_identity: "start" })), rusage: { available: true, samples, by_pid: Object.fromEntries(samples.map((entry) => [entry.pid, entry])) } };
        },
        sleep: async (milliseconds: number) => { clock += milliseconds; },
        now: () => clock,
      },
    })).rejects.toMatchObject({ name: "IdleResourceQuiescenceError", report: { settling: { outcome: "quiescence_not_reached", readiness: { missing_pids: [11] } } } });
   }); it("keeps empty quiescence snapshots true in isolation", () => {
    expect(nonGrowingQuiescenceSnapshot([], [])).toBe(true);
  });
  it("requires rusage sample PID identity, not matching cardinality", async () => {
    const temp = mkdtempSync(join(tmpdir(), "enclavis-rusage-test-"));
    const helper = join(temp, "helper.sh");
    writeFileSync(helper, "#!/bin/sh\nprintf '%s\\n' '{\"pid\":77,\"phys_footprint_bytes\":1}' '{\"pid\":88,\"phys_footprint_bytes\":1}' '{\"pid\":99,\"phys_footprint_bytes\":1}'\n");
    chmodSync(helper, 0o755);
    try {
      await expect(rusageSnapshot([10, 11, 12], { available: true, binary: helper })).resolves.toMatchObject({ available: false, samples: [{ pid: 77 }, { pid: 88 }, { pid: 99 }] });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
  it("does not wait through WebKit growth before accepting the first quiet baseline", async () => {
    let calls = 0;
    const adapters = syntheticAdapters(() => syntheticSample(calls++ < 3 ? 1 : 2));
    const report = await measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, adapters, settleTimeoutMs: 15000, settlePollMs: 0, quiescenceMs: 500 });
    expect(report.quiescence.streak_ms).toBeGreaterThanOrEqual(500);
    expect(report.footprint.total_phys_footprint_bytes).toBe(4);
    expect(calls).toBe(8);
  });
  it("does not reset the immutable deadline while footprint growth continues", async () => {
    let calls = 0;
    const adapters = syntheticAdapters(() => {
      const current = syntheticSample(1);
      current.rusage.samples[0].phys_footprint_bytes = ++calls;
      return current;
    });
    try {
      await measureIdleResources({ appPid: 10, daemonPid: 11, settleTimeoutMs: 1000, settlePollMs: 0, quiescenceMs: 500, adapters });
      throw new Error("expected quiescence failure");
    } catch (error) {
      expect(error).toMatchObject({ name: "IdleResourceQuiescenceError", report: { settling: { outcome: "quiescence_not_reached", timeout_ms: 1000 } } });
      expect((error as Error).message.length).toBeLessThan(2000);
      expect((error as IdleResourceQuiescenceError).report.settling.snapshots.length).toBeGreaterThan(1);
    }
    expect(calls).toBeLessThan(20);
  });
  it("fails a stable over ceiling baseline without waiting for a lower plateau", async () => {
    let windowSamples = 0;
    const overBudget = resourceProfile.budgets.max_total_footprint_bytes + 1;
    const adapters = syntheticAdapters((phase) => { if (phase === "window") windowSamples += 1; return syntheticSample(overBudget); });
    await expect(measureIdleResources({ appPid: 10, daemonPid: 11, settleTimeoutMs: 5000, settlePollMs: 0, quiescenceMs: 500, adapters })).rejects.toMatchObject({ report: { total_phys_footprint_bytes: overBudget + 2, violations: { total_phys_footprint_bytes: true } } });
    expect(windowSamples).toBe(0);
  });
  it("takes exactly one measurement sample after settling", async () => {
    let windowSamples = 0;
    const adapters = syntheticAdapters((phase) => { if (phase === "window") windowSamples += 1; return syntheticSample(1); });
    await measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settleTimeoutMs: 5000, settlePollMs: 0, quiescenceMs: 500, adapters });
    expect(windowSamples).toBe(1);
  });
  it("keeps the evidence and measurement Tauri launch argument sets separate", () => {
    const common = { installedApp: "/tmp/Enclavis Connect.app", observationPath: "/tmp/observation.json", screenshotPath: "/tmp/tauri.png", dataDir: "/tmp/data", socket: "/tmp/connectd.sock" };
    const evidence = tauriLaunchArguments({ ...common, instrumented: true });
    const measurement = tauriLaunchArguments({ ...common, instrumented: false });
    expect(evidence).not.toEqual(measurement);
    expect(evidence).toContain("--c0-observation-path=/tmp/observation.json");
    expect(evidence).toContain("--c0-screenshot-path=/tmp/tauri.png");
    expect(measurement).not.toContain("--c0-observation-path=/tmp/observation.json");
    expect(measurement).not.toContain("--c0-screenshot-path=/tmp/tauri.png");
  });
  it("accepts the producer resource shape in the strict V9 schema", async () => {
    const schema = parseJsonWithoutDuplicateKeys(readFileSync(join(root, "docs/live-proof/schema/live-proof-v9.schema.json"), "utf8"), "live-proof-v9.schema.json");
    const predecessor = JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v6.schema.json"), "utf8"));
    const adapters = syntheticAdapters(() => syntheticSample(1), { tickMs: 100.1 });
    const report = await measureIdleResources({ appPid: 10, daemonPid: 11, durationMs: 5, settleTimeoutMs: 15000, settlePollMs: 0, quiescenceMs: 5000, adapters });
    for (const sample of [...report.before, ...report.after]) sample.process_start_identity = 1;
    for (const sample of report.quiescence.baseline_rusage.samples) sample.process_start_identity = 1;
    for (const sample of report.footprint.samples) sample.process_start_identity = 1;
    for (const delta of report.per_pid_deltas) { delta.process_start_identity_before = 1; delta.process_start_identity_after = 1; }
    expect(report.quiescence.streak_ms).toBeGreaterThan(5000);
    expect(Number.isInteger(report.quiescence.streak_ms)).toBe(false);
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema(predecessor);
    ajv.addSchema(schema);
    const validator = ajv.compile({ $ref: `${schema.$id}#/$defs/resourceMeasurementV2` });
    const valid = validator(report);
    expect(valid).toBe(true);
  });
  it("rejects a forged passing budget flag through the validator", async () => {
    const fixture = makePassShape();
    try {
       const report = passMeasurement();
       const measurement = join(fixture.bundle, "evidence/resource-measurement.json");
       report.actual_window_ms = 5000;
       writeFileSync(measurement, `${JSON.stringify(report)}\n`);
      const manifestPath = join(fixture.bundle, "manifest.json");
       let manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
         manifest.schema = "LiveProofV4";
      manifest.artifacts = { dmg_sha256: inventory.artifacts[0].sha256, npm_sha256: inventory.artifacts[1].sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 };
      manifest.release = { status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", c5_claim_eligible: false };
      manifest.artifact_sizes = inventory.sizes;
      manifest.resource_measurement = report;
      const releasePath = join(fixture.bundle, "evidence/release.json");
      writeFileSync(releasePath, `${JSON.stringify({ release_status: manifest.release.status, artifact_sizes: manifest.artifact_sizes, dmg_sha256: manifest.artifacts.dmg_sha256, npm_sha256: manifest.artifacts.npm_sha256, resource_profile_sha256: manifest.artifacts.resource_profile_sha256 })}\n`);
      manifest.idle_behavior = { schema: "C0IdleRefreshBehaviorV1", status: "pass", hidden_periodic_calls: 0, overlap_calls: 1 };
      manifest.host_adapters = { browser: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: true }, tauri: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: true } };
       manifest.security_negative = { missing_capability: "rejected", wrong_host: "rejected", wrong_origin: "rejected", expired_ticket: "rejected", replayed_ticket: "rejected", get_status: "rejected", never_issued_capability: "rejected" };
       manifest.lifecycle = Object.fromEntries(["single_owner", "recovery", "reload_preserves_state", "state_preserved", "cleanup_preserve", "cleanup_remove", "command_exit_no_second_owner", "daemon_survived_browser_quit", "daemon_survived_tauri_quit", "browser_hidden_no_periodic", "tauri_background_no_periodic"].map((key) => [key, true]));
       writeFileSync(manifestPath, JSON.stringify(manifest));
       writeEvidence(fixture, {
         "public-browser.json": { observer: "Chrome CDP", status: "pass", browser_status_owner: "connectd", rendered_projection: { indicator: "healthy", indicator_color: "rgb(136, 213, 167)" }, unavailable_rendered_projection: { indicator: "unavailable", indicator_color: "rgb(224, 122, 122)" }, rendered_text: "0 attached agents", initial_status_requests: 1, visible_cadence_baseline_status_requests: 2, before_hidden_status_requests: 3, hidden_status_requests: 3, after_foreground_status_requests: 4, exact_ui_build_sha256: inventory.ui_build_sha256 },
          "browser-security.json": { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, never_issued_capability: 401, all_rejected: true },
           "tauri-ui.json": { status: "pass", launch_services: "open -na <installed-app>", rendered_window_title: "Enclavis Connect", refresh_process_id: 1234, refresh_count_before_background: 1, refresh_count_after_hidden: 1, refresh_count_after_foreground: 2, ui_build_sha256: inventory.ui_build_sha256, indicator_state: "healthy" },
          "owner-snapshots.json": { browser: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, tauri: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, recovery: { digest: "recovery" } },
          "public-transcript.json": { schema: "C0PublicTranscriptV2", all_paths_redacted: true, events: [{ surface: "browser", action: "hidden for one bounded cadence then foregrounded", outcome: { before: { status_requests: 3 }, during: { status_requests: 3 }, after: { status_requests: 4 } } }, {}, {}, {}] },
          "npx-real-browser-open.json": { status: "pass", owner: "connectd", rendered_projection: { daemon: "connectd is healthy", indicator: "healthy" } },
         "lifecycle.json": { database_owner: "connectd", daemon_kill_recovery: true, browser_quit_survives: true, tauri_quit_survives: true, preserved_projection: true },
         "cleanup.json": { state_preserved_then_removed: true, public_ui_actions_completed: true },
         "release.json": { release_status: manifest.release.status, artifact_sizes: manifest.artifact_sizes, dmg_sha256: manifest.artifacts.dmg_sha256, npm_sha256: manifest.artifacts.npm_sha256, resource_profile_sha256: manifest.artifacts.resource_profile_sha256 },
         "resource-measurement.json": report,
       });
         expect(report.quiescence.streak_ms).toBeGreaterThanOrEqual(5000);
          expect(() => validateSelected(fixture)).not.toThrow();
          const transcriptPath = join(fixture.bundle, "evidence/public-transcript.json");
          const transcript = JSON.parse(readFileSync(transcriptPath, "utf8"));
          transcript.events[0].outcome.during.status_requests = 4;
         writeFileSync(transcriptPath, `${JSON.stringify(transcript)}\n`);
         manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
         manifest.evidence_files = manifest.evidence_files.map((entry: { path: string; sha256: string }) => entry.path === "evidence/public-transcript.json" ? { ...entry, sha256: sha(readFileSync(transcriptPath)) } : entry);
         writeFileSync(manifestPath, JSON.stringify(manifest));
          expect(() => validateSelected(fixture)).toThrow(/public transcript status request counts/);
          transcript.schema = "C0PublicTranscriptV3";
          writeFileSync(transcriptPath, `${JSON.stringify(transcript)}\n`);
          manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
          manifest.evidence_files = manifest.evidence_files.map((entry: { path: string; sha256: string }) => entry.path === "evidence/public-transcript.json" ? { ...entry, sha256: sha(readFileSync(transcriptPath)) } : entry);
          writeFileSync(manifestPath, JSON.stringify(manifest));
          expect(() => validateSelected(fixture)).toThrow(/public transcript status request counts/);
          transcript.events[0].outcome.during.status_requests = 3;
         writeFileSync(transcriptPath, `${JSON.stringify(transcript)}\n`);
         manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
         manifest.evidence_files = manifest.evidence_files.map((entry: { path: string; sha256: string }) => entry.path === "evidence/public-transcript.json" ? { ...entry, sha256: sha(readFileSync(transcriptPath)) } : entry);
         writeFileSync(manifestPath, JSON.stringify(manifest));
         const securityPath = join(fixture.bundle, "evidence/browser-security.json");
        writeFileSync(securityPath, `${JSON.stringify({ missing_capability: 200, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, never_issued_capability: 401, all_rejected: true })}\n`);
        manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        manifest.evidence_files = manifest.evidence_files.map((entry: { path: string; sha256: string }) => entry.path === "evidence/browser-security.json" ? { ...entry, sha256: sha(readFileSync(securityPath)) } : entry);
        writeFileSync(manifestPath, JSON.stringify(manifest));
         expect(() => validateBare(fixture)).toThrow(/security-negative evidence is incomplete/);
        writeFileSync(securityPath, `${JSON.stringify({ missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, never_issued_capability: 401, all_rejected: true })}\n`);
        manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        manifest.evidence_files = manifest.evidence_files.map((entry: { path: string; sha256: string }) => entry.path === "evidence/browser-security.json" ? { ...entry, sha256: sha(readFileSync(securityPath)) } : entry);
        writeFileSync(manifestPath, JSON.stringify(manifest));
        report.footprint.total_phys_footprint_bytes = resourceProfile.budgets.max_total_footprint_bytes + 1;
       report.footprint.samples[0].phys_footprint_bytes = resourceProfile.budgets.max_total_footprint_bytes - 1;
       report.budget_pass = true;       writeFileSync(measurement, `${JSON.stringify(report)}\n`);
       manifest.resource_measurement = report;       manifest.evidence_files = manifest.evidence_files.map((entry: { path: string; sha256: string }) => entry.path === "evidence/resource-measurement.json" ? { ...entry, sha256: sha(readFileSync(measurement)) } : entry);
       writeFileSync(manifestPath, JSON.stringify(manifest));       expect(() => validateSelected(fixture)).toThrow(/physical footprint is over budget/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }  });
  it("accepts only an honestly blocked structural bundle", () => {    const fixture = makeBlocked();
    try { expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs], { cwd: root, stdio: "pipe" })).not.toThrow(); }    finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });  it("rejects a corrupted digest during bare structural validation", () => {
    const fixture = makeBlocked();    try {
      const manifestPath = join(fixture.bundle, "manifest.json");      const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));      manifest.artifacts = { dmg_sha256: "deadbeef".repeat(8), npm_sha256: inventory.artifacts[1].sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 };
      writeFileSync(manifestPath, JSON.stringify(manifest));      expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs], { cwd: root, stdio: "pipe" })).toThrow(/manifest artifact digests are not inventory-bound/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }  });
  it("rejects an inventory bound to an unknown immutable resource profile", () => {
    const fixture = makeBlocked();
    try {
      const inventoryPath = join(fixture.bundle, "artifact_inventory.json");
      const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
      inventory.resource_profile_sha256 = sha("unrecognized-resource-profile");
      writeFileSync(inventoryPath, JSON.stringify(inventory));
      expect(() => validateBare(fixture)).toThrow(/resource profile digest is not recognized/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects a home directory path in V2 JSON evidence", () => {    const fixture = makeBlocked();
    try {      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));        manifest.schema = "LiveProofV2";
      manifest.verdict = "fail";      delete manifest.blockers;
      delete manifest.executed_attempts;      delete manifest.unexecuted_requirements;
      const evidencePath = join(fixture.bundle, "evidence/failure.json");      writeFileSync(evidencePath, JSON.stringify({ path: process.env.HOME ?? join("/", "Users", "private") }));
      manifest.evidence_files.find((entry: { path: string }) => entry.path === "evidence/failure.json").sha256 = sha(readFileSync(evidencePath));      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => validateBare(fixture)).toThrow(/bundle contains an unredacted host path/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
   it("enumerates every tracked C0 bundle without a handwritten list", () => {
      const temp = mkdtempSync(join(tmpdir(), "enclavis-tracked-live-proof-test-"));
      try {
        const proofRoot = join(temp, "docs/live-proof");
        expect([...bundleSegments].filter((segment) => !/^[0-9a-f]{64}$/.test(segment))).toEqual([]);
        for (const file of tracked) {
          const target = join(temp, file);
          mkdirSync(join(target, ".."), { recursive: true });
          copyFileSync(join(root, file), target);
        }
        const result = spawnSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), proofRoot], { cwd: root, encoding: "utf8" });
        expect(result.status).toBe(0);
        expect(expected).toBeGreaterThan(0);
        expect(`${result.stdout}${result.stderr}`).toContain(`pass=0 blocked=0 structural=${expected} fail=0 total=${expected}`);
      } finally { rmSync(temp, { recursive: true, force: true }); }
    }, enumerationTimeoutMs);
   it("rejects a recorded indicator that disagrees with daemon status without selecting a bundle", () => {
    const fixture = makeValidPassShape();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
       const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
        manifest.schema = "LiveProofV3";      manifest.artifacts = { dmg_sha256: inventory.artifacts[0].sha256, npm_sha256: inventory.artifacts[1].sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 };
      manifest.release = { status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", c5_claim_eligible: false };
      manifest.artifact_sizes = inventory.sizes;
      manifest.idle_behavior = { schema: "C0IdleRefreshBehaviorV1", status: "pass", hidden_periodic_calls: 0, overlap_calls: 1 };
      manifest.host_adapters = { browser: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: true }, tauri: { status: "pass", database_owner: "connectd", ui_build_sha256: inventory.ui_build_sha256, rendered_projection: true } };
      manifest.security_negative = { missing_capability: "rejected", wrong_host: "rejected", wrong_origin: "rejected", expired_ticket: "rejected", replayed_ticket: "rejected", get_status: "rejected" };
      manifest.lifecycle = Object.fromEntries(["single_owner", "recovery", "reload_preserves_state", "state_preserved", "cleanup_preserve", "cleanup_remove", "command_exit_no_second_owner", "daemon_survived_browser_quit", "daemon_survived_tauri_quit", "browser_hidden_no_periodic", "tauri_background_no_periodic"].map((key) => [key, true]));
      writeFileSync(manifestPath, JSON.stringify(manifest));
      writeEvidence(fixture, {
        "public-browser.json": { observer: "Chrome CDP", status: "pass", browser_status_owner: "connectd", rendered_projection: { indicator: "unavailable" }, rendered_text: "0 attached agents", initial_status_requests: 1, visible_cadence_baseline_status_requests: 2, before_hidden_status_requests: 3, hidden_status_requests: 3, after_foreground_status_requests: 4, exact_ui_build_sha256: inventory.ui_build_sha256 },
        "browser-security.json": { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, all_rejected: true },
        "tauri-ui.json": { status: "pass", launch_services: "open -na <installed-app>", rendered_window_title: "Enclavis Connect", refresh_process_id: 1234, refresh_count_before_background: 1, refresh_count_after_hidden: 1, refresh_count_after_foreground: 2, ui_build_sha256: inventory.ui_build_sha256 },
        "owner-snapshots.json": { browser: { digest: "", daemon_status: "healthy" }, tauri: { digest: "", daemon_status: "healthy" }, recovery: { digest: "recovery" } },
        "public-transcript.json": { schema: "C0PublicTranscriptV2", all_paths_redacted: true, events: [{ surface: "browser", action: "hidden for one bounded cadence then foregrounded", outcome: { before: { status_requests: 3 }, during: { status_requests: 3 }, after: { status_requests: 4 } } }, {}, {}, {}] },
        "npx-real-browser-open.json": { status: "pass", owner: "connectd", rendered_projection: { daemon: "connectd is healthy" } },
        "lifecycle.json": { database_owner: "connectd", daemon_kill_recovery: true, browser_quit_survives: true, tauri_quit_survives: true, preserved_projection: true },
        "cleanup.json": { state_preserved_then_removed: true, public_ui_actions_completed: true },
        "release.json": { release_status: manifest.release.status, artifact_sizes: manifest.artifact_sizes, dmg_sha256: manifest.artifacts.dmg_sha256, npm_sha256: manifest.artifacts.npm_sha256, resource_profile_sha256: manifest.artifacts.resource_profile_sha256 },
        "resource-measurement.json": { app_pid: 10, daemon_pid: 11, webkit_child_pids: [12], pids: [10, 11, 12], window_ms: 1, actual_window_ms: 1, budgets: { max_process_count: 3, max_total_rss_bytes: 3, max_cpu_percent_sum: 0, max_network_connections: 0, max_file_activity_events: 0, max_total_footprint_bytes: 3 }, before: [], after: [], per_pid_deltas: [], footprint: { samples: [], total_phys_footprint_bytes: 0 }, process_count: 0, total_rss_bytes: 0, cpu_percent_sum_sample: 0, network: { available: true, count: 0 }, file_activity: { available: true, count: 0 }, budget_pass: true, settling: { outcome: "quiescent", quiescence_ms: 5000 }, quiescence: { outcome: "accepted", streak_ms: 5000 } },
      });
      expect(() => validateBare(fixture)).toThrow(/indicator/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("requires every indicator field in the indicator carrying transcript version", () => {
    const fixture = makePassShape();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
       const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
        manifest.schema = "LiveProofV3";
      manifest.artifacts = { dmg_sha256: inventory.artifacts[0].sha256, npm_sha256: inventory.artifacts[1].sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 };
      manifest.release = { status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", c5_claim_eligible: false };
      manifest.artifact_sizes = inventory.sizes;
      manifest.idle_behavior = { schema: "C0IdleRefreshBehaviorV1", status: "pass", hidden_periodic_calls: 0, overlap_calls: 1 };
      manifest.security_negative = { missing_capability: "rejected", wrong_host: "rejected", wrong_origin: "rejected", expired_ticket: "rejected", replayed_ticket: "rejected", get_status: "rejected" };
      manifest.lifecycle = Object.fromEntries(["single_owner", "recovery", "reload_preserves_state", "state_preserved", "cleanup_preserve", "cleanup_remove", "command_exit_no_second_owner", "daemon_survived_browser_quit", "daemon_survived_tauri_quit", "browser_hidden_no_periodic", "tauri_background_no_periodic"].map((key) => [key, true]));
      writeFileSync(manifestPath, JSON.stringify(manifest));
      writeEvidence(fixture, {
         "public-browser.json": { observer: "Chrome CDP", status: "pass", browser_status_owner: "connectd", rendered_projection: { indicator: "healthy", indicator_color: "rgb(136, 213, 167)" }, unavailable_rendered_projection: { indicator: "unavailable", indicator_color: "rgb(224, 122, 122)" }, rendered_text: "0 attached agents", initial_status_requests: 1, visible_cadence_baseline_status_requests: 2, before_hidden_status_requests: 3, hidden_status_requests: 3, after_foreground_status_requests: 4, exact_ui_build_sha256: inventory.ui_build_sha256 },
        "browser-security.json": { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, all_rejected: true },
        "tauri-ui.json": { status: "pass", launch_services: "open -na <installed-app>", rendered_window_title: "Enclavis Connect", refresh_process_id: 1234, refresh_count_before_background: 1, refresh_count_after_hidden: 1, refresh_count_after_foreground: 2, ui_build_sha256: inventory.ui_build_sha256, indicator_state: "healthy" },
        "owner-snapshots.json": { browser: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, tauri: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, recovery: { digest: "recovery" } },
        "public-transcript.json": { schema: "C0PublicTranscriptV3", all_paths_redacted: true, events: [{ surface: "browser", action: "hidden for one bounded cadence then foregrounded", outcome: { before: { status_requests: 3 }, during: { status_requests: 3 }, after: { status_requests: 4 } } }, {}, {}, {}] },
        "npx-real-browser-open.json": { status: "pass", owner: "connectd", rendered_projection: { daemon: "connectd is healthy", indicator: "healthy" } },
        "lifecycle.json": { database_owner: "connectd", daemon_kill_recovery: true, browser_quit_survives: true, tauri_quit_survives: true, preserved_projection: true },
        "cleanup.json": { state_preserved_then_removed: true, public_ui_actions_completed: true },
        "release.json": { release_status: manifest.release.status, artifact_sizes: manifest.artifact_sizes, dmg_sha256: manifest.artifacts.dmg_sha256, npm_sha256: manifest.artifacts.npm_sha256, resource_profile_sha256: manifest.artifacts.resource_profile_sha256 },
        "resource-measurement.json": { app_pid: 10, daemon_pid: 11, webkit_child_pids: [12], pids: [10, 11, 12], window_ms: 1, actual_window_ms: 1, budgets: { max_process_count: 3, max_total_rss_bytes: 3, max_cpu_percent_sum: 0, max_network_connections: 0, max_file_activity_events: 0, max_total_footprint_bytes: 3 }, before: [], after: [], per_pid_deltas: [], footprint: { samples: [], total_phys_footprint_bytes: 0 }, process_count: 0, total_rss_bytes: 0, cpu_percent_sum_sample: 0, network: { available: true, count: 0 }, file_activity: { available: true, count: 0 }, budget_pass: true, settling: { outcome: "quiescent", quiescence_ms: 5000 }, quiescence: { outcome: "accepted", streak_ms: 5000 } },
      });
      expect(() => validateBare(fixture)).not.toThrow();
      const browserPath = join(fixture.bundle, "evidence/public-browser.json"); const browser = JSON.parse(readFileSync(browserPath, "utf8"));
      browser.unavailable_rendered_projection.indicator_color = browser.rendered_projection.indicator_color; writeFileSync(browserPath, `${JSON.stringify(browser)}\n`); refreshEvidenceHash(fixture, "public-browser.json");
      expect(() => validateBare(fixture)).toThrow(/browser indicator colours/);
      browser.unavailable_rendered_projection.indicator_color = "rgb(224, 122, 122)"; writeFileSync(browserPath, `${JSON.stringify(browser)}\n`); refreshEvidenceHash(fixture, "public-browser.json");
      const ownerPath = join(fixture.bundle, "evidence/owner-snapshots.json"); const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
      delete owner.tauri.indicator_state; writeFileSync(ownerPath, `${JSON.stringify(owner)}\n`); refreshEvidenceHash(fixture, "owner-snapshots.json");
      expect(() => validateBare(fixture)).toThrow(/Tauri snapshot indicator is missing/); } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects a Tauri indicator that disagrees with the rendered Tauri snapshot", () => {
    const fixture = makePassShape();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
       const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8"));
        manifest.schema = "LiveProofV3";
      manifest.artifacts = { dmg_sha256: inventory.artifacts[0].sha256, npm_sha256: inventory.artifacts[1].sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 };
      manifest.release = { status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", c5_claim_eligible: false };
      manifest.artifact_sizes = inventory.sizes;
      manifest.idle_behavior = { schema: "C0IdleRefreshBehaviorV1", status: "pass", hidden_periodic_calls: 0, overlap_calls: 1 };
      manifest.security_negative = { missing_capability: "rejected", wrong_host: "rejected", wrong_origin: "rejected", expired_ticket: "rejected", replayed_ticket: "rejected", get_status: "rejected" };
      manifest.lifecycle = Object.fromEntries(["single_owner", "recovery", "reload_preserves_state", "state_preserved", "cleanup_preserve", "cleanup_remove", "command_exit_no_second_owner", "daemon_survived_browser_quit", "daemon_survived_tauri_quit", "browser_hidden_no_periodic", "tauri_background_no_periodic"].map((key) => [key, true]));
      writeFileSync(manifestPath, JSON.stringify(manifest));
      writeEvidence(fixture, {
         "public-browser.json": { observer: "Chrome CDP", status: "pass", browser_status_owner: "connectd", rendered_projection: { indicator: "healthy", indicator_color: "rgb(136, 213, 167)" }, unavailable_rendered_projection: { indicator: "unavailable", indicator_color: "rgb(224, 122, 122)" }, rendered_text: "0 attached agents", initial_status_requests: 1, visible_cadence_baseline_status_requests: 2, before_hidden_status_requests: 3, hidden_status_requests: 3, after_foreground_status_requests: 4, exact_ui_build_sha256: inventory.ui_build_sha256 },
        "browser-security.json": { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, all_rejected: true },
        "tauri-ui.json": { status: "pass", launch_services: "open -na <installed-app>", rendered_window_title: "Enclavis Connect", refresh_process_id: 1234, refresh_count_before_background: 1, refresh_count_after_hidden: 1, refresh_count_after_foreground: 2, ui_build_sha256: inventory.ui_build_sha256, indicator_state: "unavailable" },
        "owner-snapshots.json": { browser: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, tauri: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, recovery: { digest: "recovery" } },
        "public-transcript.json": { schema: "C0PublicTranscriptV3", all_paths_redacted: true, events: [{ surface: "browser", action: "hidden for one bounded cadence then foregrounded", outcome: { before: { status_requests: 3 }, during: { status_requests: 3 }, after: { status_requests: 4 } } }, {}, {}, {}] },
        "npx-real-browser-open.json": { status: "pass", owner: "connectd", rendered_projection: { daemon: "connectd is healthy", indicator: "healthy" } },
        "lifecycle.json": { database_owner: "connectd", daemon_kill_recovery: true, browser_quit_survives: true, tauri_quit_survives: true, preserved_projection: true },
        "cleanup.json": { state_preserved_then_removed: true, public_ui_actions_completed: true },
        "release.json": { release_status: manifest.release.status, artifact_sizes: manifest.artifact_sizes, dmg_sha256: manifest.artifacts.dmg_sha256, npm_sha256: manifest.artifacts.npm_sha256, resource_profile_sha256: manifest.artifacts.resource_profile_sha256 },
        "resource-measurement.json": { app_pid: 10, daemon_pid: 11, webkit_child_pids: [12], pids: [10, 11, 12], window_ms: 1, actual_window_ms: 1, budgets: { max_process_count: 3, max_total_rss_bytes: 3, max_cpu_percent_sum: 0, max_network_connections: 0, max_file_activity_events: 0, max_total_footprint_bytes: 3 }, before: [], after: [], per_pid_deltas: [], footprint: { samples: [], total_phys_footprint_bytes: 0 }, process_count: 0, total_rss_bytes: 0, cpu_percent_sum_sample: 0, network: { available: true, count: 0 }, file_activity: { available: true, count: 0 }, budget_pass: true, settling: { outcome: "quiescent", quiescence_ms: 5000 }, quiescence: { outcome: "accepted", streak_ms: 5000 } },
      });
      expect(() => validateBare(fixture)).toThrow(/Tauri indicator disagrees with daemon status/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
 }); export { makeBlocked, makePassShape, makeValidPassShape, passMeasurementV8, passMeasurementV9, refreshEvidenceHash, syntheticSample, validateBare, validateSelected, png, writeEvidence };
