import { chmodSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Tauri's build script refuses to compile while any bundled resource or the
// sidecar is missing, and all of them are generated, so a clean checkout has
// none.  The Desktop build stages the real ones.  `--stub-missing` is for the
// Rust check in ci only: it stages every input that exists and writes a
// placeholder where a packaged artifact was never built.  A placeholder never
// ships, because the Desktop build stages again without it and fails on a
// missing artifact.
const placeholderBinary = "#!/bin/sh\necho 'This is a placeholder. Run pnpm run package:daemon for the real connectd.' >&2\nexit 1\n";
const placeholderText = "Placeholder for the Rust check. The Desktop build writes the real file.\n";

export const stageDesktopInputs = (root, { stubMissing = false } = {}) => {
  const tauri = join(root, "apps/desktop/src-tauri");
  const stage = (source, target, placeholder, mode) => {
    const destination = join(tauri, target);
    mkdirSync(dirname(destination), { recursive: true });
    if (existsSync(source)) cpSync(source, destination);
    else if (!stubMissing) throw new Error(`Desktop packaging needs ${source}`);
    else if (!existsSync(destination)) writeFileSync(destination, placeholder);
    if (mode !== undefined) chmodSync(destination, mode);
  };
  const nodeLicense = () => {
    try { return join(dirname(execFileSync(process.execPath, [join(root, "scripts/verify-node-runtime.mjs"), "--path"], { cwd: root, encoding: "utf8" }).trim()), "..", "LICENSE"); }
    catch (error) { if (stubMissing) return join(root, ".cache/no-node-runtime"); throw error; }
  };
  stage(join(root, "THIRD_PARTY_NOTICES"), "THIRD_PARTY_NOTICES", placeholderText);
  stage(join(root, "LICENSE"), "LICENSE", placeholderText);
  stage(nodeLicense(), "NODE_RUNTIME_LICENSE", placeholderText);
  stage(join(root, "artifacts/connectd-macos-arm64"), "binaries/connectd-aarch64-apple-darwin", placeholderBinary, 0o755);
  stage(join(root, "artifacts/conductor-runtime.cjs"), "resources/conductor-runtime.cjs", placeholderText);
  stage(join(root, "artifacts/conductor-runtime-manifest.json"), "resources/conductor-runtime-manifest.json", "{}\n");
  // The connect and enclavis-connect commands ship in the app and run the app's own connectd.
  stage(join(root, "scripts/connect-command.sh"), "resources/bin/connect", placeholderBinary, 0o755);
  stage(join(root, "scripts/enclavis-connect-command.sh"), "resources/bin/enclavis-connect", placeholderBinary, 0o755);
  if (stubMissing) mkdirSync(join(tauri, "resources/licenses"), { recursive: true });
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  stageDesktopInputs(new URL("..", import.meta.url).pathname, { stubMissing: process.argv.includes("--stub-missing") });
}
