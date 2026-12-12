// Refreshes vendor/opencode from an OpenCode checkout at a release tag. Usage:
//   node scripts/opencode-vendor.mjs <checkout>
// Copies the web app and the workspace packages it builds from, without their tests, records the
// tag and commit in vendor/opencode/UPSTREAM.json, then prunes bun.lock to the copied packages so
// the phone build can install with a frozen lock. Apply apps/phone/patches after each refresh.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const checkout = resolve(process.argv[2] ?? "");
const target = resolve(new URL("../vendor/opencode", import.meta.url).pathname);
const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
const tag = git("describe", "--tags", "--exact-match");
const commit = git("rev-parse", "HEAD");
const packages = ["ai", "app", "client", "gui-plugins", "http-recorder", "httpapi-codegen", "patchmark", "plugin", "plugin-browser", "protocol", "schema", "script", "session-ui", "theme", "ui", "util"];
const rootFiles = ["LICENSE", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json"];
const skippedDirectories = new Set(["node_modules", "test", "tests", "e2e", "test-browser", "component-tests", "perf", "examples", ".turbo", "dist"]);
const skippedFile = /\.(test|spec)\.tsx?$/;

rmSync(target, { recursive: true, force: true });
for (const file of rootFiles) cpSync(join(checkout, file), join(target, file));
cpSync(join(checkout, "patches"), join(target, "patches"), { recursive: true });
for (const name of packages) {
  cpSync(join(checkout, "packages", name), join(target, "packages", name), {
    recursive: true,
    filter: (source) => !skippedDirectories.has(basename(source)) && !skippedFile.test(source),
  });
}
writeFileSync(join(target, "UPSTREAM.json"), `${JSON.stringify({
  repository: "https://github.com/anomalyco/opencode",
  tag,
  commit,
  license: "MIT",
  packages: packages.map((name) => `packages/${name}`),
  removed: "tests, end to end suites and examples; bun.lock pruned to these packages",
}, null, 2)}\n`);
execFileSync("bun", ["install", "--ignore-scripts", "--lockfile-only"], { cwd: target, stdio: "inherit" });
if (!existsSync(join(target, "bun.lock"))) throw new Error("bun did not write a lock");
console.log(`vendored OpenCode ${tag} (${commit}); ${readFileSync(join(target, "bun.lock"), "utf8").length} byte lock`);
