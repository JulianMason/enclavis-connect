import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isVersion, updateSignatureMatches } from "../packages/connect/dist/release-verification.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.mjs";
import { assertUpdateAddresses } from "./update-addresses.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const fail = (message) => { throw new Error(message); };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const digest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const readFile = (path) => {
  if (!lstatSync(path).isFile()) fail(`Expected a regular file: ${path}`);
  return readFileSync(path);
};
const readJson = (path) => parseJsonWithoutDuplicateKeys(readFile(path).toString("utf8"), path);
const inventoryPath = join(root, "artifacts/c5-release-inventory.json");
if (!existsSync(inventoryPath)) fail("C5 release inventory is absent; production packaging must complete before C5 validation");
const inventory = readJson(inventoryPath);
const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
if (head.status !== 0 || !/^[a-f0-9]{40}$/.test(inventory.source_commit) || head.stdout.trim() !== inventory.source_commit) fail("C5 source commit differs from this checkout");
if (inventory.schema !== "ReleaseArtifactInventoryV1") fail("C5 inventory schema is not ReleaseArtifactInventoryV1");
const version = readJson(join(root, "packages/connect/package.json")).version;
if (!isVersion(version) || inventory.platform !== "darwin-arm64" || inventory.release_line !== version || readJson(join(root, "packages/connect-sdk/package.json")).version !== version) fail("C5 platform or release version differs from the packages");
if (inventory.release_status !== "Public Release: self signed, not notarized" || inventory.signing !== "self signed identity" || inventory.notarization !== "not_run") fail("C5 inventory does not state the self signed, not notarized production status");
const signer = /^identifier "com\.enclavis\.connect" and certificate leaf = H"([0-9a-f]{40})"$/.exec(inventory.designated_requirement ?? "")?.[1];
if (signer === undefined) fail("C5 inventory does not record the stable signer requirement of the app");
if (!digest(inventory.artifact_set_sha256) || !digest(inventory.sbom_sha256) || !digest(inventory.provenance_sha256) || !digest(inventory.license_inventory_sha256)) fail("C5 inventory is missing content-bound publication digests");
if (inventory.updater?.status !== "signed" || !digest(inventory.updater?.artifact_sha256) || !digest(inventory.updater?.updater_sha256) || !digest(inventory.updater?.public_key_sha256) || typeof inventory.updater?.endpoint !== "string" || inventory.updater.endpoint.length < 1) fail("C5 inventory does not contain a signed updater artifact, public key binding and endpoint");
if (!process.env.ENCLAVIS_UPDATER_MANIFEST_URL || !process.env.ENCLAVIS_UPDATER_ENDPOINT) fail("C5 requires the build's ENCLAVIS_UPDATER_MANIFEST_URL and ENCLAVIS_UPDATER_ENDPOINT");
if (process.env.ENCLAVIS_UPDATER_MANIFEST_URL !== inventory.updater.manifest_url) fail("C5 manifest URL differs from ENCLAVIS_UPDATER_MANIFEST_URL");
if (process.env.ENCLAVIS_UPDATER_ENDPOINT !== inventory.updater.endpoint) fail("C5 updater endpoint differs from ENCLAVIS_UPDATER_ENDPOINT");
assertUpdateAddresses(inventory.updater.manifest_url, inventory.updater.endpoint);
if (inventory.update_policy?.path !== "docs/release/update-policy.json" || !digest(inventory.update_policy?.sha256) || sha256(readFile(join(root, inventory.update_policy.path))) !== inventory.update_policy.sha256) fail("C5 inventory does not bind the updater/install/rollback policy");
for (const [label, binding, path] of [["compatibility matrix", inventory.compatibility_matrix, "docs/release/compatibility-matrix.json"], ["telemetry defaults", inventory.telemetry_defaults, "docs/release/telemetry-defaults.json"]]) {
  if (binding?.path !== path || !digest(binding.sha256) || sha256(readFile(join(root, path))) !== binding.sha256) fail(`C5 inventory does not bind the ${label}`);
}
const inventoryWithoutDigest = { ...inventory };
delete inventoryWithoutDigest.artifact_set_sha256;
if (inventory.artifact_set_sha256 !== sha256(JSON.stringify(inventoryWithoutDigest))) fail("C5 artifact-set digest does not match the exact inventory bytes");

const checked = (path, expected) => {
  const bytes = readFile(join(root, path));
  if (!digest(expected) || sha256(bytes) !== expected) fail(`C5 publication digest mismatch: ${path}`);
  return bytes;
};
const dmgPath = `artifacts/Enclavis-Connect-${version}-macos-arm64.dmg`;
const npmPath = `artifacts/enclavis-connect-${version}.tgz`;
const sdkPath = `artifacts/enclavis-connect-sdk-${version}.tgz`;
if (!Array.isArray(inventory.artifacts) || inventory.artifacts.length !== 2) fail("C5 inventory must name exactly the DMG and npm artifacts");
const dmg = inventory.artifacts.find(item => item.relative_path === dmgPath);
const npm = inventory.artifacts.find(item => item.relative_path === npmPath);
const sdk = inventory.sdk_package;
if (!dmg || !npm || sdk?.relative_path !== sdkPath) fail("C5 inventory must name the release DMG, CLI and SDK tarballs");
const dmgBytes = checked(dmgPath, dmg.sha256);
checked(npmPath, npm.sha256);
if (checked(sdkPath, sdk.sha256).length !== sdk.bytes || !sdk.bytes) fail("C5 SDK tarball size does not match the inventory");
checked("artifacts/sbom.json", inventory.sbom_sha256);
checked("docs/source/tauri-rust-license-inventory.json", inventory.license_inventory_sha256);
const provenance = parseJsonWithoutDuplicateKeys(checked("artifacts/release-provenance.json", inventory.provenance_sha256).toString("utf8"), "C5 provenance");
const inputs = provenance.artifact_inputs;
if (provenance.schema !== "ConnectReleaseProvenanceV1" || provenance.source_commit !== inventory.source_commit || !digest(inputs?.app_sha256)
    || inputs.dmg_sha256 !== dmg.sha256 || inputs.npm_sha256 !== npm.sha256 || inputs.updater_sha256 !== inventory.updater.updater_sha256
    || provenance.updater?.endpoint !== inventory.updater.endpoint || provenance.updater?.manifest_url !== inventory.updater.manifest_url) fail("C5 provenance names a different release");

const latest = readJson(join(root, "artifacts/latest.json"));
const latestPlatform = latest.platforms?.["darwin-aarch64"];
const publicKey = process.env.ENCLAVIS_UPDATER_PUBLIC_KEY;
if (!publicKey || sha256(publicKey) !== inventory.updater.public_key_sha256 || latest.public_key !== publicKey) fail("C5 requires the build's ENCLAVIS_UPDATER_PUBLIC_KEY");
if (latest.schema !== "ConnectUpdaterManifestV1" || latest.version !== version || latestPlatform?.url !== inventory.updater.endpoint
    || latestPlatform.artifact_sha256 !== dmg.sha256 || inventory.updater.artifact_sha256 !== dmg.sha256
    || inventory.updater.relative_path !== `${dmgPath}.sig`) fail("published updater manifest is not bound to the C5 DMG");
const signature = checked(`${dmgPath}.sig`, inventory.updater.updater_sha256).toString("utf8").trim();
if (signature !== latestPlatform.signature || !updateSignatureMatches(publicKey, signature, createHash("blake2b512").update(dmgBytes).digest())) fail("C5 updater signature does not verify for the published DMG");
const compatibility = readJson(join(root, "docs/release/compatibility-matrix.json"));
if (compatibility.schema !== "ConnectReleaseCompatibilityMatrixV1" || compatibility.support_policy?.supported_architectures?.join(",") !== "arm64") fail("release compatibility matrix is absent or malformed");
const telemetry = readJson(join(root, "docs/release/telemetry-defaults.json"));
if (telemetry.schema !== "ConnectTelemetryDefaultsV1" || telemetry.default_enabled !== false || telemetry.collection !== "none") fail("telemetry default policy is not disabled");

// Match release-preview-macos.mjs fileHash, including every signed resource and directory name.
const appHash = (path) => {
  const stat = lstatSync(path);
  if (stat.isFile()) return sha256(readFileSync(path));
  if (!stat.isDirectory()) fail(`Unexpected app entry: ${path}`);
  return sha256(readdirSync(path).sort().map(name => `${name}\0${appHash(join(path, name))}`).join("\0"));
};
const local = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
if (!lstatSync(local).isDirectory() || appHash(local) !== inputs.app_sha256) fail("C5 local app differs from the signed build in provenance");
const mount = mkdtempSync(join(tmpdir(), "enclavis-connect-c5-validate-"));
let attached = false;
try {
  attached = spawnSync("hdiutil", ["attach", "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", mount, join(root, dmgPath)], { encoding: "utf8" }).status === 0;
  if (!attached) fail("C5 DMG could not be opened");
  const published = join(mount, "Enclavis Connect.app");
  if (!lstatSync(published).isDirectory() || appHash(published) !== inputs.app_sha256) fail("C5 app in the DMG differs from the local signed app");
  const sidecar = join(published, "Contents/MacOS/connectd");
  const desktop = join(published, "Contents/MacOS/enclavis-connect-desktop");
  const runner = join(published, "Contents/Resources/resources/connectd-runner");
  if (sha256(readFile(desktop)) !== inventory.app_executable_sha256 || sha256(readFile(sidecar)) !== inventory.daemon_sidecar_sha256) fail("C5 mounted executables differ from inventory");
  for (const path of [desktop, sidecar, runner, ...["connect", "enclavis-connect"].map(name => join(published, "Contents/Resources/bin", name))]) {
    const stat = lstatSync(path);
    if (!stat.isFile() || !(stat.mode & 0o100)) fail(`C5 app is missing an executable: ${path}`);
  }
  const satisfies = (path, requirement) => spawnSync("codesign", ["--verify", "--deep", "--strict", `-R=${requirement}`, path], { encoding: "utf8" }).status === 0;
  if (!satisfies(published, inventory.designated_requirement)) fail("C5 app in the DMG is not signed by the recorded stable signer");
  if (!satisfies(sidecar, `identifier "com.enclavis.connect.connectd" and certificate leaf = H"${signer}"`)) fail("C5 background service in the DMG is not signed by the recorded stable signer");
  if (!satisfies(runner, `identifier "com.enclavis.connect.runner" and certificate leaf = H"${signer}"`)) fail("C5 runner in the DMG is not signed by the recorded stable signer");
  let applications;
  try { applications = readlinkSync(join(mount, "Applications")); } catch { applications = undefined; }
  if (applications !== "/Applications") fail("C5 DMG has no Applications link to drag the app onto");
} finally {
  if (attached && spawnSync("hdiutil", ["detach", mount, "-force"]).status !== 0) fail("C5 DMG could not be detached");
  if (existsSync(mount)) rmdirSync(mount);
}
console.log(JSON.stringify({ status: "c5-release-validation-pass", artifact_set_sha256: inventory.artifact_set_sha256 }, null, 2));
