import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;
// The desktop bundle consumes the same lockfile-derived licence inventory as
// the daemon package. Generate its canonical resource directory here so a
// clean package:daemon -> desktop build has no hidden checked-out prerequisite.
execFileSync(process.execPath, [join(root, "scripts/generate-rust-license-inventory.mjs")], { cwd: root, stdio: "inherit" });
if (!existsSync(join(root, "packages/connect/THIRD_PARTY_NOTICES"))) throw new Error("packaging requires generated bundled-runtime licence notices");
const artifacts = join(root, "artifacts");
const seaNode = process.env.ENCLAVIS_CONNECT_SEA_NODE ?? execFileSync(process.execPath, [join(root, "scripts/verify-node-runtime.mjs"), "--path"], { encoding: "utf8" }).trim();
const nodeVersion = execFileSync(seaNode, ["--version"], { encoding: "utf8" }).trim();
const expectedSeaNodeVersion = process.env.ENCLAVIS_CONNECT_SEA_NODE_VERSION ?? "v24.19.0";
if (nodeVersion !== expectedSeaNodeVersion) throw new Error(`Node SEA packaging is pinned to ${expectedSeaNodeVersion}; got ${nodeVersion}`);
const runtimeLicense = join(dirname(seaNode), "..", "LICENSE");
if (!existsSync(runtimeLicense)) throw new Error(`verified Node runtime LICENSE is missing beside ${seaNode}`);
copyFileSync(join(root, "LICENSE"), join(root, "packages/connect/LICENSE"));
copyFileSync(runtimeLicense, join(root, "packages/connect/NODE_RUNTIME_LICENSE"));
mkdirSync(artifacts, { recursive: true });
const bundleRelative = join("artifacts", "connectd-sea-entry.cjs");
const bundle = join(root, bundleRelative);
await build({ entryPoints: [join(root, "apps/daemon/dist/main.js")], outfile: bundle, bundle: true, platform: "node", format: "cjs", target: "node24", minify: false });
const conductorRuntime = join(artifacts, "conductor-runtime.cjs");
await build({ entryPoints: [join(root, "packages/connect-sdk/dist/conductor/index.js")], outfile: conductorRuntime, bundle: true, platform: "node", format: "cjs", target: "node24", minify: false });
const conductorRuntimeSha256 = createHash("sha256").update(readFileSync(conductorRuntime)).digest("hex");
const conductorManifest = {
  schema: "ConductorRuntimeManifestV1",
  fileName: "conductor-runtime.cjs",
  sha256: conductorRuntimeSha256,
  source: { package: "@opencode-ai/codemode", version: "1.18.4", commit: "8bcc24514288140e4a0fdad56cacba287c83e247" },
  dependencies: { effect: "4.0.0-beta.101", typescript: "5.8.2" },
};
const conductorManifestPath = join(artifacts, "conductor-runtime-manifest.json");
writeFileSync(conductorManifestPath, `${JSON.stringify(conductorManifest, null, 2)}\n`);
const blobRelative = join("artifacts", "connectd-sea-prep.blob");
const blob = join(root, blobRelative);
const config = join(artifacts, "sea-config.json");
const executable = join(artifacts, "connectd-macos-arm64");
rmSync(executable, { force: true });
// The signed macOS app grants this Node SEA its normal V8 JIT entitlement.
// Conductor is packaged TypeScript and does not require a second interpreter.
writeFileSync(config, JSON.stringify({ main: bundleRelative, mainFormat: "commonjs", output: blobRelative, assets: { "pi-connect-extension.mjs": join(root, "packages/connect/src/runtime/pi-connect-extension.mjs"), "conductor-runtime-manifest.json": conductorManifestPath }, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }, null, 2));
execFileSync(seaNode, ["--experimental-sea-config", config], { cwd: root, stdio: "inherit" });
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
writeFileSync(`${executable}.sha256`, `${digest}  connectd-macos-arm64\n`);
const packageRuntime = join(root, "packages/connect/dist/runtime");
mkdirSync(packageRuntime, { recursive: true });
copyFileSync(executable, join(packageRuntime, "connectd-macos-arm64"));
chmodSync(join(packageRuntime, "connectd-macos-arm64"), 0o755);
copyFileSync(conductorRuntime, join(packageRuntime, "conductor-runtime.cjs"));
copyFileSync(conductorManifestPath, join(packageRuntime, "conductor-runtime-manifest.json"));
console.log(`created ${conductorRuntime} sha256=${conductorRuntimeSha256}`);
console.log(`created ${executable} sha256=${digest}`);
