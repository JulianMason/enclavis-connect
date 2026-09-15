import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { digestUiFiles, uiFiles } from "./ui-build-digest.mjs";
import { assertCleanTrackedTree } from "./release-source.mjs";
import { currentResourceProfilePath } from "./resource-profile.mjs";

const root = new URL("..", import.meta.url).pathname;
const packageManifest = JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8"));
const sdkPackageManifest = JSON.parse(readFileSync(join(root, "packages/connect-sdk/package.json"), "utf8"));
const version = packageManifest.version;
const app = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
const appSidecar = join(app, "Contents/MacOS/connectd");
const dmg = join(root, `apps/desktop/src-tauri/target/release/bundle/dmg/Enclavis Connect_${version}_aarch64.dmg`);
const artifacts = join(root, "artifacts");
const npm = join(artifacts, `enclavis-connect-${version}.tgz`);
const sdk = join(artifacts, `enclavis-connect-sdk-${sdkPackageManifest.version}.tgz`);
const checksums = join(artifacts, "checksums-sha256.txt");
const provenance = join(artifacts, "release-provenance.json");
const canonicalSidecar = join(artifacts, "connectd-macos-arm64");
const canonicalConductorRuntime = join(artifacts, "conductor-runtime.cjs");
const canonicalConductorManifest = join(artifacts, "conductor-runtime-manifest.json");
const canonicalBuildIdentity = join(artifacts, "runtime-build-identity.json");
const resourceProfilePath = currentResourceProfilePath;
const releaseMode = process.env.ENCLAVIS_RELEASE_MODE ?? "preview";
if (releaseMode !== "preview" && releaseMode !== "production") throw new Error(`unsupported release mode ${releaseMode}; use preview or production`);
const production = releaseMode === "production";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => { const stat = lstatSync(path); if (stat.isFile()) return hash(readFileSync(path)); if (!stat.isDirectory()) throw new Error(`cannot hash non-file artifact ${path}`); return hash(readdirSync(path).sort().map((name) => `${name}\0${fileHash(join(path, name))}`).join("\0")); };
const fileSize = (path) => { const stat = lstatSync(path); if (stat.isFile()) return stat.size; if (!stat.isDirectory()) throw new Error(`cannot size non-file artifact ${path}`); return readdirSync(path).reduce((sum, name) => sum + fileSize(join(path, name)), 0); };
const regularFiles = (directory, prefix = "") => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => { const path = join(directory, entry.name); const relativePath = prefix ? join(prefix, entry.name) : entry.name; return entry.isDirectory() ? regularFiles(path, relativePath) : entry.isFile() ? [{ path, relativePath }] : []; });
const countMatches = (value, pattern) => [...value.matchAll(pattern)].length;
const assertPrivatePathsAbsent = () => {
  const homeBytes = Buffer.from(homedir());
  const homeRule = "exact os.homedir() bytes";
  const shapedRule = "private cargo or rustup path";
  const findings = [];
  for (const { path, relativePath } of regularFiles(app)) {
    const bytes = readFileSync(path);
    const latin1 = bytes.toString("latin1");
    const homeCount = homeBytes.length === 0 ? 0 : countMatches(latin1, new RegExp(homedir().replace(/[.*+?^${}()|[\\]\\]/g, "\\$&"), "g"));
    if (homeCount) findings.push(`${relativePath}: ${homeRule} (matches=${homeCount})`);
    const shapedCount = countMatches(latin1, /(?:Users|home)\/[^/]+\/\.(?:cargo|rustup)\//g);
    if (shapedCount) findings.push(`${relativePath}: ${shapedRule} (matches=${shapedCount})`);
  }
  if (findings.length) throw new Error(`preview app contains private build paths:\n${findings.join("\n")}`);
};
const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...(options.env ?? {}) } });
const verifyFreshInstall = () => {
  const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-release-install-"));
  try {
    execFileSync("npm", ["install", "--ignore-scripts", "--prefix", staging, npm], { cwd: root, stdio: "inherit" });
    const installedRoot = join(staging, "node_modules", "enclavis-connect");
    const installedCli = join(staging, "node_modules", ".bin", "enclavis-connect");
    const installedRuntime = join(installedRoot, "dist", "runtime");
    const installedSidecar = join(installedRuntime, "connectd-macos-arm64");
    if (!existsSync(installedCli) || !existsSync(installedSidecar) || !existsSync(join(installedRuntime, "conductor-runtime.cjs")) || !existsSync(join(installedRuntime, "conductor-runtime-manifest.json"))) throw new Error("fresh npm release install is missing executable CLI or packaged runtime assets");
  } finally { rmSync(staging, { recursive: true, force: true }); }
};
const assertReleaseSourceContract = () => {
  const expectedVersion = version;
  if (sdkPackageManifest.version !== expectedVersion) throw new Error("Connect and SDK release versions must match");
  const versionAuthorities = [
    join(root, "package.json"),
    join(root, "packages/connect/package.json"),
    join(root, "apps/daemon/package.json"),
    join(root, "apps/desktop/package.json"),
    join(root, "apps/desktop/src-tauri/tauri.conf.json"),
    join(root, "docs/release/compatibility-matrix.json"),
  ];
  for (const path of versionAuthorities) {
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    if (manifest.version !== undefined && manifest.version !== expectedVersion) throw new Error(`release version mismatch in ${path}`);
    if (manifest.release_line !== undefined && manifest.release_line !== expectedVersion) throw new Error(`release line mismatch in ${path}`);
  }
  for (const field of ["repository", "homepage", "bugs", "publishConfig"]) {
    if (packageManifest[field] === undefined) throw new Error(`npm package is missing public metadata: ${field}`);
  }
  if (packageManifest.publishConfig.access !== "public") throw new Error("npm package publishConfig must allow public publication");
};
const digestInventory = (inventory) => hash(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, sdk_package: inventory.sdk_package, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, conductor_runtime_sha256: inventory.conductor_runtime_sha256, conductor_manifest_sha256: inventory.conductor_manifest_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const prepareProductionConfig = () => {
  const required = ["ENCLAVIS_DEVELOPER_IDENTITY", "ENCLAVIS_NOTARY_PROFILE", "ENCLAVIS_UPDATER_PRIVATE_KEY", "ENCLAVIS_UPDATER_PUBLIC_KEY", "ENCLAVIS_UPDATER_ENDPOINT"];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`production release is fail-closed until real publication inputs are supplied: ${missing.join(", ")}`);
  if (!existsSync(process.env.ENCLAVIS_UPDATER_PRIVATE_KEY)) throw new Error("production release updater private-key path does not exist");
  const configuration = JSON.parse(readFileSync(join(root, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
  configuration.bundle.macOS.signingIdentity = process.env.ENCLAVIS_DEVELOPER_IDENTITY;
  configuration.bundle.createUpdaterArtifacts = false;
  const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-c5-tauri-"));
  const configurationPath = join(directory, "tauri.conf.json");
  writeFileSync(configurationPath, `${JSON.stringify(configuration, null, 2)}\n`, { mode: 0o600 });
  process.env.ENCLAVIS_TAURI_CONFIG = configurationPath;
};
if (production) prepareProductionConfig();
if (execFileSync(process.execPath, ["--version"], { encoding: "utf8" }).trim() !== "v24.19.0") throw new Error("C0 preview packaging requires the pinned Node v24.19.0 executable");
assertReleaseSourceContract();
assertCleanTrackedTree(root, "before generation");
rmSync(npm, { force: true });
rmSync(sdk, { force: true });
for (const stalePreviewArtifact of [checksums, provenance, join(artifacts, "preview-release-status.json"), join(artifacts, "release-inventory.json")]) rmSync(stalePreviewArtifact, { force: true });
if (production) rmSync(join(artifacts, "c5-release-inventory.json"), { force: true });
mkdirSync(artifacts, { recursive: true });
run("pnpm", ["run", "generate:artifacts"]);
assertCleanTrackedTree(root, "after generation");
run("pnpm", ["run", "package:daemon"]);
assertCleanTrackedTree(root, "after daemon compilation");
run("pnpm", ["--filter", "@enclavis/connect-sdk", "pack", "--pack-destination", "artifacts"]);
if (!existsSync(sdk)) throw new Error("SDK preview tarball was not produced from the current release source");
const packagedBuildIdentity = JSON.parse(readFileSync(canonicalBuildIdentity, "utf8"));
if (packagedBuildIdentity.schema !== "EnclavisBuildIdentityV1" || !/^[0-9a-f]{40}$/.test(packagedBuildIdentity.source_commit ?? "") || !/^[0-9a-f]{64}$/.test(packagedBuildIdentity.executable_digest ?? "")) throw new Error("packaged runtime build identity is incomplete");
run("pnpm", ["--filter", "@enclavis/desktop", "build"]);
assertCleanTrackedTree(root, "after desktop compilation");
assertReleaseSourceContract();
assertCleanTrackedTree(root, "after release compilation");
if (!existsSync(appSidecar) || !existsSync(dmg)) throw new Error("Tauri preview build did not produce both the app sidecar and DMG");
assertPrivatePathsAbsent();
if (production) {
  run("codesign", ["--deep", "--force", "--options", "runtime", "--timestamp", "--entitlements", join(root, "apps/desktop/src-tauri/entitlements.plist"), "--sign", process.env.ENCLAVIS_DEVELOPER_IDENTITY, app]);
  rmSync(dmg, { force: true });
  run("hdiutil", ["create", "-volname", "Enclavis Connect", "-srcfolder", app, "-ov", "-format", "UDZO", dmg]);
  run("xcrun", ["notarytool", "submit", dmg, "--keychain-profile", process.env.ENCLAVIS_NOTARY_PROFILE, "--wait"]);
  run("xcrun", ["stapler", "staple", dmg]);
  run("spctl", ["--assess", "--type", "open", "--verbose=4", app]);
}
copyFileSync(appSidecar, canonicalSidecar);
copyFileSync(appSidecar, join(root, "packages/connect/dist/runtime/connectd-macos-arm64"));
run("pnpm", ["--filter", "enclavis-connect", "pack", "--pack-destination", "artifacts"]);
if (!existsSync(npm)) throw new Error("npm preview tarball was not produced");
verifyFreshInstall();
const npmSidecar = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/connectd-macos-arm64"], { maxBuffer: 256 * 1024 * 1024 });
const npmConductor = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/conductor-runtime.cjs"], { maxBuffer: 256 * 1024 * 1024 });
const npmConductorManifest = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/conductor-runtime-manifest.json"], { maxBuffer: 64 * 1024 });
const npmBuildIdentity = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/runtime-build-identity.json"], { maxBuffer: 64 * 1024 });
if (hash(npmSidecar) !== fileHash(appSidecar) || fileHash(canonicalSidecar) !== fileHash(appSidecar) || hash(npmConductor) !== fileHash(canonicalConductorRuntime) || hash(npmConductorManifest) !== fileHash(canonicalConductorManifest) || hash(npmBuildIdentity) !== fileHash(canonicalBuildIdentity)) throw new Error("Tauri app, canonical sidecar, Conductor runtime, build identity and npm tarball do not contain identical release bytes");
const previewDmg = join(artifacts, `Enclavis-Connect-${version}-macos-arm64.dmg`);
copyFileSync(dmg, previewDmg);
const signature = spawnSync("codesign", ["-dv", "--verbose=4", app], { encoding: "utf8" });
const signatureText = `${signature.stdout ?? ""}\n${signature.stderr ?? ""}`;
if (production) {
  if (signature.status !== 0 || !/Authority=Developer ID Application:/.test(signatureText)) throw new Error("production app is not signed by the requested Developer ID Application identity");
} else if (signature.status !== 0 || !/Signature=adhoc/.test(signatureText) || !/flags=.*adhoc/.test(signatureText)) throw new Error("preview app is not ad-hoc signed");
assertCleanTrackedTree(root, "before inventory generation");
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const inventory = {
  schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: sourceCommit,
  release_status: production ? "Public Release — signed and notarized" : "Developer Preview — not notarized", signing: production ? "Developer ID Application" : "ad-hoc", notarization: production ? "stapled" : "not_run",
  resource_profile_sha256: fileHash(resourceProfilePath),
  artifacts: [
    { name: "Enclavis Connect macOS arm64 DMG", relative_path: `artifacts/${previewDmg.split("/").at(-1)}`, sha256: fileHash(previewDmg) },
    { name: "enclavis-connect npm tarball", relative_path: `artifacts/${npm.split("/").at(-1)}`, sha256: fileHash(npm) },
  ],
  sdk_package: { name: "@enclavis/connect-sdk npm tarball", relative_path: `artifacts/${sdk.split("/").at(-1)}`, sha256: fileHash(sdk), bytes: fileSize(sdk) },
   app_executable_sha256: fileHash(join(app, "Contents/MacOS/enclavis-connect-desktop")),
  daemon_sidecar_sha256: fileHash(appSidecar),
  conductor_runtime_sha256: fileHash(canonicalConductorRuntime),
  conductor_manifest_sha256: fileHash(canonicalConductorManifest),
   ui_build_sha256: digestUiFiles(uiFiles.map((name) => ({ name, content: readFileSync(join(root, "apps/desktop/src", name), "utf8") }))),
  sizes: {
    app_bytes: fileSize(app),
     dmg_bytes: fileSize(previewDmg),
     npm_bytes: fileSize(npm),
    tauri_executable_bytes: fileSize(join(app, "Contents/MacOS/enclavis-connect-desktop")),
    daemon_sidecar_bytes: fileSize(appSidecar),
    shared_ui_bytes: uiFiles.reduce((sum, name) => sum + readFileSync(join(root, "apps/desktop/src", name)).byteLength, 0),
    ui_file_bytes: Object.fromEntries(uiFiles.map((name) => [name, readFileSync(join(root, "apps/desktop/src", name)).byteLength])),
  },
};
inventory.artifact_set_sha256 = digestInventory(inventory);
writeFileSync(join(artifacts, "release-inventory.json"), `${JSON.stringify(inventory, null, 2)}\n`);
const distribution = production ? "Apple-signed publication" : "unsigned/ad-hoc web download";
writeFileSync(join(artifacts, "preview-release-status.json"), `${JSON.stringify({ schema: "PreviewReleaseStatusV1", status: inventory.release_status, distribution, signing: inventory.signing, notarization: inventory.notarization, app_sha256: fileHash(app), dmg_sha256: fileHash(previewDmg), npm_sha256: fileHash(npm), sdk_sha256: fileHash(sdk), daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, artifact_set_sha256: inventory.artifact_set_sha256 }, null, 2)}\n`);
writeFileSync(checksums, `${fileHash(previewDmg)}  ${previewDmg.split("/").at(-1)}\n${fileHash(npm)}  ${npm.split("/").at(-1)}\n${fileHash(sdk)}  ${sdk.split("/").at(-1)}\n`);
writeFileSync(provenance, `${JSON.stringify({ schema: "ConnectReleaseProvenanceV1", release_line: version, source_commit: sourceCommit, distribution, signing: inventory.signing, notarization: inventory.notarization, artifacts: { dmg_sha256: fileHash(previewDmg), npm_sha256: fileHash(npm), sdk_sha256: fileHash(sdk) }, checksums_sha256: fileHash(checksums), source_provenance_sha256: fileHash(join(root, "docs/source/provenance.json")), license_inventory_sha256: fileHash(join(root, "docs/source/tauri-rust-license-inventory.json")), generated_by: "scripts/release-preview-macos.mjs" }, null, 2)}\n`);
run("pnpm", ["run", "generate:inherited-regressions"]);
if (production) {
  const updaterSignaturePath = `${previewDmg}.sig`;
  run("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "signer", "sign", previewDmg, "--private-key", process.env.ENCLAVIS_UPDATER_PRIVATE_KEY], { env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "" } });
  if (!existsSync(updaterSignaturePath)) throw new Error("production updater signing did not produce the expected .sig artifact");
  const sbom = { schema: "ConnectSbomV1", format: "SPDX-2.3", release_line: version, source_commit: sourceCommit, package_lock_sha256: fileHash(join(root, "pnpm-lock.yaml")), rust_license_inventory_sha256: fileHash(join(root, "docs/source/tauri-rust-license-inventory.json")), packages: [{ name: "enclavis-connect", version, license: "MIT" }, { name: "node", version: "24.19.0", license: "MIT" }] };
  writeFileSync(join(artifacts, "sbom.json"), `${JSON.stringify(sbom, null, 2)}\n`);
  const provenance = { schema: "ConnectReleaseProvenanceV1", source_commit: sourceCommit, artifact_inputs: { dmg_sha256: fileHash(previewDmg), npm_sha256: fileHash(npm), app_sha256: fileHash(app), updater_sha256: fileHash(updaterSignaturePath) }, source_provenance_sha256: fileHash(join(root, "docs/source/provenance.json")), license_inventory_sha256: fileHash(join(root, "docs/source/tauri-rust-license-inventory.json")), sbom_sha256: fileHash(join(artifacts, "sbom.json")), generated_by: "scripts/release-preview-macos.mjs" };
  writeFileSync(join(artifacts, "release-provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  const updater = { schema: "ConnectUpdaterManifestV1", version, public_key: process.env.ENCLAVIS_UPDATER_PUBLIC_KEY, platforms: { "darwin-aarch64": { url: process.env.ENCLAVIS_UPDATER_ENDPOINT, signature: readFileSync(updaterSignaturePath, "utf8").trim(), artifact_sha256: fileHash(previewDmg) } } };
  writeFileSync(join(artifacts, "latest.json"), `${JSON.stringify(updater, null, 2)}\n`);
  const c5Inventory = { schema: "ReleaseArtifactInventoryV1", release_line: version, platform: "darwin-arm64", source_commit: sourceCommit, release_status: "Public Release — signed and notarized", signing: "Developer ID Application", notarization: "stapled", artifacts: inventory.artifacts, sdk_package: inventory.sdk_package, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sbom_sha256: fileHash(join(artifacts, "sbom.json")), provenance_sha256: fileHash(join(artifacts, "release-provenance.json")), license_inventory_sha256: fileHash(join(root, "docs/source/tauri-rust-license-inventory.json")), updater: { status: "signed", endpoint: process.env.ENCLAVIS_UPDATER_ENDPOINT, public_key_sha256: hash(process.env.ENCLAVIS_UPDATER_PUBLIC_KEY), relative_path: `artifacts/${updaterSignaturePath.split("/").at(-1)}`, artifact_sha256: fileHash(previewDmg), updater_sha256: fileHash(updaterSignaturePath) }, update_policy: { path: "docs/release/update-policy.json", sha256: fileHash(join(root, "docs/release/update-policy.json")) }, compatibility_matrix: { path: "docs/release/compatibility-matrix.json", sha256: fileHash(join(root, "docs/release/compatibility-matrix.json")) }, telemetry_defaults: { path: "docs/release/telemetry-defaults.json", sha256: fileHash(join(root, "docs/release/telemetry-defaults.json")) } };
  c5Inventory.artifact_set_sha256 = hash(JSON.stringify(c5Inventory));
  writeFileSync(join(artifacts, "c5-release-inventory.json"), `${JSON.stringify(c5Inventory, null, 2)}\n`);
  writeFileSync(join(artifacts, "c5-release-status.json"), `${JSON.stringify({ schema: "C5ReleaseStatusV1", status: c5Inventory.release_status, signing: c5Inventory.signing, notarization: c5Inventory.notarization, artifact_set_sha256: c5Inventory.artifact_set_sha256 }, null, 2)}\n`);
  run("pnpm", ["run", "generate:inherited-regressions"]);
  console.log(JSON.stringify({ status: "c5-release-pass", release_status: c5Inventory.release_status, artifact_set_sha256: c5Inventory.artifact_set_sha256, dmg: previewDmg, npm, updater: updaterSignaturePath }, null, 2));
} else console.log(JSON.stringify({ status: "preview-release-pass", release_status: inventory.release_status, artifact_set_sha256: inventory.artifact_set_sha256, dmg: previewDmg, npm, sdk, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256 }, null, 2));
