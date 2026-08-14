import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const source = join(root, "apps/desktop/src");
const output = join(root, "apps/desktop/dist");
if (!existsSync(join(root, "THIRD_PARTY_NOTICES")) || !existsSync(join(root, "docs/source/tauri-rust-license-inventory.json"))) throw new Error("Desktop packaging requires generated runtime and Tauri/Rust licence notices");
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
cpSync(source, output, { recursive: true });
cpSync(join(root, "THIRD_PARTY_NOTICES"), join(root, "apps/desktop/src-tauri/THIRD_PARTY_NOTICES"));
mkdirSync(join(root, "apps/desktop/src-tauri/binaries"), { recursive: true });
cpSync(join(root, "artifacts/connectd-macos-arm64"), join(root, "apps/desktop/src-tauri/binaries/connectd-aarch64-apple-darwin"));
execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "icon", join(root, "apps/desktop/src-tauri/icon.svg"), "--output", join(root, "apps/desktop/src-tauri/icons")], { cwd: root, stdio: "inherit" });
execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "build", "--config", join(root, "apps/desktop/src-tauri/tauri.conf.json")], { cwd: root, stdio: "inherit" });
