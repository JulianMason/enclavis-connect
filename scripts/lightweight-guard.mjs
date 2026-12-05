// Keeps the unauthenticated wdio WebDriver plugin out of every shipping build,
// and keeps the release profile and shared UI in the shape the release expects.
// The wdio plugin is optional, behind the non-default `wdio` feature, registered
// only under debug_assertions, and lib.rs lines 1 and 2 fail the compile if the
// feature ever meets a shipping or non-debug build. Every rule below protects
// one of those facts.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { desktopBuildCommand } from "./desktop-build-command.mjs";

const root = process.argv[2] ?? new URL("..", import.meta.url).pathname;
const tauriRoot = join(root, "apps/desktop/src-tauri");
const failures = [];
const fail = (message) => failures.push(message);
const wdioCrates = new Set(["tauri-plugin-wdio", "tauri-plugin-wdio-webdriver"]);

// An ambient compiler flag, profile override or compiler wrapper can switch
// debug_assertions on for a release build. scripts/build-desktop.mjs refuses the same set.
for (const name of Object.keys(process.env)) {
  if (/^(RUSTFLAGS|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_RUSTFLAGS|RUSTC|CARGO_BUILD_RUSTC|(CARGO_BUILD_)?RUSTC(_WORKSPACE)?_WRAPPER)$|^CARGO_PROFILE_|^CARGO_TARGET_.*_RUSTFLAGS$/.test(name)) fail(`${name} is set; compiler and profile overrides are refused by presence`);
}
for (const dir of ["apps/desktop/src-tauri/.cargo", "apps/desktop/.cargo", "apps/.cargo", ".cargo"]) {
  for (const file of ["config.toml", "config"]) if (existsSync(join(root, dir, file))) fail(`${dir}/${file}: cargo configuration is refused; it can change the release profile or rustflags`);
}

// A profile that sets debug-assertions or inherits from dev disarms the backstop.
const cargo = readFileSync(join(tauriRoot, "Cargo.toml"), "utf8");
if (/debug[-_]assertions|inherits|\\|"""|'''/.test(cargo)) fail("apps/desktop/src-tauri/Cargo.toml: debug-assertions, inherits, escapes and multiline strings are refused");
for (const line of cargo.split("\n")) if (/^\s*\[+\s*["']?profile/.test(line) && line.trim() !== "[profile.release]") fail(`apps/desktop/src-tauri/Cargo.toml: only [profile.release] may be declared (found ${line.trim()})`);
if (!cargo.split("\n").some((line) => line.trim() === "[profile.release]")) fail("apps/desktop/src-tauri/Cargo.toml: [profile.release] is missing");

// Ask cargo, not the text: no default or non-wdio feature may reach a wdio crate.
const metadata = (...args) => {
  try {
    return JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--offline", "--locked", "--manifest-path", join(tauriRoot, "Cargo.toml"), ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }));
  } catch (error) {
    fail(`cargo metadata ${args.join(" ")} failed: ${error.stderr?.toString().trim() || error.message}`);
    return undefined;
  }
};
const reachesWdio = (resolved) => resolved?.packages.some((pkg) => wdioCrates.has(pkg.name));
const resolved = metadata();
const desktop = resolved?.packages.find((pkg) => pkg.name === "enclavis-connect-desktop");
if (resolved && !desktop) fail("cargo metadata did not expose enclavis-connect-desktop");
if (reachesWdio(resolved)) fail("the default dependency resolve reaches a wdio crate");
for (const dep of desktop?.dependencies ?? []) {
  if (wdioCrates.has(dep.name) && (!dep.optional || dep.rename)) fail(`${dep.name} must be optional and not renamed`);
}
const otherFeatures = Object.keys(desktop?.features ?? {}).filter((name) => name !== "wdio");
if (otherFeatures.length && reachesWdio(metadata("--no-default-features", "--features", otherFeatures.join(",")))) fail(`features ${otherFeatures.join(",")} reach a wdio crate; only the wdio feature may`);

// The backstop must sit at the top of lib.rs, and each registration must sit under the debug gate.
const backstop = [
  '#[cfg(all(feature = "wdio", any(feature = "shipping", not(debug_assertions))))]',
  'const WDIO_TEST_FEATURE_MUST_NEVER_REACH_A_RELEASE_BUILD: () = "the wdio test feature must never be enabled in a shipping or non-debug build";',
];
const gate = '#[cfg(all(debug_assertions, feature = "wdio"))]';
const libLines = readFileSync(join(tauriRoot, "src/lib.rs"), "utf8").split("\n");
if (libLines[0] !== backstop[0] || libLines[1] !== backstop[1]) fail("apps/desktop/src-tauri/src/lib.rs: lines 1 and 2 must be the wdio compile backstop");
for (const file of readdirSync(join(tauriRoot, "src")).filter((name) => name.endsWith(".rs"))) {
  const lines = readFileSync(join(tauriRoot, "src", file), "utf8").split("\n");
  lines.forEach((line, index) => {
    if (/tauri_plugin_wdio/.test(line) && lines[index - 1]?.trim() !== gate) fail(`apps/desktop/src-tauri/src/${file}:${index + 1}: a wdio registration must sit directly under ${gate}`);
  });
}

// The shipping command enables `shipping`, never wdio, and sets one remap flag only.
const args = desktopBuildCommand.buildArgs(root);
if (args[args.indexOf("--features") + 1] !== "shipping" || args.some((arg) => /wdio/.test(arg) || arg === "-f")) fail("scripts/desktop-build-command.mjs: the shipping build must pass --features shipping and nothing naming wdio");
const env = desktopBuildCommand.buildEnv("/cargo-home");
if (Object.keys(env).join() !== "CARGO_ENCODED_RUSTFLAGS" || !/^--remap-path-prefix=[^\x1f]*$/.test(env.CARGO_ENCODED_RUSTFLAGS) || / -[A-Za-z]/.test(env.CARGO_ENCODED_RUSTFLAGS)) fail("scripts/desktop-build-command.mjs: the shipping build may set exactly one --remap-path-prefix flag");

// Tauri merges every config file it finds, and build.features can enable a cargo feature.
for (const name of readdirSync(tauriRoot).filter((entry) => /^tauri\..*conf\.json5?$|^Tauri.*\.toml$/i.test(entry))) {
  if (!["tauri.conf.json", "tauri.wdio.conf.json", "tauri.linux.conf.json"].includes(name)) { fail(`apps/desktop/src-tauri/${name}: unexpected Tauri configuration file`); continue; }
  const extra = Object.keys(JSON.parse(readFileSync(join(tauriRoot, name), "utf8")).build ?? {}).filter((key) => !["frontendDist", "devUrl", "removeUnusedCommands"].includes(key));
  if (extra.length) fail(`apps/desktop/src-tauri/${name}: build keys ${extra.join(", ")} are refused`);
}
const tauriConfig = JSON.parse(readFileSync(join(tauriRoot, "tauri.conf.json"), "utf8"));
if (tauriConfig.build?.removeUnusedCommands !== true) fail("Tauri removeUnusedCommands must stay enabled");
if (JSON.stringify(tauriConfig.bundle?.externalBin) !== '["binaries/connectd"]') fail("Tauri must bundle exactly one connectd sidecar");
if (tauriConfig.build?.frontendDist !== "../../web/dist") fail("Tauri frontendDist must consume apps/web/dist");
if (tauriConfig.build?.devUrl !== "http://127.0.0.1:5173") fail("Tauri devUrl must use the shared Vite server on port 5173");

// The packaged UI must be the built web UI, byte for byte, with no source maps.
const files = (dir, prefix = "") => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]);
const builtUi = join(root, "apps/web/dist");
const packagedUi = join(root, "packages/connect/dist/ui");
if (existsSync(builtUi)) {
  const built = files(builtUi);
  const maps = built.filter((name) => name.endsWith(".map"));
  if (maps.length) fail(`apps/web/dist must not contain source maps: ${maps.join(", ")}`);
  if (existsSync(packagedUi)) {
    const packaged = files(packagedUi);
    for (const name of built) if (!packaged.includes(name) || !readFileSync(join(packagedUi, name)).equals(readFileSync(join(builtUi, name)))) fail(`packages/connect/dist/ui/${name} differs from apps/web/dist`);
    const extra = packaged.filter((name) => !built.includes(name));
    if (extra.length) fail(`packages/connect/dist/ui has unapproved assets: ${extra.join(", ")}`);
  }
} else if (existsSync(packagedUi)) fail("apps/web/dist must exist before packaged UI assets are accepted");

if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log("lightweight guard clean: wdio stays out of shipping builds, shared UI matches");
