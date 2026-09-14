import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const fail = (message) => { throw new Error(message); };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const digest = (value) => /^[0-9a-f]{64}$/.test(value ?? "");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const inventoryPath = join(root, "artifacts/c5-release-inventory.json");
if (!existsSync(inventoryPath)) fail("C5 release inventory is absent; production packaging must complete before C5 validation");
const inventory = readJson(inventoryPath);
if (inventory.schema !== "ReleaseArtifactInventoryV1") fail("C5 inventory schema is not ReleaseArtifactInventoryV1");
if (inventory.release_status !== "Public Release — signed and notarized" || inventory.signing !== "Developer ID Application" || inventory.notarization !== "stapled") fail("C5 inventory does not prove the required signed/notarized production status");
if (!digest(inventory.artifact_set_sha256) || !digest(inventory.sbom_sha256) || !digest(inventory.provenance_sha256) || !digest(inventory.license_inventory_sha256)) fail("C5 inventory is missing content-bound publication digests");
if (inventory.updater?.status !== "signed" || !digest(inventory.updater?.artifact_sha256) || !digest(inventory.updater?.updater_sha256) || !digest(inventory.updater?.public_key_sha256) || typeof inventory.updater?.endpoint !== "string" || inventory.updater.endpoint.length < 1) fail("C5 inventory does not contain a signed updater artifact, public key binding and endpoint");
if (inventory.update_policy?.path !== "docs/release/update-policy.json" || !digest(inventory.update_policy?.sha256) || sha256(readFileSync(join(root, inventory.update_policy.path))) !== inventory.update_policy.sha256) fail("C5 inventory does not bind the updater/install/rollback policy");
for (const [label, binding] of [["compatibility matrix", inventory.compatibility_matrix], ["telemetry defaults", inventory.telemetry_defaults]]) {
  if (binding?.path === undefined || !digest(binding.sha256) || !existsSync(join(root, binding.path)) || sha256(readFileSync(join(root, binding.path))) !== binding.sha256) fail(`C5 inventory does not bind the ${label}`);
}
if (!Array.isArray(inventory.artifacts) || inventory.artifacts.length < 2) fail("C5 inventory does not name the DMG and npm artifacts");
const inventoryWithoutDigest = { ...inventory };
delete inventoryWithoutDigest.artifact_set_sha256;
if (inventory.artifact_set_sha256 !== sha256(JSON.stringify(inventoryWithoutDigest))) fail("C5 artifact-set digest does not match the exact inventory bytes");
for (const artifact of inventory.artifacts) {
  const path = join(root, artifact.relative_path);
  if (!existsSync(path) || !digest(artifact.sha256) || sha256(readFileSync(path)) !== artifact.sha256) fail(`C5 artifact is missing or digest-mismatched: ${artifact.relative_path}`);
}
for (const [field, relativePath, expected] of [["sbom_sha256", "artifacts/sbom.json", inventory.sbom_sha256], ["provenance_sha256", "artifacts/release-provenance.json", inventory.provenance_sha256], ["license_inventory_sha256", "docs/source/tauri-rust-license-inventory.json", inventory.license_inventory_sha256], ["updater_sha256", inventory.updater?.relative_path, inventory.updater?.updater_sha256]]) {
  if (!relativePath) fail(`C5 inventory does not name ${field}`);
  const path = join(root, relativePath);
  if (!existsSync(path) || sha256(readFileSync(path)) !== expected) fail(`C5 ${field} is not bound to its exact publication bytes`);
}
const latest = readJson(join(root, "artifacts/latest.json"));
const latestPlatform = latest.platforms?.["darwin-aarch64"];
if (latest.schema !== "ConnectUpdaterManifestV1" || latest.version !== inventory.release_line || latest.public_key === undefined || sha256(latest.public_key) !== inventory.updater.public_key_sha256 || latestPlatform?.url !== inventory.updater.endpoint || latestPlatform?.artifact_sha256 !== inventory.updater.artifact_sha256) fail("published updater manifest is not bound to the C5 updater inventory");
const compatibility = readJson(join(root, "docs/release/compatibility-matrix.json"));
if (compatibility.schema !== "ConnectReleaseCompatibilityMatrixV1" || compatibility.support_policy?.supported_architectures?.join(",") !== "arm64") fail("release compatibility matrix is absent or malformed");
const telemetry = readJson(join(root, "docs/release/telemetry-defaults.json"));
if (telemetry.schema !== "ConnectTelemetryDefaultsV1" || telemetry.default_enabled !== false || telemetry.collection !== "none") fail("telemetry default policy is not disabled");
const regressions = readJson(join(root, "artifacts/inherited-regression-manifest.json"));
if (regressions.schema !== "InheritedRegressionManifestV1" || regressions.current_artifact_set_sha256 !== inventory.artifact_set_sha256) fail("inherited-regression manifest is not bound to the C5 artifact set");
if (regressions.coverage?.status !== "complete" || (regressions.coverage?.missing_historical_milestones ?? []).length !== 0) fail("inherited-regression manifest is incomplete; every included historical milestone must have an accepted bundle before C5 publication");
const allowedTransitions = new Set(["C0_ad_hoc_to_C5_Developer_ID", "C2_NoToolkitPolicyContextV1_to_C3_ToolkitPolicyContextV1", "C2_sdk_surface_to_final_additive_exports"]);
if (!Array.isArray(regressions.transitions) || regressions.transitions.some((entry) => !allowedTransitions.has(entry.transition))) fail("inherited-regression manifest contains an unknown transition discriminator");
const ids = new Set(regressions.assertions?.map((entry) => entry.assertion_id));
if (ids.size !== (regressions.assertions?.length ?? 0) || regressions.assertions?.some((entry) => entry.mapping !== "current_artifact_rerun" || entry.current_artifact_set_sha256 !== inventory.artifact_set_sha256)) fail("inherited-regression assertions are duplicated or not mapped to the current artifact");
const signatureProbe = spawnSync("codesign", ["-dv", "--verbose=4", join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app")], { encoding: "utf8" });
const signatureText = `${signatureProbe.stdout ?? ""}\n${signatureProbe.stderr ?? ""}`;
if (signatureProbe.status !== 0 || !/Authority=Developer ID Application:/.test(signatureText)) fail("C5 app does not carry a Developer ID Application signature");
console.log(JSON.stringify({ status: "c5-release-validation-pass", artifact_set_sha256: inventory.artifact_set_sha256, assertion_count: regressions.assertions.length }, null, 2));
