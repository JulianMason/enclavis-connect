import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
process.env.ENCLAVIS_FIXTURE_IMPORT = "1";
const { makeBlocked, makePassShape, png, refreshEvidenceHash, validateBare, validateSelected, writeEvidence } = await import("./live-proof.test");

const root = new URL("../..", import.meta.url).pathname;
const profile = JSON.parse(readFileSync(join(root, "docs/live-proof/resource-profile-v1.json"), "utf8"));
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const inventoryDigest = (inventory: Record<string, any>) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const writeArtifacts = (fixture: { temp: string }) => {
  mkdirSync(join(fixture.temp, "artifacts"), { recursive: true });
  writeFileSync(join(fixture.temp, "artifacts/preview.dmg"), "dmg");
  writeFileSync(join(fixture.temp, "artifacts/preview.tgz"), "npm");
};
const makeRichPass = () => { const fixture = makePassShape(); const inventory = JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8")); writeEvidence(fixture, { "public-browser.json": { observer: "Chrome CDP", status: "pass", browser_status_owner: "connectd", rendered_projection: { indicator: "healthy", indicator_color: "rgb(136, 213, 167)" }, unavailable_rendered_projection: { indicator: "unavailable", indicator_color: "rgb(224, 122, 122)", connections: "Unavailable while connectd is stopped", catalogue: "Unavailable while connectd is stopped", agents: "Unavailable while connectd is stopped" }, rendered_text: "0 attached agents", initial_status_requests: 1, visible_cadence_baseline_status_requests: 2, before_hidden_status_requests: 3, hidden_status_requests: 3, after_foreground_status_requests: 4 }, "browser-security.json": { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 405, replayed_ticket: 401, expired_ticket: 401, never_issued_capability: 401, all_rejected: true }, "tauri-ui.json": { status: "pass", launch_services: "open -na <installed-app>", rendered_window_title: "Enclavis Connect", refresh_process_id: 1234, refresh_count_before_background: 1, refresh_count_after_hidden: 1, refresh_count_after_foreground: 2, indicator_state: "healthy" }, "owner-snapshots.json": { browser: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, tauri: { digest: "", daemon_status: "healthy", indicator_state: "healthy" }, recovery: { digest: "recovery" } }, "public-transcript.json": { schema: "C0PublicTranscriptV3", all_paths_redacted: true, events: [{ surface: "browser", action: "hidden for one bounded cadence then foregrounded", outcome: { before: { status_requests: 3 }, during: { status_requests: 3 }, after: { status_requests: 4 } } }, {}, {}, {}] }, "npx-real-browser-open.json": { status: "pass", owner: "connectd", rendered_projection: { daemon: "connectd is healthy", indicator: "healthy" } }, "lifecycle.json": { database_owner: "connectd", daemon_kill_recovery: true, browser_quit_survives: true, tauri_quit_survives: true, preserved_projection: true }, "cleanup.json": { state_preserved_then_removed: true, public_ui_actions_completed: true }, "release.json": { release_status: "Developer Preview — not notarized", artifact_sizes: inventory.sizes, dmg_sha256: inventory.artifacts[0].sha256, npm_sha256: inventory.artifacts[1].sha256, resource_profile_sha256: inventory.resource_profile_sha256 } }); return fixture; };
describe("C0-LIVE negative evidence validation", () => {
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
export { makeRichPass, validateSelected };
