import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { digestWebUiFiles, webUiFiles, webUiSize } from "./web-build-digest.mjs";
import { assertCleanTrackedTree } from "./release-source.mjs";
import { currentResourceProfilePath } from "./resource-profile.mjs";
import { assertUpdateAddresses } from "./update-addresses.mjs";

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
  const checkoutBytes = Buffer.from(decodeURIComponent(root.endsWith("/") ? root : `${root}/`));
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
    if (bytes.includes(checkoutBytes)) findings.push(`${relativePath}: absolute checkout path bytes`);
  }
  if (findings.length) throw new Error(`preview app contains private build paths:\n${findings.join("\n")}`);
};
// Read once and taken out of this process's environment, so no child process but the keychain unlock gets it.
const keychainPassword = process.env.ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD;
delete process.env.ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD;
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
    join(root, "apps/web/package.json"),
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
// Without an Apple Developer ID, a production release is signed by one stable
// self signed identity that the owner keeps in a keychain outside this repo.
// The same signer on every release gives the app the same designated
// requirement, which the in app updater checks before it swaps an update in.
const assertProductionInputs = () => {
  const required = ["ENCLAVIS_SIGNING_KEYCHAIN", "ENCLAVIS_UPDATER_PRIVATE_KEY", "ENCLAVIS_UPDATER_PUBLIC_KEY", "ENCLAVIS_UPDATER_ENDPOINT", "ENCLAVIS_UPDATER_MANIFEST_URL"];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`production release is fail-closed until real publication inputs are supplied: ${missing.join(", ")}`);
  if (!existsSync(process.env.ENCLAVIS_UPDATER_PRIVATE_KEY)) throw new Error("production release updater private-key path does not exist");
  if (!existsSync(process.env.ENCLAVIS_SIGNING_KEYCHAIN)) throw new Error("production release signing keychain path does not exist");
  assertUpdateAddresses(process.env.ENCLAVIS_UPDATER_MANIFEST_URL, process.env.ENCLAVIS_UPDATER_ENDPOINT);
};
/** The name of the identity that signed the app. ENCLAVIS_SIGNING_IDENTITY picks one; without it the keychain must hold exactly one. */
let signingIdentity = process.env.ENCLAVIS_SIGNING_IDENTITY;
/** Sign inside out with the stable identity. codesign finds an identity only through the user keychain search list, so a throwaway HOME lists the signing keychain alone and the owner's own list is never changed. A keychain locks itself after a few idle minutes, so it is unlocked here, just before signing: with ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD set, even empty for a keychain with no password, security gets it and asks nothing; unset, security asks in the terminal. */
const signWithStableIdentity = () => {
  const keychain = realpathSync(process.env.ENCLAVIS_SIGNING_KEYCHAIN);
  const home = mkdtempSync(join(tmpdir(), "enclavis-connect-signing-home-"));
  try {
    const env = { HOME: home };
    for (const folder of ["Preferences", "Keychains"]) mkdirSync(join(home, "Library", folder), { recursive: true });
    run("security", ["list-keychains", "-d", "user", "-s", keychain], { env });
    const searched = execFileSync("security", ["list-keychains", "-d", "user"], { encoding: "utf8", env: { ...process.env, ...env } });
    if (!searched.includes(keychain)) throw new Error("the signing keychain could not be put on the signing search list");
    // codesign words its own default requirement as "certificate leaf" or "certificate root" by itself, so each item names its signer explicitly.
    if (keychainPassword !== undefined) {
      // spawnSync, not run: a failed execFileSync names its arguments in the error, and one of them is the password.
      const unlocked = spawnSync("security", ["unlock-keychain", "-p", keychainPassword, keychain], { cwd: root, stdio: "inherit", env: { ...process.env, ...env } });
      if (unlocked.status !== 0) throw new Error(`security could not unlock the signing keychain ${keychain} with ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD`);
    } else {
      console.log(`\nType the password of the signing keychain ${keychain} at the prompt below.`);
      run("security", ["unlock-keychain", keychain], { env });
    }
    const listed = [...execFileSync("security", ["find-identity", "-p", "codesigning", keychain], { encoding: "utf8", env: { ...process.env, ...env } }).matchAll(/^\s*\d+\) ([0-9A-F]{40}) "(.*)"/gm)];
    signingIdentity ??= new Set(listed.map((match) => match[2])).size === 1 ? listed[0][2] : undefined;
    const hashes = new Set(listed.filter((match) => match[2] === signingIdentity).map((match) => match[1].toLowerCase()));
    if (hashes.size !== 1) throw new Error(`the signing keychain must hold exactly one code signing identity${signingIdentity === undefined ? "" : ` named ${signingIdentity}`}, found ${hashes.size}`);
    const [certificate] = hashes;
    const sign = (path, identifier, extra) => run("codesign", ["--force", "--options", "runtime", "--timestamp=none", "--keychain", keychain, "--sign", certificate, "--requirements", `=designated => identifier "${identifier}" and certificate leaf = H"${certificate}"`, ...extra, path], { env });
    sign(join(app, "Contents/Resources/resources/connectd-runner"), "com.enclavis.connect.runner", ["--identifier", "com.enclavis.connect.runner"]);
    sign(appSidecar, "com.enclavis.connect.connectd", ["--identifier", "com.enclavis.connect.connectd"]);
    sign(app, "com.enclavis.connect", ["--entitlements", join(root, "apps/desktop/src-tauri/entitlements.plist")]);
  } finally {
    spawnSync("security", ["lock-keychain", keychain], { stdio: "ignore" });
    rmSync(home, { recursive: true, force: true });
  }
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
};
/** macOS indexes files written to a fresh volume and holds it busy for a moment, so detach waits for that. */
const detachWhenFree = (volume) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (spawnSync("hdiutil", ["detach", volume], { stdio: "ignore" }).status === 0) return;
    spawnSync("sleep", ["2"]);
  }
  run("hdiutil", ["detach", "-force", volume]);
};
/** The DMG holds the app and a link to Applications, so a person can drag one onto the other. */
const rebuildDmg = () => {
  const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-dmg-"));
  const folder = join(staging, "folder");
  const writable = join(staging, "writable.dmg");
  const mount = join(staging, "mount");
  try {
    run("ditto", [app, join(folder, "Enclavis Connect.app")]);
    symlinkSync("/Applications", join(folder, "Applications"));
    // Tauri's DMG holds the window layout and its background picture from tauri.conf.json, so this DMG keeps both.
    // They go in after create, because hdiutil create -srcfolder drops .DS_Store from a UDRW image.
    const tauriVolume = join(staging, "tauri");
    const layout = join(staging, "layout");
    mkdirSync(tauriVolume);
    mkdirSync(layout);
    run("hdiutil", ["attach", "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", tauriVolume, dmg]);
    try { for (const name of [".background", ".DS_Store"]) if (existsSync(join(tauriVolume, name))) run("ditto", [join(tauriVolume, name), join(layout, name)]); }
    finally { run("hdiutil", ["detach", tauriVolume]); }
    // The volume wears the app icon: the icon file at its root, and the custom icon flag set on the mounted volume, since -srcfolder does not carry it.
    copyFileSync(join(root, "apps/desktop/src-tauri/icons/icon.icns"), join(folder, ".VolumeIcon.icns"));
    rmSync(dmg, { force: true });
    run("hdiutil", ["create", "-volname", "Enclavis Connect", "-srcfolder", folder, "-format", "UDRW", writable]);
    mkdirSync(mount);
    run("hdiutil", ["attach", "-nobrowse", "-noautoopen", "-mountpoint", mount, writable]);
    try {
      for (const name of readdirSync(layout)) run("ditto", [join(layout, name), join(mount, name)]);
      run("xattr", ["-wx", "com.apple.FinderInfo", "0000000000000000040000000000000000000000000000000000000000000000", mount]);
    }
    finally { detachWhenFree(mount); }
    run("hdiutil", ["convert", writable, "-format", "UDZO", "-o", dmg]);
  } finally { rmSync(staging, { recursive: true, force: true }); }
};
if (production) assertProductionInputs();
if (execFileSync(process.execPath, ["--version"], { encoding: "utf8" }).trim() !== "v24.24.0") throw new Error("C0 preview packaging requires the pinned Node v24.24.0 executable");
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
if (production && !readFileSync(appSidecar).includes(Buffer.from(process.env.ENCLAVIS_UPDATER_MANIFEST_URL))) throw new Error("the bundled daemon does not carry the requested ENCLAVIS_UPDATER_MANIFEST_URL");
const webFiles = webUiFiles(join(root, "apps/web/dist"));
assertPrivatePathsAbsent();
if (production) {
  signWithStableIdentity();
  rebuildDmg();
}
copyFileSync(appSidecar, canonicalSidecar);
// The desktop signature changes the sidecar after package-daemon wrote its checksum.
writeFileSync(`${canonicalSidecar}.sha256`, `${fileHash(canonicalSidecar)}  connectd-macos-arm64\n`);
const bundledRuntime = join(app, "Contents/Resources/resources");
if (fileHash(join(bundledRuntime, "conductor-runtime.cjs")) !== fileHash(canonicalConductorRuntime) ||
    fileHash(join(bundledRuntime, "conductor-runtime-manifest.json")) !== fileHash(canonicalConductorManifest)) throw new Error("Bundled Conductor bytes differ from the release artifacts");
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
const designatedRequirement = /^designated => (.+)$/m.exec(spawnSync("codesign", ["-d", "-r-", app], { encoding: "utf8" }).stdout ?? "")?.[1]?.trim();
if (production) {
  const authority = /^Authority=(.+)$/m.exec(signatureText)?.[1];
  if (signature.status !== 0 || authority !== signingIdentity || !/certificate leaf = H"[0-9a-f]{40}"/.test(designatedRequirement ?? "")) throw new Error("production app is not signed by the requested stable signing identity");
} else if (signature.status !== 0 || !/Signature=adhoc/.test(signatureText) || !/flags=.*adhoc/.test(signatureText)) throw new Error("preview app is not ad-hoc signed");
assertCleanTrackedTree(root, "before inventory generation");
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const inventory = {
  schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: sourceCommit,
  release_status: production ? "Public Release: self signed, not notarized" : "Developer Preview — not notarized", signing: production ? "self signed identity" : "ad-hoc", notarization: "not_run",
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
   ui_build_sha256: digestWebUiFiles(webFiles),
  sizes: {
    app_bytes: fileSize(app),
     dmg_bytes: fileSize(previewDmg),
     npm_bytes: fileSize(npm),
    tauri_executable_bytes: fileSize(join(app, "Contents/MacOS/enclavis-connect-desktop")),
    daemon_sidecar_bytes: fileSize(appSidecar),
    shared_ui_bytes: webUiSize(webFiles),
    ui_file_bytes: Object.fromEntries(webFiles.map(({ name, path }) => [name, readFileSync(path).byteLength])),
  },
};
inventory.artifact_set_sha256 = digestInventory(inventory);
writeFileSync(join(artifacts, "release-inventory.json"), `${JSON.stringify(inventory, null, 2)}\n`);
const distribution = production ? "self signed web download" : "unsigned/ad-hoc web download";
writeFileSync(join(artifacts, "preview-release-status.json"), `${JSON.stringify({ schema: "PreviewReleaseStatusV1", status: inventory.release_status, distribution, signing: inventory.signing, notarization: inventory.notarization, app_sha256: fileHash(app), dmg_sha256: fileHash(previewDmg), npm_sha256: fileHash(npm), sdk_sha256: fileHash(sdk), daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, artifact_set_sha256: inventory.artifact_set_sha256 }, null, 2)}\n`);
writeFileSync(checksums, `${fileHash(previewDmg)}  ${previewDmg.split("/").at(-1)}\n${fileHash(npm)}  ${npm.split("/").at(-1)}\n${fileHash(sdk)}  ${sdk.split("/").at(-1)}\n`);
writeFileSync(provenance, `${JSON.stringify({ schema: "ConnectReleaseProvenanceV1", release_line: version, source_commit: sourceCommit, distribution, signing: inventory.signing, notarization: inventory.notarization, artifacts: { dmg_sha256: fileHash(previewDmg), npm_sha256: fileHash(npm), sdk_sha256: fileHash(sdk) }, checksums_sha256: fileHash(checksums), source_provenance_sha256: fileHash(join(root, "docs/source/provenance.json")), license_inventory_sha256: fileHash(join(root, "docs/source/tauri-rust-license-inventory.json")), generated_by: "scripts/release-preview-macos.mjs" }, null, 2)}\n`);
if (production) {
  const updaterSignaturePath = `${previewDmg}.sig`;
  // An empty password would stop tauri from asking, so the password is passed only when one is set. Otherwise tauri asks for it in the terminal.
  if (process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) console.log(`\nType the password of the update key ${process.env.ENCLAVIS_UPDATER_PRIVATE_KEY} at the Password prompt below. tauri first prints "Signing without password." and then asks for it.`);
  run("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "signer", "sign", previewDmg, "--private-key-path", process.env.ENCLAVIS_UPDATER_PRIVATE_KEY], { env: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined ? {} : { TAURI_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD } });
  if (!existsSync(updaterSignaturePath)) throw new Error("production updater signing did not produce the expected .sig artifact");
  const sbom = { schema: "ConnectSbomV1", format: "SPDX-2.3", release_line: version, source_commit: sourceCommit, package_lock_sha256: fileHash(join(root, "pnpm-lock.yaml")), rust_license_inventory_sha256: fileHash(join(root, "docs/source/tauri-rust-license-inventory.json")), packages: [{ name: "enclavis-connect", version, license: "MIT" }, { name: "node", version: "24.24.0", license: "MIT" }] };
  writeFileSync(join(artifacts, "sbom.json"), `${JSON.stringify(sbom, null, 2)}\n`);
  const provenance = { schema: "ConnectReleaseProvenanceV1", source_commit: sourceCommit, artifact_inputs: { dmg_sha256: fileHash(previewDmg), npm_sha256: fileHash(npm), app_sha256: fileHash(app), updater_sha256: fileHash(updaterSignaturePath) }, source_provenance_sha256: fileHash(join(root, "docs/source/provenance.json")), license_inventory_sha256: fileHash(join(root, "docs/source/tauri-rust-license-inventory.json")), sbom_sha256: fileHash(join(artifacts, "sbom.json")), updater: { endpoint: process.env.ENCLAVIS_UPDATER_ENDPOINT, manifest_url: process.env.ENCLAVIS_UPDATER_MANIFEST_URL }, generated_by: "scripts/release-preview-macos.mjs" };
  writeFileSync(join(artifacts, "release-provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  const updater = { schema: "ConnectUpdaterManifestV1", version, public_key: process.env.ENCLAVIS_UPDATER_PUBLIC_KEY, platforms: { "darwin-aarch64": { url: process.env.ENCLAVIS_UPDATER_ENDPOINT, signature: readFileSync(updaterSignaturePath, "utf8").trim(), artifact_sha256: fileHash(previewDmg) } } };
  writeFileSync(join(artifacts, "latest.json"), `${JSON.stringify(updater, null, 2)}\n`);
  const c5Inventory = { schema: "ReleaseArtifactInventoryV1", release_line: version, platform: "darwin-arm64", source_commit: sourceCommit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, designated_requirement: designatedRequirement, artifacts: inventory.artifacts, sdk_package: inventory.sdk_package, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, sbom_sha256: fileHash(join(artifacts, "sbom.json")), provenance_sha256: fileHash(join(artifacts, "release-provenance.json")), license_inventory_sha256: fileHash(join(root, "docs/source/tauri-rust-license-inventory.json")), updater: { status: "signed", endpoint: process.env.ENCLAVIS_UPDATER_ENDPOINT, manifest_url: process.env.ENCLAVIS_UPDATER_MANIFEST_URL, public_key_sha256: hash(process.env.ENCLAVIS_UPDATER_PUBLIC_KEY), relative_path: `artifacts/${updaterSignaturePath.split("/").at(-1)}`, artifact_sha256: fileHash(previewDmg), updater_sha256: fileHash(updaterSignaturePath) }, update_policy: { path: "docs/release/update-policy.json", sha256: fileHash(join(root, "docs/release/update-policy.json")) }, compatibility_matrix: { path: "docs/release/compatibility-matrix.json", sha256: fileHash(join(root, "docs/release/compatibility-matrix.json")) }, telemetry_defaults: { path: "docs/release/telemetry-defaults.json", sha256: fileHash(join(root, "docs/release/telemetry-defaults.json")) } };
  c5Inventory.artifact_set_sha256 = hash(JSON.stringify(c5Inventory));
  writeFileSync(join(artifacts, "c5-release-inventory.json"), `${JSON.stringify(c5Inventory, null, 2)}\n`);
  writeFileSync(join(artifacts, "c5-release-status.json"), `${JSON.stringify({ schema: "C5ReleaseStatusV1", status: c5Inventory.release_status, signing: c5Inventory.signing, notarization: c5Inventory.notarization, artifact_set_sha256: c5Inventory.artifact_set_sha256 }, null, 2)}\n`);
  console.log(JSON.stringify({ status: "c5-release-pass", release_status: c5Inventory.release_status, artifact_set_sha256: c5Inventory.artifact_set_sha256, dmg: previewDmg, npm, updater: updaterSignaturePath }, null, 2));
} else console.log(JSON.stringify({ status: "preview-release-pass", release_status: inventory.release_status, artifact_set_sha256: inventory.artifact_set_sha256, dmg: previewDmg, npm, sdk, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256 }, null, 2));
