import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { runOwnedCommand } from "./bounded-io.mjs";

const root = new URL("..", import.meta.url).pathname;
const positionalRoot = process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : undefined;
const proofRoot = resolve(positionalRoot ?? join(root, "docs/live-proof"));
const requirePass = process.argv.includes("--require-pass");
const valueAfter = (flag) => { const index = process.argv.indexOf(flag); return index >= 0 ? process.argv[index + 1] : undefined; };
const selectedSet = valueAfter("--artifact-set");
const artifactRoot = valueAfter("--artifact-root") ? resolve(valueAfter("--artifact-root")) : undefined;
const explicitBundle = valueAfter("--bundle-root");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const resourceProfile = JSON.parse(readFileSync(join(root, "docs/live-proof/resource-profile-v1.json"), "utf8"));
const schemas = new Map([
  ["LiveProofV1", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v1.schema.json"), "utf8"))],
  ["LiveProofV2", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v2.schema.json"), "utf8"))],
]);
const safe = (path) => typeof path === "string" && path.length > 0 && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..") && !path.split("/").includes("");
const within = (base, path) => { const resolved = resolve(base, path); return resolved === resolve(base) || resolved.startsWith(`${resolve(base)}${sep}`); };
const inventoryDigest = (inventory) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const legacyInventoryDigest = (inventory) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, artifacts: inventory.artifacts, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const failures = [];
const bundles = [];
const fail = (message) => { throw new Error(message); };
const parse = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch (error) { fail(`invalid JSON ${relative(root, path)}: ${error.message}`); } };
const canonical = (value) => { if (Array.isArray(value)) return value.map(canonical); if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])); return value; };
const equal = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const contains = (value, predicate) => Array.isArray(value) ? value.some((entry) => contains(entry, predicate)) : value && typeof value === "object" ? Object.entries(value).some(([key, entry]) => predicate(key, entry) || contains(entry, predicate)) : false;
const indicatorForStatus = (status) => status === "healthy" ? "healthy" : "unavailable";
const currentTranscriptVersion = 3;
const transcriptVersion = (schema) => Number(schema.match(/^C0PublicTranscriptV(\d+)$/)?.[1] ?? 0);
const checkIndicator = (value, status, label, required) => { if (required && value === undefined) fail(`${label} indicator is missing`); if (value !== undefined && value !== indicatorForStatus(status)) fail(`${label} indicator disagrees with daemon status`); };
const privateValues = [...new Set([process.env.HOME, process.env.USER, process.env.LOGNAME, userInfo().username].filter(Boolean))];
const rejectPrivateData = (value, label) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (privateValues.some((privateValue) => privateValue && text.includes(privateValue)) || /(?:^|[\s"'])\/(?:Users|private\/var|var\/folders|tmp)\//.test(text)) fail(`${label} contains private account or host path data`);
};
const validateWithSchema = (manifest) => {
  const schema = schemas.get(manifest.schema);
  if (!schema) fail(`unsupported live proof schema ${manifest.schema}`);
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if (!validate(manifest)) fail(`manifest schema invalid: ${validate.errors?.map((entry) => `${entry.instancePath} ${entry.message}`).join("; ")}`);
};
const requiredEvidence = ["public-browser.json", "browser-security.json", "tauri-ui.json", "owner-snapshots.json", "public-transcript.json", "npx-real-browser-open.json", "resource-measurement.json", "lifecycle.json", "cleanup.json", "release.json"];
const readEvidence = (dir, evidence, name) => { const path = `evidence/${name}`; if (!evidence.has(path)) fail(`required evidence is not listed: ${path}`); return parse(join(dir, path)); };
const checkScreenshot = (dir, evidence, tauri) => {
  const path = tauri.screenshot_evidence;
  if (!safe(path) || !evidence.has(path)) fail("Tauri screenshot is not a listed evidence file");
  const bytes = readFileSync(join(dir, path));
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.length < 1024) fail("Tauri screenshot is not a real application screenshot");
  const width = bytes.readUInt32BE(16); const height = bytes.readUInt32BE(20);
  if (width < 200 || height < 100 || tauri.screenshot_sha256 !== fileSha(join(dir, path))) fail("Tauri screenshot digest or dimensions are not content-bound");
};
const checkBundle = async (dir, tierB) => {
  const manifestPath = join(dir, "manifest.json"); const inventoryPath = join(dir, "artifact_inventory.json");
  if (!existsSync(manifestPath) || !existsSync(inventoryPath)) fail("manifest.json and artifact_inventory.json are required");
   const manifest = parse(manifestPath); const inventory = parse(inventoryPath);
   validateWithSchema(manifest);
    const isV2 = manifest.schema === "LiveProofV2";
  if (isV2) { rejectPrivateData(manifest, "manifest"); rejectPrivateData(inventory, "artifact inventory"); }
  if (!inventory.sizes || Object.values(inventory.sizes).some((value) => typeof value === "object" ? Object.values(value).some((size) => !Number.isInteger(size) || size < 0) : !Number.isInteger(value) || value < 0)) fail("inventory sizes are missing or invalid");
  if (!Array.isArray(inventory.artifacts) || inventory.artifacts.length !== 2 || inventory.artifacts.filter((entry) => entry.relative_path.endsWith(".dmg")).length !== 1 || inventory.artifacts.filter((entry) => entry.relative_path.endsWith(".tgz")).length !== 1) fail("C0 inventory must contain exactly one DMG and one npm tarball");
  for (const artifact of inventory.artifacts) {
    if (!safe(artifact.relative_path) || !/^[0-9a-f]{64}$/.test(artifact.sha256)) fail("invalid artifact path or digest");
    if (tierB && artifactRoot && (!within(artifactRoot, artifact.relative_path) || !existsSync(join(artifactRoot, artifact.relative_path)) || fileSha(join(artifactRoot, artifact.relative_path)) !== artifact.sha256)) fail(`artifact mismatch ${artifact.relative_path}`);
  }
  if (![inventoryDigest(inventory), legacyInventoryDigest(inventory)].includes(inventory.artifact_set_sha256) || manifest.artifact_set_sha256 !== inventory.artifact_set_sha256) fail("artifact-set digest is not content-bound");
  if (manifest.artifacts && (manifest.artifacts.dmg_sha256 !== inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg"))?.sha256 || manifest.artifacts.npm_sha256 !== inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz"))?.sha256 || manifest.artifacts.daemon_sidecar_sha256 !== inventory.daemon_sidecar_sha256 || manifest.artifacts.ui_build_sha256 !== inventory.ui_build_sha256 || manifest.artifacts.resource_profile_sha256 !== inventory.resource_profile_sha256)) fail("manifest artifact digests are not inventory-bound");
  if (manifest.artifact_sizes && !equal(manifest.artifact_sizes, inventory.sizes)) fail("manifest artifact sizes are not inventory-bound");
  if (Date.parse(manifest.finished_at) < Date.parse(manifest.started_at)) fail("proof timestamps are invalid");
  const evidence = new Map();
  if (!Array.isArray(manifest.evidence_files) || manifest.evidence_files.length === 0) fail("evidence_files are required");
  for (const entry of manifest.evidence_files) { if (!safe(entry.path) || !/^[0-9a-f]{64}$/.test(entry.sha256) || evidence.has(entry.path)) fail("invalid evidence entry"); const path = join(dir, entry.path); if (!within(dir, entry.path) || !existsSync(path) || !lstatSync(path).isFile() || fileSha(path) !== entry.sha256) fail(`evidence mismatch ${entry.path}`); evidence.set(entry.path, entry); }
  const listed = new Set(["manifest.json", "artifact_inventory.json", ...evidence.keys()]);
  const walk = (base, prefix = "") => { for (const entry of readdirSync(base, { withFileTypes: true })) { const path = prefix ? `${prefix}/${entry.name}` : entry.name; if (entry.isDirectory()) walk(join(base, entry.name), path); else if (!listed.has(path)) fail(`unlisted proof file ${path}`); } };
    walk(dir);
  if (isV2) for (const entry of evidence.values()) if (!entry.path.endsWith(".png")) rejectPrivateData(parse(join(dir, entry.path)), entry.path);
  if (tierB) {
    if (manifest.milestone !== "C0-LIVE" || manifest.commit_sha !== inventory.source_commit || manifest.plan_sha256 !== fileSha(join(root, "docs/PLAN.md"))) fail("manifest is not bound to the current plan and source");
    try {
      const options = { cwd: root, stdio: ["ignore", "ignore", "ignore"], timeoutMs: 10_000, label: "live proof Git ancestry check" };
      await runOwnedCommand("git", ["cat-file", "-e", `${manifest.commit_sha}^{commit}`], options);
      await runOwnedCommand("git", ["merge-base", "--is-ancestor", manifest.commit_sha, "HEAD"], options);
    } catch { fail("manifest source commit is missing or is not an ancestor of the evidence HEAD"); }
    if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.platform !== "darwin-arm64" || !/^[0-9a-f]{40}$/.test(inventory.source_commit ?? "") || inventory.release_status !== "Developer Preview — not notarized" || inventory.signing !== "ad-hoc" || inventory.notarization !== "not_run" || !/^[0-9a-f]{64}$/.test(inventory.resource_profile_sha256 ?? "") || inventory.resource_profile_sha256 !== fileSha(join(root, "docs/live-proof/resource-profile-v1.json"))) fail("inventory release metadata or resource profile is not current and content-bound");
    if (manifest.expires_at && Date.parse(manifest.expires_at) <= Date.now()) fail("proof is expired");
  }
  if (manifest.verdict === "blocked") return "blocked";
  if (manifest.verdict !== "pass") return "fail";
  for (const name of requiredEvidence) readEvidence(dir, evidence, name);
  const browser = readEvidence(dir, evidence, "public-browser.json"); const tauri = readEvidence(dir, evidence, "tauri-ui.json"); const security = readEvidence(dir, evidence, "browser-security.json"); const owner = readEvidence(dir, evidence, "owner-snapshots.json"); const transcript = readEvidence(dir, evidence, "public-transcript.json"); const npx = readEvidence(dir, evidence, "npx-real-browser-open.json"); const measurement = readEvidence(dir, evidence, "resource-measurement.json"); const lifecycle = readEvidence(dir, evidence, "lifecycle.json"); const cleanup = readEvidence(dir, evidence, "cleanup.json"); const release = readEvidence(dir, evidence, "release.json");
  if (manifest.release.status !== release.release_status || !equal(manifest.artifact_sizes, release.artifact_sizes) || manifest.artifacts.dmg_sha256 !== release.dmg_sha256 || manifest.artifacts.npm_sha256 !== release.npm_sha256 || manifest.artifacts.resource_profile_sha256 !== release.resource_profile_sha256) fail("release evidence does not reconcile with the manifest");
  if (!equal(manifest.resource_measurement, measurement)) fail("resource measurement evidence does not reconcile with the manifest");
  if (measurement.app_pid <= 0 || measurement.daemon_pid <= 0 || !measurement.webkit_child_pids?.length || new Set(measurement.pids).size !== measurement.pids.length || ![measurement.app_pid, measurement.daemon_pid, ...measurement.webkit_child_pids].every((pid) => measurement.pids.includes(pid))) fail("resource evidence does not cover the app, connectd, and WebKit processes");
    if (measurement.actual_window_ms < measurement.window_ms) fail("idle resource window is invalid");
    if (tierB && measurement.window_ms !== resourceProfile.idle_window_ms) fail("idle resource window is not bound to the resource profile");
    if (!measurement.budgets || typeof measurement.budgets !== "object") fail("idle resource budgets are missing from the bundle");
    const measuredPids = new Set(measurement.pids);
    const beforePids = new Set(measurement.before.map((sample) => sample.pid));
    const afterPids = new Set(measurement.after.map((sample) => sample.pid));
    if (measurement.before.length !== beforePids.size || measurement.after.length !== afterPids.size || beforePids.size !== afterPids.size || beforePids.size !== measuredPids.size || [...beforePids].some((pid) => !afterPids.has(pid) || !measuredPids.has(pid))) fail("idle resource process set changed during the measured window");
    const beforeByPid = Object.fromEntries(measurement.before.map((sample) => [sample.pid, sample]));
    const afterByPid = Object.fromEntries(measurement.after.map((sample) => [sample.pid, sample]));
    for (const pid of measuredPids) if (beforeByPid[pid].process_start_identity !== afterByPid[pid].process_start_identity) fail(`idle resource process identity changed for pid ${pid}`);
    if (!Array.isArray(measurement.per_pid_deltas) || measurement.per_pid_deltas.length !== measuredPids.size || measurement.per_pid_deltas.some((delta) => !measuredPids.has(delta.pid) || delta.process_start_identity_before === null || delta.process_start_identity_after === null || delta.process_start_identity_before !== delta.process_start_identity_after || delta.disk_read_bytes_before === null || delta.disk_write_bytes_before === null || delta.disk_read_bytes_delta !== delta.disk_read_bytes_after - delta.disk_read_bytes_before || delta.disk_write_bytes_delta !== delta.disk_write_bytes_after - delta.disk_write_bytes_before)) fail("idle resource per-process deltas do not reconcile with the measured process window");
    const footprintPids = measurement.footprint.samples.map((sample) => sample.pid);
    if (footprintPids.length !== measuredPids.size || new Set(footprintPids).size !== footprintPids.length || footprintPids.some((pid) => !measuredPids.has(pid)) || measurement.footprint.total_phys_footprint_bytes !== measurement.footprint.samples.reduce((sum, sample) => sum + sample.phys_footprint_bytes, 0)) fail("idle resource footprint samples do not cover the measured process set");
    if (measurement.footprint.total_phys_footprint_bytes > measurement.budgets.max_total_footprint_bytes) fail("idle resource physical footprint is over budget");
     const independentlyComputedBudgetPass = measurement.process_count <= measurement.budgets.max_process_count && measurement.total_rss_bytes <= measurement.budgets.max_total_rss_bytes && measurement.cpu_percent_sum_sample <= measurement.budgets.max_cpu_percent_sum && measurement.network.available === true && measurement.network.count <= measurement.budgets.max_network_connections && measurement.file_activity.available === true && measurement.file_activity.count <= measurement.budgets.max_file_activity_events && measurement.footprint.total_phys_footprint_bytes <= measurement.budgets.max_total_footprint_bytes;
    if (measurement.budget_pass !== independentlyComputedBudgetPass) fail("idle resource budget verdict does not reconcile with independent validation");
    if (measurement.settling.outcome !== "quiescent" || measurement.settling.quiescence_ms !== 5000 || measurement.quiescence.outcome !== "accepted" || measurement.quiescence.streak_ms < measurement.settling.quiescence_ms) fail("idle resource quiescence evidence is incomplete");
    if (measurement.process_count !== measurement.after.length || measurement.process_count > measurement.budgets.max_process_count || measurement.total_rss_bytes > measurement.budgets.max_total_rss_bytes || measurement.cpu_percent_sum_sample > measurement.budgets.max_cpu_percent_sum || measurement.network.available !== true || measurement.network.count !== 0 || measurement.file_activity.available !== true || measurement.file_activity.count !== 0 || contains(measurement, (key, value) => key === "timed_out" && value === true)) fail("idle resource evidence is unavailable, timed out, incomplete, or over budget");
   if (browser.observer !== "Chrome CDP" || browser.status !== "pass" || browser.browser_status_owner !== "connectd" || !String(browser.rendered_text).includes("0 attached agents") || browser.initial_status_requests !== 1 || browser.visible_cadence_baseline_status_requests <= browser.initial_status_requests || browser.before_hidden_status_requests <= browser.visible_cadence_baseline_status_requests || browser.hidden_status_requests !== browser.before_hidden_status_requests || browser.after_foreground_status_requests !== browser.hidden_status_requests + 1 || tauri.status !== "pass" || tauri.launch_services !== "open -na <installed-app>" || !Number.isInteger(tauri.refresh_process_id) || tauri.refresh_process_id <= 0 || !Number.isInteger(tauri.refresh_count_before_background) || tauri.refresh_count_before_background < 1 || tauri.refresh_count_after_hidden !== tauri.refresh_count_before_background || tauri.refresh_count_after_foreground !== tauri.refresh_count_after_hidden + 1 || tauri.ui_build_sha256 !== inventory.ui_build_sha256 || browser.exact_ui_build_sha256 !== inventory.ui_build_sha256) fail("host evidence is not a rendered application observation");
   const version = transcriptVersion(transcript.schema);
    checkIndicator(browser.rendered_projection?.indicator, owner.browser.daemon_status, "browser", version >= currentTranscriptVersion);
    if (version >= currentTranscriptVersion) {
      const healthy = browser.rendered_projection;
      const unavailable = browser.unavailable_rendered_projection;
      if (healthy?.indicator !== "healthy" || !healthy.indicator_color || unavailable?.indicator !== "unavailable" || !unavailable.indicator_color || healthy.indicator_color === unavailable.indicator_color) fail("browser indicator colours do not distinguish healthy and unavailable states");
    }
    checkIndicator(tauri.indicator_state, owner.tauri.daemon_status, "Tauri", version >= currentTranscriptVersion);
    checkIndicator(owner.browser.indicator_state, owner.browser.daemon_status, "browser snapshot", version >= currentTranscriptVersion);
    checkIndicator(owner.tauri.indicator_state, owner.tauri.daemon_status, "Tauri snapshot", version >= currentTranscriptVersion);
    if (version >= currentTranscriptVersion && tauri.indicator_state !== owner.tauri.indicator_state) fail("Tauri rendered indicator does not match Tauri snapshot");
  checkScreenshot(dir, evidence, tauri);
  if (!equal(security, { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 405, replayed_ticket: 401, expired_ticket: 401, all_rejected: true })) fail("security-negative evidence is incomplete");
  if (owner.browser.digest !== browser.browser_status_snapshot_digest || owner.tauri.digest !== tauri.tauri_status_snapshot_digest || !owner.recovery?.digest) fail("owner snapshots do not reconcile with host evidence");
      if ((!tierB && !["C0PublicTranscriptV1", "C0PublicTranscriptV2", "C0PublicTranscriptV3"].includes(transcript.schema)) || (artifactRoot && version !== currentTranscriptVersion) || transcript.all_paths_redacted !== true || !Array.isArray(transcript.events) || transcript.events.length < 4 || npx.status !== "pass" || npx.owner !== "connectd" || npx.rendered_projection?.daemon !== "connectd is healthy") fail("transcript or npx evidence is incomplete");
      checkIndicator(npx.rendered_projection?.indicator, owner.browser.daemon_status, "npx browser", version >= currentTranscriptVersion);
     if (version >= 2) {
     const cadence = transcript.events.find((entry) => entry.surface === "browser" && entry.action === "hidden for one bounded cadence then foregrounded")?.outcome;
     if (!cadence || cadence.before.status_requests !== browser.before_hidden_status_requests || cadence.during.status_requests !== browser.hidden_status_requests || cadence.after.status_requests !== browser.after_foreground_status_requests) fail("public transcript status request counts do not reconcile with browser evidence");
   }
  if (lifecycle.database_owner !== "connectd" || lifecycle.daemon_kill_recovery !== true || lifecycle.browser_quit_survives !== true || lifecycle.tauri_quit_survives !== true || lifecycle.preserved_projection !== true || cleanup.state_preserved_then_removed !== true || cleanup.public_ui_actions_completed !== true) fail("lifecycle and cleanup evidence is incomplete");
   if (!tierB) return "structural";
  return artifactRoot ? "pass" : "structural";
};
const c0Root = join(proofRoot, "C0");
if (selectedSet && !/^[0-9a-f]{64}$/.test(selectedSet)) failures.push("--artifact-set must be a 64 character artifact digest");
let selectedDir = explicitBundle ? resolve(explicitBundle) : selectedSet ? join(c0Root, selectedSet) : undefined;
if (!selectedDir && requirePass) failures.push("--artifact-set or --bundle-root is required for pass acceptance");
const candidates = selectedDir ? [selectedDir] : existsSync(c0Root) ? readdirSync(c0Root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "attempts").map((entry) => join(c0Root, entry.name)).sort() : [];
if (!selectedDir && existsSync(join(c0Root, "attempts"))) for (const artifactDir of readdirSync(join(c0Root, "attempts"), { withFileTypes: true }).filter((entry) => entry.isDirectory())) for (const attemptDir of readdirSync(join(c0Root, "attempts", artifactDir.name), { withFileTypes: true }).filter((entry) => entry.isDirectory())) candidates.push(join(c0Root, "attempts", artifactDir.name, attemptDir.name));
if (!candidates.length && !failures.length) failures.push(`${proofRoot}: evidence root does not exist`);
for (const dir of candidates) {
  try {
    bundles.push({ dir, verdict: await checkBundle(dir, Boolean(selectedDir && dir === selectedDir)) });
  } catch (error) {
    failures.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
if (requirePass && bundles.filter((bundle) => bundle.verdict === "pass").length !== 1) failures.push("required C0-LIVE pass was not found for the explicitly selected artifact set and artifact root");
const counts = { pass: bundles.filter((bundle) => bundle.verdict === "pass").length, blocked: bundles.filter((bundle) => bundle.verdict === "blocked").length, structural: bundles.filter((bundle) => bundle.verdict === "structural").length, fail: bundles.filter((bundle) => !["pass", "blocked", "structural"].includes(bundle.verdict)).length + failures.length };
console.log(`LiveProof validation: pass=${counts.pass} blocked=${counts.blocked} structural=${counts.structural} fail=${counts.fail} total=${bundles.length + failures.length}`);
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
