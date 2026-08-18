import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { uiFiles } from "./ui-build-digest.mjs";

const root = process.argv[2] ?? new URL("..", import.meta.url).pathname;
const failures = [];
const read = (path) => readFileSync(join(root, path), "utf8");
const fail = (message) => failures.push(message);

// Change 3 (environment): several variables switch debug-assertions on for a
// release build with no change to any file.  CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS=true
// sets the release profile key directly; RUSTFLAGS="-C debug-assertions=on"
// (or CARGO_ENCODED_RUSTFLAGS / CARGO_BUILD_RUSTFLAGS / a CARGO_TARGET_*_RUSTFLAGS
// variable carrying the same flag) passes it to the compiler.  This reads the
// guard's own process environment, so it catches a workflow-level or shell-level
// export.  It CANNOT see a variable set only on a later build step (e.g. an env
// injected into the cargo invocation after this guard returns); that vector is
// enforced in scripts/build-desktop.mjs, the script that actually runs the
// release build.  Refuse to run before any other work so the named rule fires
// here, not as a downstream cargo metadata failure.  The rustflags variables are
// refused by mention regardless of value: a text rule cannot tell "=on" from
// "=off" from a bare flag, so RUSTFLAGS="-C debug-assertions=off" matches the
// scan and is refused even though it does not switch the setting on.
// CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS is refused BY PRESENCE, not by truthy
// value.  Cargo accepts only exact `true` or `false` for the variable; `1`,
// `yes`, `on` and `TRUE` are all cargo errors ("provided string was not `true`
// or `false`"), not DA=ON, so the old "is set to a truthy value; this switches
// debug-assertions on" message was untrue for four of the five spellings it
// matched.  Refusing by presence is both accurate and stricter, and it matches
// how scripts/build-desktop.mjs already refuses every CARGO_PROFILE_* variable.
// Six compiler-selection variables (RUSTC, CARGO_BUILD_RUSTC, RUSTC_WRAPPER,
// CARGO_BUILD_RUSTC_WRAPPER, RUSTC_WORKSPACE_WRAPPER,
// CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER) are refused BY PRESENCE.  A wrapper is
// opaque to a text rule: the flag lives inside the wrapper, not in any variable
// value, so RUSTC_WRAPPER=/path/to/wrapper that appends
// `-C debug-assertions=on` switches DA on while the variable's value is just a
// path; RUSTC=/path/to/rustc and CARGO_BUILD_RUSTC select the compiler itself
// and are equally opaque.  Presence, not content, because the content tells you
// nothing.  This also refuses `sccache`, which is a legitimate wrapper; this
// build does not use one, and a release build is the wrong place to accept an
// opaque compiler.  These six are mirrored in scripts/build-desktop.mjs so a
// variable set only on the build step is caught there too.
const envFailures = [];
if (Object.hasOwn(process.env, "CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS")) {
  envFailures.push("CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS is set; the variable is refused by presence regardless of value (cargo accepts only exact `true` or `false`; refusing by presence is stricter and avoids the old truthy-value message that was untrue for `1`/`yes`/`on`/`TRUE`)");
}
const rustflagsEnvNames = ["RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_BUILD_RUSTFLAGS", ...Object.keys(process.env).filter((name) => /^CARGO_TARGET_.*_RUSTFLAGS$/.test(name))];
for (const name of rustflagsEnvNames) {
  if (/debug[-_]assertions/.test(process.env[name] ?? "")) {
    envFailures.push(`${name} mentions debug-assertions; the variable is refused by mention regardless of value or context, because an "=on" value would switch debug-assertions on for a release build with no change to any file`);
  }
}
const compilerEnvNames = ["RUSTC", "CARGO_BUILD_RUSTC", "RUSTC_WRAPPER", "CARGO_BUILD_RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER"];
for (const name of compilerEnvNames) {
  if (Object.hasOwn(process.env, name)) {
    envFailures.push(`${name} is set; the variable is refused by presence regardless of value (a wrapper or compiler override is opaque to a text rule: the flag lives inside the wrapper, so e.g. RUSTC_WRAPPER pointing at a script that appends -C debug-assertions=on switches DA on while the value is just a path; this also refuses sccache, which is legitimate, but a release build is the wrong place to accept an opaque compiler)`);
  }
}
if (envFailures.length) { console.error(envFailures.join("\n")); process.exit(1); }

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
// Multiline string delimiters (""" or ''') are refused because a line-based
// scan cannot see TOML structure: a multiline string can contain a line that
// looks exactly like a [profile.release] header plus its required keys, so the
// scoping below would read the decoy as the real profile and report clean while
// the actual [profile.release] table (or a quoted spelling such as
// [profile."release"]) stays empty and cargo uses its defaults (no strip, no
// LTO, no panic = "abort", opt-level = 3).  A single-line basic or literal
// string cannot contain a newline, so it cannot fabricate a header line; once
// multiline strings are refused, the line scan is sound for this file.  This is
// the same reasoning as the backslash rule below: the guard refuses what it
// cannot see through, rather than trying to parse the construct.  The manifest
// contains no multiline string today.  Refusing multiline strings is now the
// main job of the "first exact header line wins" rule below: a decoy
// [profile.release] header plus a clean five-key body inside a multiline string
// earlier in the file would otherwise be read as the profile, and the allowlist
// below would accept that body because every line is one of the five; refusing
// multiline strings removes that hiding place, so the first exact header line
// in the file really is the profile.
if (/"""|'''/.test(cargo)) fail(`apps/desktop/src-tauri/Cargo.toml: contains a multiline string delimiter (""" or '''); multiline strings are refused because a line scan cannot see through them to TOML structure, so a decoy [profile.release] body could hide inside one`);
// Change 5: the release profile key check is scoped to the body of
// [profile.release].  The previous check was a whole-file multiline regex with
// no section scoping, so the five required keys could sit in ANY section:
// renaming the header to [profile.dev] left the release profile fully default
// (no strip, no LTO, no panic = "abort", no opt-level) while the guard still
// printed "clean".  An unrecognised header spelling such as [profile."release"]
// or [ profile.release ] must FAIL CLOSED: the guard reports the release profile
// is absent, because the required keys are then not in the release profile body.
// This is the opposite direction from the previous commit's alias fix: there an
// unknown spelling let a forbidden key through a text scan (unsound), so the
// scan was replaced with resolved metadata; here an unknown spelling costs a
// required key and the check fails, which is safe.  Do not reintroduce a general
// profile scanner -- only [profile.release] is recognised, by exact spelling.
//
// The body is read as an ALLOWLIST, not a search.  The previous body check
// searched the body text for five patterns; a search is unsound because a line
// can satisfy a pattern while meaning something else to cargo.  TOML 1.1 lets an
// inline table span lines, so five decoy `dN = { key = value }` tables inside
// the real [profile.release] header put every required key on its own line
// (matching every search pattern) while cargo sees five unknown keys and an
// otherwise empty profile that builds with defaults (no strip, no LTO,
// opt-level = 3).  An allowlist cannot be evaded this way: the offending line
// has to be in the body, and the allowlist rejects any line that is not exactly
// one of the five required assignments.  The real profile today is exactly
// those five keys in that order at the end of the file, so this tightening
// costs nothing.
//
// Concretely: the header is the first line whose trimmed text is exactly
// `[profile.release]`, optionally followed by whitespace and a `#` comment (so a
// trailing comment on the header is accepted, not falsely rejected).  The body
// runs to the first following line whose trimmed text starts with `[`.  In the
// body, blank lines and lines whose trimmed text starts with `#` are ignored;
// every other line must match exactly one of the five assignments, each allowing
// surrounding whitespace (handled by trimming) and an optional trailing `#`
// comment.  None of the five values contains a `#`, so stripping a trailing
// comment cannot truncate a value.  Each of the five must appear exactly once;
// a duplicate fails, and any line that is not one of the five fails, naming the
// line.  This is a deliberate tightening: an extra ordinary key such as
// `incremental = false` is rejected even though it is harmless, because the
// allowlist admits nothing but the five required assignments.
const cargoLines = cargo.split("\n");
let releaseHeaderIndex = -1;
for (let i = 0; i < cargoLines.length; i++) {
  const trimmed = cargoLines[i].trim();
  if (trimmed === "[profile.release]" || /^\[profile\.release\]\s+#/.test(trimmed)) { releaseHeaderIndex = i; break; }
}
if (releaseHeaderIndex === -1) {
  fail("apps/desktop/src-tauri/Cargo.toml: [profile.release] header is absent; the release profile must be present with its required keys (an unrecognised header spelling fails closed here)");
} else {
  const expected = [
    { key: "codegen-units", value: "1" },
    { key: "lto", value: "true" },
    { key: "opt-level", value: '"s"' },
    { key: "panic", value: '"abort"' },
    { key: "strip", value: "true" },
  ];
  const patterns = expected.map(({ key, value }) => new RegExp(`^${key}\\s*=\\s*${value.replaceAll('"', '\\"')}\\s*(?:#.*)?$`));
  const seen = new Array(expected.length).fill(false);
  for (let i = releaseHeaderIndex + 1; i < cargoLines.length; i++) {
    const trimmed = cargoLines[i].trim();
    if (trimmed.startsWith("[")) break;
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    let matchedIndex = -1;
    for (let j = 0; j < patterns.length; j++) {
      if (patterns[j].test(trimmed)) { matchedIndex = j; break; }
    }
    if (matchedIndex === -1) {
      fail(`apps/desktop/src-tauri/Cargo.toml:${i + 1}: line inside [profile.release] is not one of the five required assignments ('${trimmed}'); the body is an allowlist, so any other key (including an ordinary extra such as 'incremental = false') is refused as a deliberate tightening`);
    } else if (seen[matchedIndex]) {
      fail(`apps/desktop/src-tauri/Cargo.toml:${i + 1}: duplicate release profile assignment '${expected[matchedIndex].key}' inside [profile.release] (each of the five must appear exactly once)`);
    } else {
      seen[matchedIndex] = true;
    }
  }
  for (let j = 0; j < expected.length; j++) {
    if (!seen[j]) fail(`apps/desktop/src-tauri/Cargo.toml: release profile assignment '${expected[j].key}' is missing inside [profile.release]`);
  }
}
// Escape sequences are refused because a text rule cannot see a key that
// cargo unescapes from a TOML basic string (e.g. "debug-assertions").  The
// guarded manifest contains no backslashes today; any backslash is rejected
// here, before the token check below can be evaded by an escaped spelling.
if (/\\/.test(cargo)) fail("apps/desktop/src-tauri/Cargo.toml: contains a backslash; escape sequences are refused because they can hide a forbidden key from a text rule");
// debug-assertions (hyphen or underscore spelling) is forbidden anywhere in
// the manifest, in any section or none.  This crate has no legitimate use for
// the key; setting it true in a release-shippable profile disables the
// compile_error! backstop at apps/desktop/src-tauri/src/lib.rs and switches the
// #[cfg(all(debug_assertions, feature = "wdio"))] plugin registrations on,
// shipping the test-only WebDriver server in a release build.
if (/debug[-_]assertions/.test(cargo)) fail("apps/desktop/src-tauri/Cargo.toml: debug-assertions is refused outright in this manifest; the rule forbids the key by name regardless of value or context, because a true value in a release-shippable profile would disable the compile_error! backstop");
// Change 2: an ancestor .cargo/config.toml can set the release profile from
// outside the manifest.  Cargo searches for .cargo/config.toml from the current
// working directory of the cargo process upward, and also reads
// $CARGO_HOME/config.toml; checking these four repository directories is a
// policy about repository contents, not a proof of the configuration the build
// will actually use, and $CARGO_HOME is outside that scope.  A file at any of
// these four levels can set
//   [profile.release] debug-assertions = true
// or
//   [build] rustflags = ["-C", "debug-assertions=on"]
// and switch debug-assertions on in a release build with no change to the
// manifest (both forms proven).  Refuse any .cargo/config.toml or .cargo/config
// at these four levels whose text mentions debug-assertions or debug_assertions
// under either spelling; a rustflags value carrying the flag is caught by the
// same spelling scan.  We do not walk above the repository root: that is the
// developer's own machine, and CI checks out a fresh tree, so the scope ends at
// the repo root by decision rather than oversight.  A backslash in a .cargo
// config is refused before the spelling scan for the same reason as the
// manifest backslash rule: cargo unescapes TOML basic strings, so an escaped
// key such as "debug\u002dassertions" hides the spelling from a text rule.  The
// two rules are kept separate so the message says which one fired.
//
// A cargo config can include another file with `include = ["extra.toml"]`, and
// cargo merges its contents before reading them.  The guard scans four fixed
// filenames, so the included file is invisible to it: a config that includes a
// file setting `[profile.release] debug-assertions = true` or `[build] rustflags
// = ["-C", "debug-assertions=on"]` switches debug-assertions on in a release
// build while the guard prints clean (the first form was measured: baseline
// DA=OFF, with the include DA=ON, guard clean).  Refuse a scanned cargo config
// that has an `include` key, rather than following it.  Following it means
// resolving arbitrary paths, including paths outside the repository, which is a
// bigger change than this invariant needs; the guard refuses what it cannot see,
// as it does for backslashes and multiline strings.  The key is matched by a
// line-shaped text rule (`^\s*"?include"?\s*=` on each line), which the backslash
// rule above keeps sound against escaped-quote spellings; a quoted key such as
// `"include"` is matched too, because the quotes are optional in the pattern.
const cargoConfigDirs = ["apps/desktop/src-tauri/.cargo", "apps/desktop/.cargo", "apps/.cargo", ".cargo"];
for (const dir of cargoConfigDirs) {
  for (const file of ["config.toml", "config"]) {
    const path = join(root, dir, file);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    if (/\\/.test(text)) fail(`${relative(root, path)}: contains a backslash; escape sequences are refused because a text rule cannot see a key that cargo unescapes from a TOML basic string (e.g. "debug-assertions")`);
    if (/^\s*"?include"?\s*=/m.test(text)) fail(`${relative(root, path)}: contains an include key; cargo config includes are refused (not followed) because the guard scans four fixed filenames and cannot see the included file, which could set debug-assertions on from outside the manifest; following the include would mean resolving arbitrary paths including paths outside the repository, which is a bigger change than this invariant needs`);
    if (/debug[-_]assertions/.test(text)) fail(`${relative(root, path)}: debug-assertions is forbidden in a .cargo config (it can switch the setting on in a release build from outside the manifest)`);
  }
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
// Fix 3: a single pinned invocation.  `--offline` keeps the guard off the
// network (this repo's premise is verifiable offline proof) and `--locked`
// makes cargo refuse rather than mutate `Cargo.lock` -- the very artifact the
// guard is verifying -- when the manifest and lockfile disagree.  The previous
// code silently retried WITHOUT `--offline` on any failure, which reached
// crates.io and on a stale lockfile actually rewrote Cargo.lock mid-verify.
// A failure now fails loudly with the real stderr; a failing `cargo metadata`
// can mean the manifest or lockfile is wrong, but also an unhydrated offline
// cache, a missing cargo binary, or a permissions problem.
const manifestPath = join(root, "apps/desktop/src-tauri/Cargo.toml");
const metadataOptions = { encoding: "utf8", maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] };
let metadata;
try {
  metadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--offline", "--locked", "--manifest-path", manifestPath], metadataOptions));
} catch (error) {
  const detail = error instanceof Error ? (error.stderr?.toString().trim() || error.message) : String(error);
  fail(`cargo metadata failed (offline, --locked): ${detail}`);
}
if (metadata) {
  const rootPackage = metadata.packages.find((pkg) => metadata.workspace_members.includes(pkg.id) && pkg.name === "enclavis-connect-desktop");
  if (!rootPackage) fail("cargo metadata did not expose the enclavis-connect-desktop root package");
  // Change 5: when the root package is absent the guard records the failure
  // above, but Invariants 2 and 3 below dereference rootPackage.dependencies and
  // rootPackage.features, which throws and masks that message with a stack
  // trace.  Bind safe defaults so the dependent invariants are skipped (their
  // loops simply do not iterate) and the recorded failure is what the operator
  // sees.  Invariant 1 reads metadata.packages rather than rootPackage, so it
  // is left to run.
  const rootDeps = rootPackage?.dependencies ?? [];
  const rootFeatures = rootPackage?.features ?? {};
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
  for (const dep of rootDeps) {
    if (!/^tauri-plugin-/.test(dep.name)) continue;
    if (dep.name !== "tauri-plugin-wdio" && dep.name !== "tauri-plugin-wdio-webdriver") {
      fail(`unnecessary Tauri plugin dependency: ${dep.name}`);
    } else if (!dep.optional) {
      fail(`${dep.name} must be declared optional = true`);
    }
  }
  // Invariant 3 (Fix 2): the two wdio dependency keys must be reachable
  // EXCLUSIVELY from the root feature named `wdio`.  A non-default feature such
  // as `webdriver-alt = ["dep:tauri-plugin-wdio", "dep:tauri-plugin-wdio-webdriver"]`
  // bypasses a default-only walk and links both wdio crates into a release
  // binary while the compile_error! backstop's `feature = "wdio"` reads false,
  // because `cargo build --release --features webdriver-alt` activates that
  // feature instead.  Walk every entry in rootPackage.features, not just
  // `default`, and reject any root feature other than `wdio` whose transitive
  // closure reaches either wdio dependency directly (dep:...) or through
  // another feature (e.g. `alt = ["wdio"]` reaches them transitively).
  // Change 1: build the wdio dependency set from the resolved dependency list,
  // not from hard-coded package names.  Cargo feature entries name the LOCAL
  // DEPENDENCY KEY, not the package, so a manifest that aliases the two wdio
  // crates (wd = { package = "tauri-plugin-wdio", ... }) walks straight past a
  // package-name set: refName resolves to "wd", which is not in the set, so
  // reachesWdio returns null and the guard reports clean while
  // `cargo build --release --features webdriver-alt` links both plugin crates
  // and the compile_error! backstop's `feature = "wdio"` reads false.  In cargo
  // metadata, dep.name is the real package and dep.rename is the alias (null
  // when there is no alias), so the local key is dep.rename ?? dep.name.  Add
  // every local key whose dep.name is one of the two wdio packages, and keep the
  // two package names in the set as well so a plain unaliased manifest still
  // matches.  Nothing else in the walk is widened: the weak dependency form
  // (wd?/feat) does not enable the dependency and cannot link the crate, and
  // dep:/slash entries point at a dependency rather than a local feature, so the
  // existing guard against expanding them into rootPackage.features is correct.
  const wdioDeps = new Set(["tauri-plugin-wdio", "tauri-plugin-wdio-webdriver"]);
  for (const dep of rootDeps) {
    if (dep.name === "tauri-plugin-wdio" || dep.name === "tauri-plugin-wdio-webdriver") {
      wdioDeps.add(dep.rename ?? dep.name);
    }
  }
  const reachesWdio = (startEntries) => {
    const visited = new Set();
    const stack = [...startEntries];
    while (stack.length) {
      const entry = stack.pop();
      if (visited.has(entry)) continue;
      visited.add(entry);
      const depMatch = entry.match(/^dep:(.+)$/);
      const slashMatch = entry.match(/^([^/]+)\/(.+)$/);
      const refName = depMatch ? depMatch[1] : slashMatch ? slashMatch[1] : entry;
      if (wdioDeps.has(refName)) return entry;
      // Only bare names reference a local feature; dep: and slash forms point at
      // a dependency, so they do not expand into rootPackage.features.
      if (!depMatch && !slashMatch && Array.isArray(rootFeatures[entry])) {
        stack.push(...rootFeatures[entry]);
      }
    }
    return null;
  };
  for (const [featureName, entries] of Object.entries(rootFeatures)) {
    if (featureName === "wdio") continue;
    const enabling = reachesWdio(entries ?? []);
    if (enabling) {
      fail(`feature "${featureName}" reaches wdio dependency via "${enabling}" (wdio crates must be reachable only from the root feature named "wdio")`);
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
