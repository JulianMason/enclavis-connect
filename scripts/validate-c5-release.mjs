import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
if (inventory.release_status !== "Public Release: self signed, not notarized" || inventory.signing !== "self signed identity" || inventory.notarization !== "not_run") fail("C5 inventory does not state the self signed, not notarized production status");
const signer = /^identifier "com\.enclavis\.connect" and certificate leaf = H"([0-9a-f]{40})"$/.exec(inventory.designated_requirement ?? "")?.[1];
if (signer === undefined) fail("C5 inventory does not record the stable signer requirement of the app");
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
// Check the app a person actually downloads: the one inside the published DMG.
const dmgArtifact = inventory.artifacts.find((artifact) => artifact.relative_path.endsWith(".dmg"));
if (dmgArtifact === undefined) fail("C5 inventory does not name the DMG");
const mount = mkdtempSync(join(tmpdir(), "enclavis-connect-c5-validate-"));
if (spawnSync("hdiutil", ["attach", "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", mount, join(root, dmgArtifact.relative_path)], { encoding: "utf8" }).status !== 0) fail("C5 DMG could not be opened");
try {
  const published = join(mount, "Enclavis Connect.app");
  const satisfies = (path, requirement) => spawnSync("codesign", ["--verify", "--deep", "--strict", `-R=${requirement}`, path], { encoding: "utf8" }).status === 0;
  if (!satisfies(published, inventory.designated_requirement)) fail("C5 app in the DMG is not signed by the recorded stable signer");
  if (!satisfies(join(published, "Contents/MacOS/connectd"), `identifier "com.enclavis.connect.connectd" and certificate leaf = H"${signer}"`)) fail("C5 background service in the DMG is not signed by the recorded stable signer");
  let applications;
  try { applications = readlinkSync(join(mount, "Applications")); } catch { applications = undefined; }
  if (applications !== "/Applications") fail("C5 DMG has no Applications link to drag the app onto");
} finally {
  spawnSync("hdiutil", ["detach", mount, "-force"]);
  rmSync(mount, { recursive: true, force: true });
}
console.log(JSON.stringify({ status: "c5-release-validation-pass", artifact_set_sha256: inventory.artifact_set_sha256 }, null, 2));
