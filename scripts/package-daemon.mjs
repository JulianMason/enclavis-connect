import { fileURLToPath } from "node:url";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join, posix } from "node:path";
import { build } from "esbuild";
import { buildConductorRuntime } from "./build-conductor-runtime.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const fileDigest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
// The desktop bundle consumes the same lockfile-derived licence inventory as
// the daemon package. Generate its canonical resource directory here so a
// clean package:daemon -> desktop build has no hidden checked-out prerequisite.
execFileSync(process.execPath, [join(root, "scripts/generate-rust-license-inventory.mjs")], { cwd: root, stdio: "inherit" });
if (!existsSync(join(root, "packages/connect/THIRD_PARTY_NOTICES"))) throw new Error("packaging requires generated bundled-runtime licence notices");
const artifacts = join(root, "artifacts");
// The Mac sidecar below needs Mach-O and codesign. Elsewhere this script builds only the shared artifacts and package-headless.mjs makes the daemon.
const macExecutable = process.platform === "darwin";
// verify-node-runtime.mjs unpacks a .tar.gz, so Windows checks the version of the Node it runs on; package-headless.mjs checks the Windows zip.
const pinnedRuntime = process.platform !== "win32";
const seaNode = process.env.ENCLAVIS_CONNECT_SEA_NODE ?? (pinnedRuntime ? execFileSync(process.execPath, [join(root, "scripts/verify-node-runtime.mjs"), "--path"], { encoding: "utf8" }).trim() : process.execPath);
const nodeVersion = execFileSync(seaNode, ["--version"], { encoding: "utf8" }).trim();
const expectedSeaNodeVersion = process.env.ENCLAVIS_CONNECT_SEA_NODE_VERSION ?? "v24.19.0";
if (nodeVersion !== expectedSeaNodeVersion) throw new Error(`Node SEA packaging is pinned to ${expectedSeaNodeVersion}; got ${nodeVersion}`);
if (pinnedRuntime) {
  const runtimeLicense = join(dirname(seaNode), "..", "LICENSE");
  if (!existsSync(runtimeLicense)) throw new Error(`verified Node runtime LICENSE is missing beside ${seaNode}`);
  copyFileSync(join(root, "LICENSE"), join(root, "packages/connect/LICENSE"));
  copyFileSync(runtimeLicense, join(root, "packages/connect/NODE_RUNTIME_LICENSE"));
}
mkdirSync(artifacts, { recursive: true });
const bundleRelative = join("artifacts", "connectd-sea-entry.cjs");
const bundle = join(root, bundleRelative);
await build({ entryPoints: [join(root, "apps/daemon/dist/main.js")], outfile: bundle, bundle: true, platform: "node", format: "cjs", target: "node24", minify: true });
const { runtime: conductorRuntime, manifestPath: conductorManifestPath, sha256: conductorRuntimeSha256 } = await buildConductorRuntime(root);
const pluginPackage = join(root, "node_modules", "@opencode-ai", "plugin");
const pluginRuntime = join(artifacts, "opencode-plugin-runtime.json");
const pluginRuntimeManifestPath = join(artifacts, "opencode-plugin-runtime-manifest.json");
const pluginFiles = (directory, prefix = "") => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const relative = posix.join(prefix, entry.name);
  if (entry.isDirectory()) return pluginFiles(join(directory, entry.name), relative);
  return entry.isFile() && (relative === "package.json" || relative.endsWith(".js")) ? [[relative, readFileSync(join(directory, entry.name)).toString("base64")]] : [];
});
const packageDirectory = (name, from) => {
  for (let current = realpathSync(from);;) {
    const candidate = join(current, "node_modules", ...name.split("/"));
    if (existsSync(candidate)) return realpathSync(candidate);
    const parent = dirname(current); if (parent === current) throw new Error(`packaging cannot resolve ${name}`); current = parent;
  }
};
// The runtime's file names use / on every system, so its digest and the files it unpacks are the same everywhere.
const runtimeFiles = [];
const runtimePackages = [];
const includePackage = (directory, target, ancestry = new Set()) => {
  const physical = realpathSync(directory); if (ancestry.has(physical)) throw new Error("OpenCode plugin runtime dependency cycle");
  const manifest = JSON.parse(readFileSync(join(physical, "package.json"), "utf8"));
  if (typeof manifest.name !== "string" || typeof manifest.version !== "string") throw new Error("OpenCode plugin runtime package metadata is invalid");
  runtimePackages.push({ target, version: manifest.version, dependencies: manifest.dependencies ?? {} });
  runtimeFiles.push(...pluginFiles(physical).map(([path, bytes]) => [posix.join(target, path), bytes]));
  const next = new Set(ancestry); next.add(physical);
  for (const name of Object.keys(manifest.dependencies ?? {}).sort()) includePackage(packageDirectory(name, physical), posix.join(target, "node_modules", ...name.split("/")), next);
};
includePackage(pluginPackage, "node_modules/@opencode-ai/plugin");
if (runtimePackages[0]?.version !== "1.18.20") throw new Error("packaging requires @opencode-ai/plugin@1.18.20");
runtimeFiles.sort(([left], [right]) => left.localeCompare(right));
const runtimeSourceDigest = createHash("sha256").update(JSON.stringify(runtimeFiles.map(([path, bytes]) => [path, createHash("sha256").update(Buffer.from(bytes, "base64")).digest("hex")]))).digest("hex");
if (runtimeSourceDigest !== "69515f014bcb3423b94b906f585c6b76d60ffec54856427949247b3c52c96773") throw new Error("pinned OpenCode plugin runtime source changed");
const pluginPayload = JSON.stringify({ schema: "OpenCodePluginRuntimeV1", version: "1.18.20", files: {
  "package.json": Buffer.from(JSON.stringify({ name: "enclavis-connect-opencode-canary", private: true, dependencies: { "@opencode-ai/plugin": "1.18.20" } })).toString("base64"),
  "package-lock.json": Buffer.from(JSON.stringify({ name: "enclavis-connect-opencode-canary", lockfileVersion: 3, requires: true, packages: { "": { dependencies: { "@opencode-ai/plugin": "1.18.20" } }, ...Object.fromEntries(runtimePackages.map(({ target, version, dependencies }) => [target, { version, dependencies }])) } })).toString("base64"),
  ...Object.fromEntries(runtimeFiles),
} });
writeFileSync(pluginRuntime, pluginPayload);
writeFileSync(pluginRuntimeManifestPath, `${JSON.stringify({ schema: "OpenCodePluginRuntimeManifestV1", fileName: "opencode-plugin-runtime.json", version: "1.18.20", sha256: createHash("sha256").update(pluginPayload).digest("hex"), source: { tree_sha256: runtimeSourceDigest, package_count: runtimePackages.length } }, null, 2)}\n`);
if (!macExecutable) {
  console.log(`created the shared daemon artifacts in ${artifacts}; run package-headless.mjs --target ${process.platform}-${process.arch} for the daemon`);
  process.exit(0);
}
const blobRelative = join("artifacts", "connectd-sea-prep.blob");
const blob = join(root, blobRelative);
const config = join(artifacts, "sea-config.json");
// Named for the Mac that builds it: an Intel runner makes the x64 daemon.
const arch = process.arch === "x64" ? "x64" : "arm64";
const executableName = `connectd-macos-${arch}`;
const executable = join(artifacts, executableName);
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (!/^[0-9a-f]{40}$/.test(sourceCommit)) throw new Error("packaging requires a concrete source commit");
const executableEntries = [
  { path: bundleRelative, sha256: fileDigest(bundle) },
  { path: "artifacts/conductor-runtime.cjs", sha256: fileDigest(conductorRuntime) },
  { path: "artifacts/opencode-plugin-runtime.json", sha256: fileDigest(pluginRuntime) },
  { path: "packages/connect/src/runtime/pi-connect-extension.mjs", sha256: fileDigest(join(root, "packages/connect/src/runtime/pi-connect-extension.mjs")) },
  { path: `runtime/node-darwin-${arch}`, sha256: fileDigest(seaNode) },
];
const executableDigest = createHash("sha256").update(JSON.stringify(executableEntries)).digest("hex");
const suppliedExecutableDigest = process.env.ENCLAVIS_CONNECT_EXECUTABLE_DIGEST;
if (suppliedExecutableDigest !== undefined && suppliedExecutableDigest !== executableDigest) throw new Error("ENCLAVIS_CONNECT_EXECUTABLE_DIGEST does not match the packaged executable entries");
const buildIdentityPath = join(artifacts, "runtime-build-identity.json");
const buildIdentity = { schema: "EnclavisBuildIdentityV1", source_commit: sourceCommit, executable_digest: executableDigest };
writeFileSync(buildIdentityPath, `${JSON.stringify(buildIdentity)}\n`);
rmSync(executable, { force: true });
// Keep the SEA daemon's V8 heap deterministic and within the packaged idle budget.
writeFileSync(config, JSON.stringify({ main: bundleRelative, mainFormat: "commonjs", output: blobRelative, execArgv: ["--jitless", "--disable-sigusr1"], assets: { "pi-connect-extension.mjs": join(root, "packages/connect/src/runtime/pi-connect-extension.mjs"), "runtime-build-identity.json": buildIdentityPath, "conductor-runtime-manifest.json": conductorManifestPath, "opencode-plugin-runtime.json": pluginRuntime, "opencode-plugin-runtime-manifest.json": pluginRuntimeManifestPath }, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: true }, null, 2));
// Stabilize V8's build-time code cache without changing the daemon's runtime flags.
execFileSync(seaNode, ["--jitless", "--predictable", "--experimental-sea-config", config], { cwd: root, stdio: "inherit" });
copyFileSync(seaNode, executable);
chmodSync(executable, 0o755);
try { execFileSync("codesign", ["--remove-signature", executable], { stdio: "ignore" }); } catch { /* unsigned Node binaries have no signature to remove */ }
execFileSync(process.execPath, [join(root, "node_modules/postject/dist/cli.js"), executable, "NODE_SEA_BLOB", blob, "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", "--macho-segment-name", "NODE_SEA"], { cwd: root, stdio: "inherit" });
// Local smoke needs an executable seal. The preview release path passes
// ENCLAVIS_CONNECT_SKIP_ADHOC and lets the Tauri bundle apply its ad-hoc
// signature to the final app resource exactly once.
if (process.env.ENCLAVIS_CONNECT_SKIP_ADHOC !== "1") execFileSync("codesign", ["--sign", "-", "--force", "--timestamp=none", executable], { cwd: root, stdio: "inherit" });
const executableBytes = readFileSync(executable);
if (executableBytes.includes(Buffer.from(root, "utf8"))) throw new Error("packaged daemon contains absolute repository-path bytes");
const digest = createHash("sha256").update(executableBytes).digest("hex");
// The desktop app ships the code runner's guard beside the conductor; on a Mac it ends a runner left by a killed daemon (apps/daemon/runner/connectd-runner.rs). Stripped, so it carries no build machine path.
execFileSync("rustc", ["--edition", "2021", "-O", "-C", "strip=symbols", "--target", arch === "x64" ? "x86_64-apple-darwin" : "aarch64-apple-darwin", join(root, "apps/daemon/runner/connectd-runner.rs"), "-o", join(artifacts, `connectd-runner-macos-${arch}`)], { stdio: "inherit" });
writeFileSync(`${executable}.sha256`, `${digest}  ${executableName}\n`);
const packageRuntime = join(root, "packages/connect/dist/runtime");
mkdirSync(packageRuntime, { recursive: true });
copyFileSync(executable, join(packageRuntime, executableName));
chmodSync(join(packageRuntime, executableName), 0o755);
copyFileSync(conductorRuntime, join(packageRuntime, "conductor-runtime.cjs"));
copyFileSync(conductorManifestPath, join(packageRuntime, "conductor-runtime-manifest.json"));
copyFileSync(pluginRuntime, join(packageRuntime, "opencode-plugin-runtime.json"));
copyFileSync(pluginRuntimeManifestPath, join(packageRuntime, "opencode-plugin-runtime-manifest.json"));
copyFileSync(buildIdentityPath, join(packageRuntime, "runtime-build-identity.json"));
console.log(`created ${conductorRuntime} sha256=${conductorRuntimeSha256}`);
console.log(`created ${executable} sha256=${digest}`);
