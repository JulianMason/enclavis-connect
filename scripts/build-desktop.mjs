import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const source = join(root, "apps/desktop/src");
const output = join(root, "apps/desktop/dist");
if (!existsSync(join(root, "THIRD_PARTY_NOTICES")) || !existsSync(join(root, "docs/source/tauri-rust-license-inventory.json"))) throw new Error("Desktop packaging requires generated runtime and Tauri/Rust licence notices");
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
cpSync(source, output, { recursive: true });
cpSync(join(root, "THIRD_PARTY_NOTICES"), join(root, "apps/desktop/src-tauri/THIRD_PARTY_NOTICES"));
cpSync(join(root, "LICENSE"), join(root, "apps/desktop/src-tauri/LICENSE"));
const seaNode = execFileSync(process.execPath, [join(root, "scripts/verify-node-runtime.mjs"), "--path"], { cwd: root, encoding: "utf8" }).trim();
cpSync(join(dirname(seaNode), "..", "LICENSE"), join(root, "apps/desktop/src-tauri/NODE_RUNTIME_LICENSE"));
mkdirSync(join(root, "apps/desktop/src-tauri/binaries"), { recursive: true });
cpSync(join(root, "artifacts/connectd-macos-arm64"), join(root, "apps/desktop/src-tauri/binaries/connectd-aarch64-apple-darwin"));
execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "icon", join(root, "apps/desktop/src-tauri/icon.svg"), "--output", join(root, "apps/desktop/src-tauri/icons")], { cwd: root, stdio: "inherit" });
execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "build", "--config", join(root, "apps/desktop/src-tauri/tauri.conf.json")], { cwd: root, stdio: "inherit" });
