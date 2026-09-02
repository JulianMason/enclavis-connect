import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { uiFiles } from "./ui-build-digest.mjs";
import { desktopBuildCommand } from "./desktop-build-command.mjs";

const root = new URL("..", import.meta.url).pathname;
const source = join(root, "apps/desktop/src");
const output = join(root, "apps/desktop/dist");
const cargoHome = resolve(process.env.CARGO_HOME ?? join(homedir(), ".cargo"));
const inheritedCargoProfileVars = Object.keys(process.env).filter((name) => name.startsWith("CARGO_PROFILE_"));
const inheritedTargetRustflagsVars = Object.keys(process.env).filter((name) => /^CARGO_TARGET_.*_RUSTFLAGS$/.test(name));
// Six compiler-selection variables are refused BY PRESENCE, mirrored from the
// guard's own environment check in scripts/lightweight-guard.mjs.  A wrapper is
// opaque to a text rule: the flag lives inside the wrapper, not in any variable
// value, so RUSTC_WRAPPER=/path/to/wrapper that appends
// `-C debug-assertions=on` switches DA on while the variable's value is just a
// path; RUSTC=/path/to/rustc and CARGO_BUILD_RUSTC select the compiler itself
// and are equally opaque.  RUSTC_WORKSPACE_WRAPPER and
// CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER are the config form of RUSTC_WRAPPER.
// Presence, not content, because the content tells you nothing.  This also
// refuses `sccache`, which is a legitimate wrapper; this build does not use one,
// and a release build is the wrong place to accept an opaque compiler.  This
// check runs before rmSync below, so a refused variable leaves the existing
// apps/desktop/dist contents untouched.
const compilerSelectionVars = ["RUSTC", "CARGO_BUILD_RUSTC", "RUSTC_WRAPPER", "CARGO_BUILD_RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER"];
const inheritedCompilerSelectionVars = compilerSelectionVars.filter((name) => Object.hasOwn(process.env, name));
if (Object.hasOwn(process.env, "RUSTFLAGS") || Object.hasOwn(process.env, "CARGO_ENCODED_RUSTFLAGS") || Object.hasOwn(process.env, "CARGO_BUILD_RUSTFLAGS") || inheritedCargoProfileVars.length || inheritedTargetRustflagsVars.length || inheritedCompilerSelectionVars.length) {
  const refused = [];
  if (Object.hasOwn(process.env, "RUSTFLAGS")) refused.push("RUSTFLAGS");
  if (Object.hasOwn(process.env, "CARGO_ENCODED_RUSTFLAGS")) refused.push("CARGO_ENCODED_RUSTFLAGS");
  if (Object.hasOwn(process.env, "CARGO_BUILD_RUSTFLAGS")) refused.push("CARGO_BUILD_RUSTFLAGS");
  refused.push(...inheritedTargetRustflagsVars);
  refused.push(...inheritedCargoProfileVars);
  refused.push(...inheritedCompilerSelectionVars);
  throw new Error(`Desktop packaging refuses inherited RUSTFLAGS, CARGO_ENCODED_RUSTFLAGS, CARGO_BUILD_RUSTFLAGS, CARGO_TARGET_*_RUSTFLAGS, CARGO_PROFILE_*, or compiler-selection (RUSTC, CARGO_BUILD_RUSTC, RUSTC_WRAPPER, CARGO_BUILD_RUSTC_WRAPPER, RUSTC_WORKSPACE_WRAPPER, CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER) variables (refused: ${refused.join(", ")}); profile/flag overrides belong in the manifest, not the ambient environment, and a compiler wrapper is opaque to a text rule (this also refuses sccache, which is legitimate, but a release build is the wrong place to accept an opaque compiler)`);
}
if (!existsSync(join(root, "THIRD_PARTY_NOTICES")) || !existsSync(join(root, "docs/source/tauri-rust-license-inventory.json"))) throw new Error("Desktop packaging requires generated runtime and Tauri/Rust licence notices");
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
for (const name of uiFiles) cpSync(join(source, name), join(output, name));
cpSync(join(root, "THIRD_PARTY_NOTICES"), join(root, "apps/desktop/src-tauri/THIRD_PARTY_NOTICES"));
cpSync(join(root, "LICENSE"), join(root, "apps/desktop/src-tauri/LICENSE"));
const seaNode = execFileSync(process.execPath, [join(root, "scripts/verify-node-runtime.mjs"), "--path"], { cwd: root, encoding: "utf8" }).trim();
cpSync(join(dirname(seaNode), "..", "LICENSE"), join(root, "apps/desktop/src-tauri/NODE_RUNTIME_LICENSE"));
mkdirSync(join(root, "apps/desktop/src-tauri/binaries"), { recursive: true });
cpSync(join(root, "artifacts/connectd-macos-arm64"), join(root, "apps/desktop/src-tauri/binaries/connectd-aarch64-apple-darwin"));
cpSync(join(root, "artifacts/conductor-runtime.cjs"), join(root, "apps/desktop/src-tauri/resources/conductor-runtime.cjs"));
cpSync(join(root, "artifacts/conductor-runtime-manifest.json"), join(root, "apps/desktop/src-tauri/resources/conductor-runtime-manifest.json"));
// Tauri can reuse an existing release bundle after Cargo reports success,
// leaving the app's external sidecar older than the freshly staged binary.
// This directory is generated output; clearing it forces Tauri to restage and
// codesign the current sidecar as part of this build.
const releaseBundle = join(root, "apps/desktop/src-tauri/target/release/bundle");
rmSync(releaseBundle, { recursive: true, force: true });
// The shipping Tauri CLI command is data from scripts/desktop-build-command.mjs.
// Spread the imported executable, argument array and environment into the single
// execFileSync so the guard can assert the real values the build uses.  Do not
// add a third execFileSync call site here: the rule in
// scripts/desktop-shipping-rules.mjs bounds this file to exactly two
// execFileSync call sites and pins what each one passes.  One passes
// scripts/verify-node-runtime.mjs and one spreads desktopBuildCommand.buildArgs.
// The rule counts call sites: it does not stop every sidestep, it fails a third
// spawn on the count alone whatever it names and however it builds its array.
execFileSync(desktopBuildCommand.executable, desktopBuildCommand.buildArgs(root), { cwd: root, stdio: "inherit", env: { ...process.env, ...desktopBuildCommand.buildEnv(cargoHome) } });
