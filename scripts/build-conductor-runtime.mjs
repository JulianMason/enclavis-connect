import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { build } from "esbuild";

// The Conductor runtime that bounded programs run in, bundled from the SDK
// with its manifest.  Packaging builds it every time.  ci builds it only when
// it is missing, so a clean checkout can run the tests, and a tree packaged
// first keeps the runtime its package carries.
export const buildConductorRuntime = async (root) => {
  const artifacts = join(root, "artifacts");
  mkdirSync(artifacts, { recursive: true });
  const runtime = join(artifacts, "conductor-runtime.cjs");
  await build({ entryPoints: [join(root, "packages/connect-sdk/dist/conductor/index.js")], outfile: runtime, bundle: true, platform: "node", format: "cjs", target: "node24", minify: false });
  const sha256 = createHash("sha256").update(readFileSync(runtime)).digest("hex");
  const manifest = {
    schema: "ConductorRuntimeManifestV1",
    fileName: "conductor-runtime.cjs",
    sha256,
    source: { package: "@opencode-ai/codemode", version: "1.18.4", commit: "8bcc24514288140e4a0fdad56cacba287c83e247" },
    dependencies: { effect: "4.0.0-beta.101", typescript: "5.8.2" },
  };
  const manifestPath = join(artifacts, "conductor-runtime-manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { runtime, manifestPath, sha256 };
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const present = existsSync(join(root, "artifacts/conductor-runtime.cjs")) && existsSync(join(root, "artifacts/conductor-runtime-manifest.json"));
  if (!(process.argv.includes("--if-missing") && present)) await buildConductorRuntime(root);
}
