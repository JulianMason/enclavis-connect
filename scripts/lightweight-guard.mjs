import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { uiFiles } from "./ui-build-digest.mjs";

const root = process.argv[2] ?? new URL("..", import.meta.url).pathname;
const failures = [];
const read = (path) => readFileSync(join(root, path), "utf8");
const fail = (message) => failures.push(message);

const asyncExports = new Map();
const exportedAsyncNames = (path) => {
  if (asyncExports.has(path)) return asyncExports.get(path);
  const content = readFileSync(path, "utf8");
  const names = new Set([...content.matchAll(/export\s+(?:const|let)\s+(\w+)\s*=\s*async\b|export\s+async\s+function\s+(\w+)\s*\(/g)].map((match) => match[1] ?? match[2]));
  asyncExports.set(path, names);
  return names;
};

const importedAsyncNames = (path, content) => {
  const names = new Set();
  for (const match of content.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']/g)) {
    const importedPath = join(dirname(path), match[2]);
    if (!existsSync(importedPath)) continue;
    const asyncNames = exportedAsyncNames(importedPath);
    for (const specifier of match[1].split(",")) {
      const [imported, local = imported] = specifier.trim().split(/\s+as\s+/);
      if (asyncNames.has(imported)) names.add(local);
    }
  }
  return names;
};

const scriptFiles = [];
const walkScripts = (directory) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walkScripts(path);
    else if (entry.name.endsWith(".mjs") && path !== new URL(import.meta.url).pathname) scriptFiles.push(path);
  }
};
walkScripts(join(root, "scripts"));
for (const path of scriptFiles) {
  const content = readFileSync(path, "utf8");
  const asyncNames = new Set([
    ...[...content.matchAll(/(?:const|let)\s+(\w+)\s*=\s*async\s*(?:\([^)]*\)|\w+)\s*=>|async\s+function\s+(\w+)\s*\(/g)].map((match) => match[1] ?? match[2]),
    ...importedAsyncNames(path, content),
  ]);
  for (const name of asyncNames) {
    for (const [index, line] of content.split("\n").entries()) {
      const call = new RegExp(`\\b${name}\\s*\\(`);
      const match = call.exec(line);
      if (!match || new RegExp(`(?<!\\.)[.?]\\s*${name}\\s*\\(`).test(line) || new RegExp(`(?:const|let)\\s+${name}\\s*=\\s*async|async\\s+function\\s+${name}\\s*\\(`).test(line) || new RegExp(`^\\s*(?:async\\s+)?${name}\\s*\\(`).test(line) || new RegExp(`=>\\s*${name}\\s*\\(`).test(line)) continue;
      if (path.endsWith("/bounded-io.mjs") && /termination\s*\?\?=\s*terminateOwnedChild\s*\(/.test(line)) continue;
      const beforeCall = line.slice(0, match.index);
      if (!/\bawait\s*$/.test(beforeCall) && !/\breturn\s*$/.test(beforeCall)) {
        fail(`${relative(root, path)}:${index + 1}: async ${name} call must be awaited`);
      }
    }
  }
}

const cargo = read("apps/desktop/src-tauri/Cargo.toml");
for (const [key, value] of [["codegen-units", "1"], ["lto", "true"], ["opt-level", '"s"'], ["panic", '"abort"'], ["strip", "true"]]) {
  if (!new RegExp(`^${key}\\s*=\\s*${value.replaceAll('"', '\\"')}\\s*$`, "m").test(cargo)) fail(`Cargo release profile must set ${key}=${value}`);
}
const config = JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json"));
if (config.build?.removeUnusedCommands !== true) fail("Tauri removeUnusedCommands must remain enabled");
if (config.bundle?.createUpdaterArtifacts !== false) fail("Tauri updater artifacts are forbidden in C0");
if (JSON.stringify(config.bundle?.targets) !== JSON.stringify(["app", "dmg"])) fail("C0 Tauri targets must be app and dmg only");
if (JSON.stringify(config.bundle?.externalBin) !== JSON.stringify(["binaries/connectd"])) fail("C0 Tauri must have exactly one connectd sidecar");
if (JSON.stringify(config.bundle?.icon) !== JSON.stringify([])) fail("C0 Tauri must not package generated icon resources");
if (config.bundle?.resources?.some((resource) => /updater|telemetry|watch|tray/i.test(resource))) fail("unnecessary Tauri resources are forbidden");
if (existsSync(join(root, "apps/desktop/src-tauri/icon.svg"))) fail("superseded Tauri icon source must not be present");
if (/tray|updater|telemetry|notify|file.?watch/i.test(cargo)) fail("unnecessary Tauri plugins/features are forbidden");
// Semantic Tauri plugin dependency rule: driven by `cargo metadata`, which
// resolves real package identity, renames, optionality and the full feature
// closure.  Lexical TOML parsing cannot do this and was trivially evadable
// (table-form deps, `package =` renames, comments and feature paths all
// bypassed the old per-line regex).
const manifestPath = join(root, "apps/desktop/src-tauri/Cargo.toml");
const metadataOptions = { encoding: "utf8", maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] };
let metadata;
try {
  metadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--offline", "--manifest-path", manifestPath], metadataOptions));
} catch {
  try {
    metadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--manifest-path", manifestPath], metadataOptions));
  } catch (error) {
    const detail = error instanceof Error ? (error.stderr?.toString().trim() || error.message) : String(error);
    fail(`cargo metadata failed: ${detail}`);
  }
}
if (metadata) {
  const rootPackage = metadata.packages.find((pkg) => metadata.workspace_members.includes(pkg.id) && pkg.name === "enclavis-connect-desktop");
  if (!rootPackage) fail("cargo metadata did not expose the enclavis-connect-desktop root package");
  // Invariant 1: the default resolve contains neither wdio crate, including
  // transitively.  This is the single check that most directly encodes the
  // invariant that the WebDriver server is absent from every default build.
  for (const pkg of metadata.packages) {
    if (pkg.name === "tauri-plugin-wdio" || pkg.name === "tauri-plugin-wdio-webdriver") {
      fail(`${pkg.name} must not appear in the default dependency resolve (it is only allowed behind the non-default wdio feature)`);
    }
  }
  // Invariant 2: every declared dependency whose resolved package name matches
  // tauri-plugin-* must be one of the two allowed names AND have optional: true.
  // Check the resolved package name (dep.name), not the dependency key, so a
  // `package = "..."` rename cannot disguise a forbidden crate behind an
  // allowed key.
  for (const dep of rootPackage.dependencies) {
    if (!/^tauri-plugin-/.test(dep.name)) continue;
    if (dep.name !== "tauri-plugin-wdio" && dep.name !== "tauri-plugin-wdio-webdriver") {
      fail(`unnecessary Tauri plugin dependency: ${dep.name}`);
    } else if (!dep.optional) {
      fail(`${dep.name} must be declared optional = true`);
    }
  }
  // Invariant 3: no feature path reachable from default enables wdio.  Walk the
  // feature map transitively rather than string-matching `default = [`.
  const visited = new Set();
  const stack = [...(rootPackage.features["default"] ?? [])];
  while (stack.length) {
    const entry = stack.pop();
    if (visited.has(entry)) continue;
    visited.add(entry);
    const depMatch = entry.match(/^dep:(.+)$/);
    const slashMatch = entry.match(/^([^/]+)\/(.+)$/);
    const refName = depMatch ? depMatch[1] : slashMatch ? slashMatch[1] : entry;
    if (refName === "tauri-plugin-wdio" || refName === "tauri-plugin-wdio-webdriver") {
      fail(`default feature path enables wdio dependency: ${entry}`);
    }
    if (!depMatch && !slashMatch && Array.isArray(rootPackage.features[entry])) {
      stack.push(...rootPackage.features[entry]);
    }
  }
}

const refresh = read("apps/desktop/src/refresh-controller.js");
const app = read("apps/desktop/src/app.js");
if (!/isActive:\s*\(\)\s*=>\s*document\.visibilityState\s*===\s*["']visible["']\s*&&\s*document\.hasFocus\(\)/.test(app) || !/if\s*\(\s*!active\(\)\s*\|\|\s*inFlight\s*\)\s*return\s+false/.test(refresh)) fail("shared UI must gate refresh on visible active state and in-flight state");
if (!/DEFAULT_VISIBLE_INTERVAL_MS = 15_000/.test(refresh) || !/DEFAULT_MAX_BACKOFF_MS = 60_000/.test(refresh)) fail("shared UI refresh cadence must be bounded at 15s/60s");
for (const path of ["apps/desktop/src/app.js", "apps/desktop/src/render.js", "apps/desktop/src/refresh-controller.js"]) {
  const content = read(path);
  if (/setInterval\s*\(/.test(content)) fail(`${path}: unconditional interval polling is forbidden`);
  if (/setTimeout\s*\([^,]+,\s*(?:[0-9]{1,3}|[1-9][0-9]{0,2})\s*\)/.test(content)) fail(`${path}: sub-second polling is forbidden`);
}

const source = Object.fromEntries(uiFiles.map((name) => [name, read(`apps/desktop/src/${name}`)]));
for (const destination of ["packages/connect/dist/ui", "apps/desktop/dist"]) {
  if (!existsSync(join(root, destination))) continue;
  for (const name of uiFiles) {
    const path = join(root, destination, name);
    if (!existsSync(path) || readFileSync(path, "utf8") !== source[name]) fail(`${destination}/${name} differs from the shared UI source`);
  }
  const extra = readdirSync(join(root, destination)).filter((name) => !uiFiles.includes(name));
  if (extra.length) fail(`${destination} contains duplicate or unapproved UI assets: ${extra.join(", ")}`);
}

if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log("lightweight guard clean: stable release profile, thin host, shared idle UI");
