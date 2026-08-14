import { chmodSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const source = join(root, "apps/desktop/src");
const output = join(root, "apps/desktop/dist");
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
cpSync(source, output, { recursive: true });
mkdirSync(join(root, "apps/desktop/src-tauri/resources"), { recursive: true });
cpSync(join(root, "artifacts/connectd-macos-arm64"), join(root, "apps/desktop/src-tauri/resources/connectd-macos-arm64"));
chmodSync(join(root, "apps/desktop/src-tauri/resources/connectd-macos-arm64"), 0o755);
execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "icon", join(root, "apps/desktop/src-tauri/icon.svg"), "--output", join(root, "apps/desktop/src-tauri/icons")], { cwd: root, stdio: "inherit" });
execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "build", "--config", join(root, "apps/desktop/src-tauri/tauri.conf.json")], { cwd: root, stdio: "inherit" });
