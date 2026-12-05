import { fileURLToPath } from "node:url";
import { existsSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { desktopBuildCommand } from "./desktop-build-command.mjs";
import { stageDesktopInputs } from "./stage-desktop-inputs.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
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
if (!existsSync(join(root, "apps/web/dist/index.html"))) throw new Error("shared web UI is not built; run pnpm run build:web before packaging Desktop");
// --target aarch64-apple-darwin|x86_64-apple-darwin|universal-apple-darwin; the host when absent.
const targetAt = process.argv.indexOf("--target");
const target = targetAt === -1 ? undefined : process.argv[targetAt + 1];
stageDesktopInputs(root, { target });
// Tauri can reuse an existing release bundle after Cargo reports success,
// leaving the app's external sidecar older than the freshly staged binary.
// This directory is generated output; clearing it forces Tauri to restage and
// codesign the current sidecar as part of this build.
const releaseBundle = join(root, "apps/desktop/src-tauri/target", ...(target === undefined ? [] : [target]), "release/bundle");
rmSync(releaseBundle, { recursive: true, force: true });
// The shipping command is data from scripts/desktop-build-command.mjs, which
// scripts/lightweight-guard.mjs asserts.
execFileSync(desktopBuildCommand.executable, desktopBuildCommand.buildArgs(root, target), { cwd: root, stdio: "inherit", env: { ...process.env, ...desktopBuildCommand.buildEnv(cargoHome) } });
