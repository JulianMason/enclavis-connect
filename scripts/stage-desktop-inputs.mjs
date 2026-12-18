import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

// Tauri's build script refuses to compile while any bundled resource or the
// sidecar is missing, and all of them are generated, so a clean checkout has
// none.  The Desktop build stages the real ones.  `--stub-missing` is for the
// Rust check in ci only: it stages every input that exists and writes a
// placeholder where a packaged artifact was never built.  A placeholder never
// ships, because the Desktop build stages again without it and fails on a
// missing artifact.
const placeholderBinary = "#!/bin/sh\necho 'This is a placeholder. Run pnpm run package:daemon for the real connectd.' >&2\nexit 1\n";
const placeholderText = "Placeholder for the Rust check. The Desktop build writes the real file.\n";

// Each target takes the sidecar built for it; universal joins the two Mac ones.
// artifacts/connectd-macos-x64 and connectd-linux-* come from package-headless.mjs --target.
const macSidecars = { "aarch64-apple-darwin": "connectd-macos-arm64", "x86_64-apple-darwin": "connectd-macos-x64" };
const sidecars = { ...macSidecars, "x86_64-unknown-linux-gnu": "connectd-linux-x64", "aarch64-unknown-linux-gnu": "connectd-linux-arm64" };
const hostTarget = Object.keys(sidecars).find((triple) => sidecars[triple].endsWith(`${process.platform.replace("darwin", "macos")}-${process.arch}`));

// Ship only the reviewed entry points and their local imports. OpenCode loads the sidebar as tui.tsx.
const stageOpenCode = (root) => {
  const sources = {
    "server.ts": "server.ts",
    "shared-source.ts": "shared-source.ts",
    "shared-read.ts": "shared-read.ts",
    "tui.tsx": "shared-session.tsx",
  };
  const git = (...args) => execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: root, env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  });
  const commit = git("rev-parse", "--verify", "HEAD^{commit}").toString().trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("OpenCode resources require a source commit");
  const resources = join(realpathSync(root), "apps/desktop/src-tauri/resources");
  if (realpathSync(resources) !== resources) throw new Error("Linked desktop resources");
  const output = join(resources, "opencode");
  mkdirSync(output, { recursive: true });
  if (realpathSync(output) !== output) throw new Error("Linked OpenCode resource directory");
  const manifestPath = join(output, "manifest.json");
  rmSync(manifestPath, { force: true });
  const files = {};
  for (const [name, source] of Object.entries(sources)) {
    const relative = `integrations/opencode/${source}`;
    const path = join(root, relative);
    const bytes = git("cat-file", "blob", `${commit}:${relative}`);
    if (!bytes.length || !lstatSync(path).isFile() || !readFileSync(path).equals(bytes)) throw new Error(`Expected ${relative} from ${commit}`);
    const destination = join(output, name);
    rmSync(destination, { force: true });
    writeFileSync(destination, bytes, { flag: "wx" });
    files[name] = createHash("sha256").update(bytes).digest("hex");
  }
  const manifest = { schema: "OpenCodeSharedSessionManifestV1", source_commit: commit, files };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
};

export const stageDesktopInputs = (root, { stubMissing = false, target = hostTarget ?? "aarch64-apple-darwin" } = {}) => {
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
  if (target === "universal-apple-darwin") {
    const parts = Object.values(macSidecars).map((name) => join(root, "artifacts", name));
    const missing = parts.find((part) => !existsSync(part));
    if (missing !== undefined) throw new Error(`Desktop packaging needs ${missing}`);
    const universal = join(tauri, "binaries/connectd-universal-apple-darwin");
    mkdirSync(dirname(universal), { recursive: true });
    execFileSync("lipo", ["-create", "-output", universal, ...parts]);
    execFileSync("codesign", ["--sign", "-", "--force", "--timestamp=none", universal]);
    const runners = parts.map((part) => part.replace("connectd-", "connectd-runner-"));
    const runnerMissing = runners.find((part) => !existsSync(part));
    if (runnerMissing !== undefined) throw new Error(`Desktop packaging needs ${runnerMissing}`);
    mkdirSync(join(tauri, "resources"), { recursive: true });
    execFileSync("lipo", ["-create", "-output", join(tauri, "resources/connectd-runner"), ...runners]);
  } else if (sidecars[target] !== undefined) stage(join(root, "artifacts", sidecars[target]), `binaries/connectd-${target}`, placeholderBinary, 0o755);
  else throw new Error(`Desktop target must be one of ${[...Object.keys(sidecars), "universal-apple-darwin"].join(", ")}`);
  stage(join(root, "artifacts/conductor-runtime.cjs"), "resources/conductor-runtime.cjs", placeholderText);
  stage(join(root, "artifacts/conductor-runtime-manifest.json"), "resources/conductor-runtime-manifest.json", "{}\n");
  // The code runner's guard: package-daemon.mjs builds the Mac one, package-headless.mjs the others.
  if (target !== "universal-apple-darwin") stage(join(root, "artifacts", sidecars[target].replace("connectd-", "connectd-runner-")), "resources/connectd-runner", placeholderBinary, 0o755);
  // The connect and enclavis-connect commands ship in the app and run the app's own connectd.
  stage(join(root, "scripts/connect-command.sh"), "resources/bin/connect", placeholderBinary, 0o755);
  stage(join(root, "scripts/enclavis-connect-command.sh"), "resources/bin/enclavis-connect", placeholderBinary, 0o755);
  stageOpenCode(root);
  if (stubMissing) mkdirSync(join(tauri, "resources/licenses"), { recursive: true });
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const targetAt = process.argv.indexOf("--target");
  stageDesktopInputs(fileURLToPath(new URL("..", import.meta.url)), { stubMissing: process.argv.includes("--stub-missing"), target: targetAt === -1 ? undefined : process.argv[targetAt + 1] });
}
