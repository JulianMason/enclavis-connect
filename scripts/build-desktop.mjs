import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { uiFiles } from "./ui-build-digest.mjs";

const root = new URL("..", import.meta.url).pathname;
const source = join(root, "apps/desktop/src");
const output = join(root, "apps/desktop/dist");
const cargoHome = resolve(process.env.CARGO_HOME ?? join(homedir(), ".cargo"));
const inheritedCargoProfileVars = Object.keys(process.env).filter((name) => name.startsWith("CARGO_PROFILE_"));
const inheritedTargetRustflagsVars = Object.keys(process.env).filter((name) => /^CARGO_TARGET_.*_RUSTFLAGS$/.test(name));
if (Object.hasOwn(process.env, "RUSTFLAGS") || Object.hasOwn(process.env, "CARGO_ENCODED_RUSTFLAGS") || Object.hasOwn(process.env, "CARGO_BUILD_RUSTFLAGS") || inheritedCargoProfileVars.length || inheritedTargetRustflagsVars.length) {
  const refused = [];
  if (Object.hasOwn(process.env, "RUSTFLAGS")) refused.push("RUSTFLAGS");
  if (Object.hasOwn(process.env, "CARGO_ENCODED_RUSTFLAGS")) refused.push("CARGO_ENCODED_RUSTFLAGS");
  if (Object.hasOwn(process.env, "CARGO_BUILD_RUSTFLAGS")) refused.push("CARGO_BUILD_RUSTFLAGS");
  refused.push(...inheritedTargetRustflagsVars);
  refused.push(...inheritedCargoProfileVars);
  throw new Error(`Desktop packaging refuses inherited RUSTFLAGS, CARGO_ENCODED_RUSTFLAGS, CARGO_BUILD_RUSTFLAGS, CARGO_TARGET_*_RUSTFLAGS, or CARGO_PROFILE_* variables (refused: ${refused.join(", ")}); profile/flag overrides belong in the manifest, not the ambient environment`);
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
execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "build", "--config", join(root, "apps/desktop/src-tauri/tauri.conf.json")], { cwd: root, stdio: "inherit", env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry` } });
