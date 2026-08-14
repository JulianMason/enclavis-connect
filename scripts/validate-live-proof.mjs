import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative, resolve, sep } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const proofRoot = resolve(process.argv[2] ?? join(root, "docs/live-proof"));
const requirePass = process.argv.includes("--require-pass");
const selectedSet = process.argv[process.argv.indexOf("--artifact-set") + 1];
const artifactRoot = process.argv.includes("--artifact-root") ? resolve(process.argv[process.argv.indexOf("--artifact-root") + 1]) : undefined;
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const resourceProfile = JSON.parse(readFileSync(join(root, "docs/live-proof/resource-profile-v1.json"), "utf8"));
const safe = (path) => typeof path === "string" && path.length > 0 && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..") && !path.split("/").includes("");
const within = (base, path) => { const resolved = resolve(base, path); return resolved === resolve(base) || resolved.startsWith(`${resolve(base)}${sep}`); };
const inventoryDigest = (inventory) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, artifacts: inventory.artifacts, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const failures = [];
const bundles = [];
const fail = (message) => { throw new Error(message); };
const checkBundle = (dir) => {
  const manifestPath = join(dir, "manifest.json");
  const inventoryPath = join(dir, "artifact_inventory.json");
  if (!existsSync(manifestPath) || !existsSync(inventoryPath)) fail("manifest.json and artifact_inventory.json are required");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
  if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.platform !== "darwin-arm64" || !/^[0-9a-f]{40}$/.test(inventory.source_commit ?? "")) fail("inventory is not ReleaseArtifactInventoryV3");
  if (!inventory.sizes || Object.values(inventory.sizes).some((value) => typeof value === "object" ? Object.values(value).some((size) => !Number.isInteger(size) || size < 0) : !Number.isInteger(value) || value < 0)) fail("inventory sizes are missing or invalid");
  if (!Array.isArray(inventory.artifacts) || inventory.artifacts.length !== 2 || inventory.artifacts.filter((entry) => entry.relative_path.endsWith(".dmg")).length !== 1 || inventory.artifacts.filter((entry) => entry.relative_path.endsWith(".tgz")).length !== 1) fail("C0 inventory must contain exactly one DMG and one npm tarball");
  for (const artifact of inventory.artifacts) { if (!safe(artifact.relative_path) || !/^[0-9a-f]{64}$/.test(artifact.sha256)) fail("invalid artifact path or digest"); if (artifactRoot && (!within(artifactRoot, artifact.relative_path) || !existsSync(join(artifactRoot, artifact.relative_path)) || fileSha(join(artifactRoot, artifact.relative_path)) !== artifact.sha256)) fail(`artifact mismatch ${artifact.relative_path}`); }
  if (inventory.artifact_set_sha256 !== inventoryDigest(inventory) || manifest.artifact_set_sha256 !== inventory.artifact_set_sha256) fail("artifact-set digest is not content-bound");
  if (manifest.schema !== "LiveProofV1" || manifest.milestone !== "C0-LIVE" || manifest.commit_sha !== inventory.source_commit || !/^[0-9a-f]{64}$/.test(manifest.plan_sha256 ?? "")) fail("manifest is not bound to C0 source and plan");
  if (!/^[0-9a-f]{40}$/.test(manifest.commit_sha) || execFileSync("git", ["cat-file", "-e", `${manifest.commit_sha}^{commit}`], { cwd: root, stdio: "ignore" }) === undefined) { /* cat-file either exits or throws */ }
  if (Date.parse(manifest.expires_at) <= Date.now()) fail("proof is expired");
  const evidence = new Map();
  if (!Array.isArray(manifest.evidence_files) || manifest.evidence_files.length === 0) fail("evidence_files are required");
  for (const entry of manifest.evidence_files) { if (!safe(entry.path) || !/^[0-9a-f]{64}$/.test(entry.sha256) || evidence.has(entry.path)) fail("invalid evidence entry"); const path = join(dir, entry.path); if (!within(dir, entry.path) || !existsSync(path) || !lstatSync(path).isFile() || fileSha(path) !== entry.sha256) fail(`evidence mismatch ${entry.path}`); evidence.set(entry.path, entry); }
  const listed = new Set(["manifest.json", "artifact_inventory.json", ...evidence.keys()]);
  const walk = (base, prefix = "") => { for (const entry of readdirSync(base, { withFileTypes: true })) { const path = prefix ? `${prefix}/${entry.name}` : entry.name; if (entry.isDirectory()) walk(join(base, entry.name), path); else if (!listed.has(path)) fail(`unlisted proof file ${path}`); } };
  walk(dir);
  if (manifest.verdict === "blocked") { if (!Array.isArray(manifest.blockers) || manifest.blockers.length === 0 || !Array.isArray(manifest.executed_attempts) || !Array.isArray(manifest.unexecuted_requirements)) fail("blocked proof must state blockers and unexecuted requirements"); return "blocked"; }
  if (manifest.verdict !== "pass" && manifest.verdict !== "fail") fail("invalid proof verdict");
  if (manifest.verdict !== "pass") return "fail";
  if (manifest.release?.status !== "Developer Preview — not notarized" || manifest.release.signing !== "ad-hoc" || manifest.release.notarization !== "not_run" || manifest.release.c5_claim_eligible !== false) fail("C0 preview release status is not honestly recorded");
  const hosts = manifest.host_adapters;
  if (!hosts?.browser || !hosts?.tauri || hosts.browser.status !== "pass" || hosts.tauri.status !== "pass" || hosts.browser.database_owner !== "connectd" || hosts.tauri.database_owner !== "connectd" || hosts.browser.ui_build_sha256 !== inventory.ui_build_sha256 || hosts.tauri.ui_build_sha256 !== inventory.ui_build_sha256) fail("browser/Tauri host observations are incomplete or split");
  const negative = manifest.security_negative;
  if (!negative || Object.values(negative).some((value) => value !== "rejected")) fail("browser security-negative proof is incomplete");
  const life = manifest.lifecycle;
  if (!life || life.single_owner !== true || life.recovery === false || life.reload_preserves_state !== true || life.cleanup_preserve !== true || life.cleanup_remove !== true || life.command_exit_no_second_owner !== true) fail("lifecycle proof is incomplete");
  if (manifest.artifacts?.dmg_sha256 !== inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg"))?.sha256 || manifest.artifacts?.npm_sha256 !== inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz"))?.sha256 || manifest.artifacts?.daemon_sidecar_sha256 !== inventory.daemon_sidecar_sha256 || manifest.artifacts?.ui_build_sha256 !== inventory.ui_build_sha256) fail("manifest artifact digests are not inventory-bound");
  if (JSON.stringify(manifest.artifact_sizes) !== JSON.stringify(inventory.sizes)) fail("manifest artifact sizes are not inventory-bound");
  const measurement = manifest.resource_measurement;
  const budgets = resourceProfile.budgets;
  if (!measurement?.budget_pass || measurement.window_ms !== resourceProfile.idle_window_ms || measurement.process_count > budgets.max_process_count || measurement.total_rss_bytes > budgets.max_total_rss_bytes || measurement.cpu_percent_sum_sample > budgets.max_cpu_percent_sum || (measurement.footprint?.available && measurement.footprint.total_phys_footprint_bytes > budgets.max_total_footprint_bytes) || measurement.network?.count !== 0 || (measurement.file_activity?.available && measurement.file_activity.count !== 0)) fail("idle resource measurement is missing or violates the C0 budget");
  if (manifest.idle_behavior?.status !== "pass" || manifest.idle_behavior.hidden_periodic_calls !== 0 || manifest.idle_behavior.overlap_calls !== 1) fail("shared UI hidden/foreground idle behavior proof is missing");
  return "pass";
};
if (!existsSync(proofRoot)) failures.push(`${proofRoot}: evidence root does not exist`);
else for (const milestone of readdirSync(proofRoot, { withFileTypes: true })) if (milestone.isDirectory()) for (const artifact of readdirSync(join(proofRoot, milestone.name), { withFileTypes: true })) if (artifact.isDirectory()) { const dir = join(proofRoot, milestone.name, artifact.name); try { const verdict = checkBundle(dir); bundles.push({ dir, verdict }); } catch (error) { failures.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`); } }
if (requirePass && (!selectedSet || !artifactRoot || bundles.filter((bundle) => bundle.verdict === "pass" && bundle.dir.endsWith(selectedSet)).length !== 1)) failures.push("required C0-LIVE pass was not found for the selected artifact set");
const counts = { pass: bundles.filter((bundle) => bundle.verdict === "pass").length, blocked: bundles.filter((bundle) => bundle.verdict === "blocked").length, fail: bundles.filter((bundle) => bundle.verdict === "fail").length + failures.length };
console.log(`LiveProofV1 validation: pass=${counts.pass} blocked=${counts.blocked} fail=${counts.fail}`);
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
