// Builds the headless Connect tarball for one platform: the daemon as a single executable on that
// platform's pinned Node, the enclavis-connect and connect commands, and the licences.
// Usage: node scripts/package-headless.mjs --target darwin-arm64|darwin-x64|linux-arm64|linux-x64|win32-x64 [--node-archive PATH]
// Run after pnpm run package:daemon, on macOS (bsdtar and codesign) or Linux (GNU tar). win32-x64 also builds on Windows and makes a zip.
// When no archive is given, the official Node archive and SHASUMS256.txt are downloaded from nodejs.org.
// The archive is refused unless its SHA-256 matches both that file and the pin.
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const option = (name) => { const at = process.argv.indexOf(name); return at === -1 ? undefined : process.argv[at + 1]; };
const fail = (message) => { console.error(`package-headless: ${message}`); process.exit(1); };
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const pins = JSON.parse(readFileSync(join(root, "sources/runtime-pins.json"), "utf8"));
const target = option("--target");
const pin = pins.headless_node[target];
if (typeof target !== "string" || target === "note" || pin === undefined) fail(`--target must be one of ${Object.keys(pins.headless_node).filter((key) => key !== "note").join(", ")}`);
const cache = join(root, ".cache/public-sources");
const official = `https://nodejs.org/dist/v${pins.node.version}`;
const download = (url, path) => { if (!existsSync(path)) { mkdirSync(cache, { recursive: true }); execFileSync("curl", ["-fsSL", url, "-o", `${path}.part`]); renameSync(`${path}.part`, path); } };
const archive = option("--node-archive") ?? join(cache, pin.archive);
if (option("--node-archive") === undefined) download(`${official}/${pin.archive}`, archive);
const nodeSums = join(cache, `node-v${pins.node.version}-SHASUMS256.txt`);
download(`${official}/SHASUMS256.txt`, nodeSums);
const listed = readFileSync(nodeSums, "utf8").split("\n").find((line) => line.endsWith(`  ${pin.archive}`))?.split("  ")[0];
if (listed !== pin.sha256) fail(`the official SHASUMS256.txt lists ${listed ?? "nothing"} for ${pin.archive}, but the pin is ${pin.sha256}. Nothing was built.`);
const archiveDigest = sha(archive);
if (archiveDigest !== pin.sha256) fail(`Node archive digest mismatch for ${target}: expected ${pin.sha256}, got ${archiveDigest}. Nothing was built.`);

const artifacts = join(root, "artifacts");
const needed = ["connectd-sea-entry.cjs", "conductor-runtime.cjs", "conductor-runtime-manifest.json", "opencode-plugin-runtime.json", "opencode-plugin-runtime-manifest.json"];
for (const name of needed) if (!existsSync(join(artifacts, name))) fail(`artifacts/${name} is missing: run pnpm run package:daemon first`);
const version = JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8")).version;
const name = `enclavis-connect-${version}-${target}`;
const work = join(artifacts, `headless-work-${target}`);
const stage = join(work, name);
rmSync(work, { recursive: true, force: true });
mkdirSync(join(stage, "bin"), { recursive: true });

const windows = target.startsWith("win32");
// bsdtar reads and writes zip; on Windows it is the one in System32, not a GNU tar earlier on PATH.
const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const nodeTop = pin.archive.replace(/\.tar\.gz$|\.zip$/, "");
const nodeEntry = windows ? `${nodeTop}/node.exe` : `${nodeTop}/bin/node`;
execFileSync(tar, ["-xf", archive, "-C", work, nodeEntry, `${nodeTop}/LICENSE`]);
const targetNode = join(work, nodeEntry);
// The Windows archive carries the same LICENSE text with CRLF line ends, so it has its own digest.
if (sha(join(work, nodeTop, "LICENSE")) !== (pin.license_sha256 ?? pins.node.license_sha256)) fail("Node runtime LICENSE digest mismatch");

const darwin = target.startsWith("darwin");
const host = target === `${process.platform}-${process.arch}`;
// The blob needs a Node of the same version: the target's own Node on its host, else the verified macOS one.
const seaNode = host && !darwin ? targetNode : execFileSync(process.execPath, [join(root, "scripts/verify-node-runtime.mjs"), "--path"], { encoding: "utf8" }).trim();
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const extension = join(root, "packages/connect/src/runtime/pi-connect-extension.mjs");
const entries = [
  { path: "artifacts/connectd-sea-entry.cjs", sha256: sha(join(artifacts, "connectd-sea-entry.cjs")) },
  { path: "artifacts/conductor-runtime.cjs", sha256: sha(join(artifacts, "conductor-runtime.cjs")) },
  { path: "artifacts/opencode-plugin-runtime.json", sha256: sha(join(artifacts, "opencode-plugin-runtime.json")) },
  { path: "packages/connect/src/runtime/pi-connect-extension.mjs", sha256: sha(extension) },
  { path: `runtime/node-${target}`, sha256: sha(targetNode) },
];
const identity = join(work, "runtime-build-identity.json");
writeFileSync(identity, `${JSON.stringify({ schema: "EnclavisBuildIdentityV1", source_commit: sourceCommit, executable_digest: createHash("sha256").update(JSON.stringify(entries)).digest("hex") })}\n`);
const blob = join(work, "connectd.blob");
const config = join(work, "sea-config.json");
// A blob made for another platform cannot carry this host's V8 code cache (Node SEA docs).
writeFileSync(config, JSON.stringify({ main: join("artifacts", "connectd-sea-entry.cjs"), mainFormat: "commonjs", output: blob, execArgv: ["--jitless", "--disable-sigusr1"], assets: { "pi-connect-extension.mjs": extension, "runtime-build-identity.json": identity, "conductor-runtime-manifest.json": join(artifacts, "conductor-runtime-manifest.json"), "opencode-plugin-runtime.json": join(artifacts, "opencode-plugin-runtime.json"), "opencode-plugin-runtime-manifest.json": join(artifacts, "opencode-plugin-runtime-manifest.json") }, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: host }, null, 2));
execFileSync(seaNode, ["--jitless", "--experimental-sea-config", config], { cwd: root, stdio: "inherit" });

const daemon = join(stage, windows ? "connectd.exe" : "connectd");
copyFileSync(targetNode, daemon);
chmodSync(daemon, 0o755);
if (darwin) try { execFileSync("codesign", ["--remove-signature", daemon], { stdio: "ignore" }); } catch { /* an unsigned Node has no signature to remove */ }
execFileSync(process.execPath, [join(root, "node_modules/postject/dist/cli.js"), daemon, "NODE_SEA_BLOB", blob, "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", ...(darwin ? ["--macho-segment-name", "NODE_SEA"] : [])], { cwd: root, stdio: "inherit" });
if (darwin) execFileSync("codesign", ["--sign", "-", "--force", "--timestamp=none", daemon], { stdio: "inherit" });
if (readFileSync(daemon).includes(Buffer.from(root, "utf8"))) fail("packaged daemon contains absolute repository-path bytes");
// The Intel and Linux desktop builds bundle this same daemon as their sidecar. Windows has no desktop build yet.
if (target !== "darwin-arm64" && !windows) copyFileSync(daemon, join(artifacts, `connectd-${target.replace("darwin", "macos")}`));

// connectd-runner holds the code runner on Linux and Windows and ends it with the daemon on a Mac
// (apps/daemon/runner/connectd-runner.rs). Linux and Windows build it with their own rustc, so they
// build on their own system; on Linux the C library is linked in, so one build runs on any glibc, the
// Docker image's older one too. It is not position independent, so it has no dynamic section: the
// AppImage build (linuxdeploy) skips such a file, where it moves a static-pie one's and breaks it.
// A Mac builds either Mac target.
if (!host && !darwin) fail(`build ${target} on ${target}: its code runner guard is built with that system's rustc`);
const helper = join(stage, windows ? "connectd-runner.exe" : "connectd-runner");
const flags = darwin ? ["--target", target === "darwin-x64" ? "x86_64-apple-darwin" : "aarch64-apple-darwin"] : windows ? [] : ["-C", "target-feature=+crt-static", "-C", "relocation-model=static"];
execFileSync("rustc", ["--edition", "2021", "-O", ...flags, "apps/daemon/runner/connectd-runner.rs", "-o", helper], { cwd: root, stdio: "inherit" });
if (windows) rmSync(join(stage, "connectd-runner.pdb"), { force: true });
if (!windows) copyFileSync(helper, join(artifacts, `connectd-runner-${target.replace("darwin", "macos")}`));
copyFileSync(join(artifacts, "conductor-runtime.cjs"), join(stage, "conductor-runtime.cjs"));
copyFileSync(join(artifacts, "conductor-runtime-manifest.json"), join(stage, "conductor-runtime-manifest.json"));
copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));
copyFileSync(join(work, nodeTop, "LICENSE"), join(stage, "NODE_RUNTIME_LICENSE"));
copyFileSync(join(root, "packages/connect/THIRD_PARTY_NOTICES"), join(stage, "THIRD_PARTY_NOTICES"));
const shim = (mode, about) => `@echo off\r\nrem ${about}\r\nrem It runs the connectd.exe beside this folder with the arguments as given.\r\n"%~dp0..\\connectd.exe" ${mode} %*\r\n`;
const command = (mode, about) => `#!/bin/sh\n# ${about}\n# It runs the connectd beside this folder, following links so a linked command works too.\nself=$(realpath "$0" 2>/dev/null || printf '%s' "$0")\nexec "$(dirname "$self")/../connectd" ${mode} "$@"\n`;
const commands = [["enclavis-connect", "owner", "enclavis-connect: the owner's command line (status, service, control, team, relay, token, docs)."], ["connect", "cli", "connect: the command line agents and scripts use."]];
for (const [file, mode, about] of commands) {
  if (windows) writeFileSync(join(stage, "bin", `${file}.cmd`), shim(mode, about));
  else writeFileSync(join(stage, "bin", file), command(mode, about), { mode: 0o755 });
}
// The file a tester double clicks, and the script it runs (docs/platforms/windows.md, Setup).
const crlf = (file) => readFileSync(join(root, "packaging/windows", file), "utf8").replace(/\r?\n/g, "\r\n");
if (windows) {
  writeFileSync(join(stage, "Setup Enclavis Connect.cmd"), crlf("Setup Enclavis Connect.cmd"));
  writeFileSync(join(stage, "bin", "setup.ps1"), crlf("setup.ps1"));
}

const out = join(artifacts, "headless");
const tarball = join(out, windows ? `${name}.zip` : `${name}.tar.gz`);
mkdirSync(out, { recursive: true });
if (windows) { rmSync(tarball, { force: true }); execFileSync(tar, [...(process.platform === "darwin" ? ["--no-mac-metadata"] : []), "-a", "-cf", tarball, "-C", work, name], { env: { ...process.env, COPYFILE_DISABLE: "1" } }); }
else {
  const owner = process.platform === "darwin" ? ["--no-mac-metadata", "--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root"] : ["--owner=root:0", "--group=root:0", "--numeric-owner"];
  execFileSync("tar", [...owner, "-czf", tarball, "-C", work, name], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
}
rmSync(work, { recursive: true, force: true });
const sums = readdirSync(out).filter((file) => file.endsWith(".tar.gz") || file.endsWith(".zip")).sort().map((file) => `${sha(join(out, file))}  ${file}\n`).join("");
writeFileSync(join(out, "SHA256SUMS"), sums);
console.log(`created ${tarball} sha256=${sha(tarball)}`);
