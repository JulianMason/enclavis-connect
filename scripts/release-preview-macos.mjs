import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { digestUiFiles, uiFiles } from "./ui-build-digest.mjs";
import { assertCleanTrackedTree } from "./release-source.mjs";
import { currentResourceProfilePath } from "./resource-profile.mjs";

const root = new URL("..", import.meta.url).pathname;
const version = "0.1.0-c3.15";
const app = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
const appSidecar = join(app, "Contents/MacOS/connectd");
const dmg = join(root, `apps/desktop/src-tauri/target/release/bundle/dmg/Enclavis Connect_${version}_aarch64.dmg`);
const artifacts = join(root, "artifacts");
const npm = join(artifacts, `enclavis-connect-${version}.tgz`);
const canonicalSidecar = join(artifacts, "connectd-macos-arm64");
const canonicalConductorRuntime = join(artifacts, "conductor-runtime.cjs");
const canonicalConductorManifest = join(artifacts, "conductor-runtime-manifest.json");
const resourceProfilePath = currentResourceProfilePath;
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
const run = (file, args) => execFileSync(file, args, { cwd: root, stdio: "inherit" });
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
const digestInventory = (inventory) => hash(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, conductor_runtime_sha256: inventory.conductor_runtime_sha256, conductor_manifest_sha256: inventory.conductor_manifest_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
if (execFileSync(process.execPath, ["--version"], { encoding: "utf8" }).trim() !== "v24.19.0") throw new Error("C0 preview packaging requires the pinned Node v24.19.0 executable");
assertCleanTrackedTree(root, "before generation");
rmSync(npm, { force: true });
mkdirSync(artifacts, { recursive: true });
run("pnpm", ["run", "generate:artifacts"]);
assertCleanTrackedTree(root, "after generation");
run("pnpm", ["run", "package:daemon"]);
assertCleanTrackedTree(root, "after daemon compilation");
run("pnpm", ["--filter", "@enclavis/desktop", "build"]);
assertCleanTrackedTree(root, "after desktop compilation");
run("cargo", ["test", "--manifest-path", "apps/desktop/src-tauri/Cargo.toml", "--locked", "--lib", "--features", "tauri/custom-protocol", "tests::production_context_embeds_exact_ui_source_bytes", "--", "--ignored", "--exact"]);
assertCleanTrackedTree(root, "after release compilation");
if (!existsSync(appSidecar) || !existsSync(dmg)) throw new Error("Tauri preview build did not produce both the app sidecar and DMG");
assertPrivatePathsAbsent();
copyFileSync(appSidecar, canonicalSidecar);
copyFileSync(appSidecar, join(root, "packages/connect/dist/runtime/connectd-macos-arm64"));
run("pnpm", ["--filter", "enclavis-connect", "pack", "--pack-destination", "artifacts"]);
if (!existsSync(npm)) throw new Error("npm preview tarball was not produced");
verifyFreshInstall();
const npmSidecar = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/connectd-macos-arm64"], { maxBuffer: 256 * 1024 * 1024 });
const npmConductor = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/conductor-runtime.cjs"], { maxBuffer: 256 * 1024 * 1024 });
const npmConductorManifest = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/conductor-runtime-manifest.json"], { maxBuffer: 64 * 1024 });
if (hash(npmSidecar) !== fileHash(appSidecar) || fileHash(canonicalSidecar) !== fileHash(appSidecar) || hash(npmConductor) !== fileHash(canonicalConductorRuntime) || hash(npmConductorManifest) !== fileHash(canonicalConductorManifest)) throw new Error("Tauri app, canonical sidecar, Conductor runtime and npm tarball do not contain identical release bytes");
const previewDmg = join(artifacts, `Enclavis-Connect-${version}-macos-arm64.dmg`);
copyFileSync(dmg, previewDmg);
const signature = spawnSync("codesign", ["-dv", "--verbose=4", app], { encoding: "utf8" });
const signatureText = `${signature.stdout ?? ""}\n${signature.stderr ?? ""}`;
if (signature.status !== 0 || !/Signature=adhoc/.test(signatureText) || !/flags=.*adhoc/.test(signatureText)) throw new Error("preview app is not ad-hoc signed");
assertCleanTrackedTree(root, "before inventory generation");
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const inventory = {
  schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: sourceCommit,
  release_status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run",
  resource_profile_sha256: fileHash(resourceProfilePath),
  artifacts: [
    { name: "Enclavis Connect macOS arm64 DMG", relative_path: `artifacts/${previewDmg.split("/").at(-1)}`, sha256: fileHash(previewDmg) },
    { name: "enclavis-connect npm tarball", relative_path: `artifacts/${npm.split("/").at(-1)}`, sha256: fileHash(npm) },
  ],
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
writeFileSync(join(artifacts, "preview-release-status.json"), `${JSON.stringify({ schema: "PreviewReleaseStatusV1", status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, app_sha256: fileHash(app), dmg_sha256: fileHash(previewDmg), npm_sha256: fileHash(npm), daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, artifact_set_sha256: inventory.artifact_set_sha256 }, null, 2)}\n`);
console.log(JSON.stringify({ status: "preview-release-pass", release_status: inventory.release_status, artifact_set_sha256: inventory.artifact_set_sha256, dmg: previewDmg, npm, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256 }, null, 2));
