import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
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
    const callPattern = new RegExp(`\\b${name}\\s*\\(`, "g");
    for (const [index, line] of content.split("\n").entries()) {
      // Line-level exclusion: if this line defines the async function, skip it
      // (the name( in "async function name(" or "const name = async" is the
      // definition, not a call).
      if (new RegExp(`(?:const|let)\\s+${name}\\s*=\\s*async|async\\s+function\\s+${name}\\s*\\(`).test(line)) continue;
      if (path.endsWith("/bounded-io.mjs") && /termination\s*\?\?=\s*terminateOwnedChild\s*\(/.test(line)) continue;
      // Iterate every occurrence of name( on the line.  exec without the g
      // flag returns only the first occurrence, so a line with an awaited call
      // followed by an unawaited call to the same function passed: the first
      // satisfied the await test and the second was never examined.  The
      // exclusions are evaluated against the text before each occurrence, not
      // the whole line, so a method call at one position does not exempt a
      // direct call at another.
      callPattern.lastIndex = 0;
      let match;
      while ((match = callPattern.exec(line)) !== null) {
        const beforeCall = line.slice(0, match.index);
        if (/[.?]\s*$/.test(beforeCall)) continue;  // method call: .name( or ?.name(
        if (/^\s*(?:async\s+)?$/.test(beforeCall)) continue;  // line starts with name( or async name(
        if (/=>\s*$/.test(beforeCall)) continue;  // arrow body: => name(
        if (!/\bawait\s*$/.test(beforeCall) && !/\breturn\s*$/.test(beforeCall)) {
          fail(`${relative(root, path)}:${index + 1}: async ${name} call must be awaited`);
        }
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
// `[profile.release]`, optionally followed by zero or more spaces and a `#`
// comment (so a trailing comment on the header is accepted with or without a
// space before the `#`, not falsely rejected).  The body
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
// Change 1 (profile hole): debug_assertions is a cargo profile setting, so any
// profile declaration that turns it on in a build that could ship disables the
// compile_error! backstop and switches the #[cfg(all(debug_assertions,
// feature = "wdio"))] registrations on at the same time.  A profile can inherit
// from "dev" (where debug_assertions is on) without naming the key, so the
// token rule for debug-assertions never sees it.  Measured in a throwaway crate
// on this machine, cargo 1.97.1: [profile.fast] inherits = "dev",
// profile.fast.inherits = "dev" (top-level dotted key) and [profile] +
// fast.inherits = "dev" all printed DA=ON, while the release baseline printed
// DA=OFF.  All three pass today's guard because none contains the string
// "debug-assertions" or "debug_assertions".  This rule treats a line as a
// profile declaration if it matches /^\[\s*['"]?profile['"]?\s*[.\]]/ (a table
// header: [profile], [profile.x], [ profile . x ]) or
// /^['"]?profile['"]?\s*[.=]/ (a top-level dotted key or assignment).  The
// table-header shape applies to every line: a header beginning with `profile`
// is a profile table wherever it appears.  The assignment shape is applied
// only while still in the root table: TOML bare and dotted keys are relative
// to the current table, so `profile.x = y` under [package.metadata.tool] is
// package.metadata.tool.profile.x, not a profile declaration.  One boolean
// tracks whether a table header has been seen; no further TOML modelling is
// attempted.  Every profile declaration must be the canonical release header:
// trimmed text is exactly [profile.release] or matches
// /^\[profile\.release\]\s*#/.  Any other fails, naming the line and the
// offending text, in the same pass that looks for the release header so the
// manifest is walked once.  The absence of [profile.release] is reported
// unconditionally when no canonical header is found: a missing release profile
// is a fact on its own, not conditional on a different rule not having fired.
// This deliberately
// refuses by shape: [ profile.release ] with inner spaces,
// [profile."release"], [profile.release.package."*"] and
// [profile.release.build-override].  The first two are the same table to cargo
// and this is a canonical-spelling policy, the same fail-closed decision the
// header match already makes.  The quoted-key spellings are NOT tested for
// whether cargo honours them; they are refused because the guard will not
// reason about them, which is a different statement.  This is a shape refusal,
// not a TOML parser.
const cargoLines = cargo.split("\n");
let releaseHeaderIndex = -1;
let inRootTable = true;
for (let i = 0; i < cargoLines.length; i++) {
  const trimmed = cargoLines[i].trim();
  const isCanonicalRelease = trimmed === "[profile.release]" || /^\[profile\.release\]\s*#/.test(trimmed);
  if (isCanonicalRelease) {
    if (releaseHeaderIndex === -1) releaseHeaderIndex = i;
    inRootTable = false;
    continue;
  }
  if (trimmed.startsWith("[")) inRootTable = false;
  if (/^\[\s*['"]?profile['"]?\s*[.\]]/.test(trimmed) || (inRootTable && /^['"]?profile['"]?\s*[.=]/.test(trimmed))) {
    fail(`apps/desktop/src-tauri/Cargo.toml:${i + 1}: profile declaration '${trimmed}' is not the canonical [profile.release] header; only [profile.release] (exact spelling) is permitted, because a profile that inherits from "dev" turns debug_assertions on without naming the key, disabling the compile_error! backstop`);
  }
}
if (releaseHeaderIndex === -1) {
  fail("apps/desktop/src-tauri/Cargo.toml: [profile.release] header is absent; the release profile must be present with its required keys (an unrecognised header spelling fails closed here)");
} else if (releaseHeaderIndex !== -1) {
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
      fail(`apps/desktop/src-tauri/Cargo.toml:${i + 1}: line inside [profile.release] is not one of the five required assignments ('${trimmed}'); the release profile is fixed at these five assignments, so any other key is refused even when harmless (ordinary keys such as 'incremental = false', 'debug = false' and 'overflow-checks = false' do not touch this invariant), and adding one means changing this guard on purpose rather than widening the allowlist to cargo-recognised keys, which would need a TOML parser to be safe`);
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
// outside the manifest.  Cargo discovers configuration upward from its process
// working directory, not from --manifest-path.  Measured with
// [build] target-dir = "cwd-discovery-probe" planted at
// apps/desktop/src-tauri/.cargo/config.toml, always passing the same absolute
// --manifest-path, varying only the process CWD:
//
//   cargo CWD = repo root           target = .../src-tauri/target          config ignored
//   cargo CWD = apps/desktop        target = .../src-tauri/target          config ignored
//   cargo CWD = apps/desktop/src-tauri
//                                    target = .../src-tauri/cwd-discovery-probe   honoured
//
// scripts/build-desktop.mjs runs `tauri build`, and tauri runs cargo from the
// tauri.conf.json directory, apps/desktop/src-tauri.  The four checked
// directories are exactly the in-repository ancestors of that directory, so the
// list is derived from the build's working directory, not guessed.  $CARGO_HOME
// is outside this scope (it is the developer's machine, and CI checks out a
// fresh tree).  A cargo config can set the release profile, add rustflags, or
// select an opaque compiler from outside the manifest (the file form of six
// compiler-selection variables the guard already refuses by presence), so the
// file itself is refused rather than scanned.
const cargoConfigDirs = ["apps/desktop/src-tauri/.cargo", "apps/desktop/.cargo", "apps/.cargo", ".cargo"];
for (const dir of cargoConfigDirs) {
  for (const file of ["config.toml", "config"]) {
    const path = join(root, dir, file);
    if (existsSync(path)) fail(`${relative(root, path)}: this repository does not use cargo configuration; a cargo config can set the release profile, add rustflags, or select an opaque compiler from outside the manifest, so the file itself is refused rather than scanned`);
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
  // Cargo honours [profile.*] only from the workspace-root manifest, and it
  // auto-discovers an ancestor workspace by walking up the directory tree.  If
  // a repository-level workspace is ever added above this crate, the guard
  // would keep approving this manifest while cargo takes the effective release
  // profile from the ancestor manifest, which the guard never reads.  Assert
  // that this manifest IS the workspace root by comparing resolved absolute
  // paths (realpathSync resolves symlinks, so the comparison is canonical on
  // both sides).  Build the expected value from the guard's existing `root`,
  // because the repository path differs per machine.
  const expectedWorkspaceRoot = realpathSync(join(root, "apps/desktop/src-tauri"));
  const actualWorkspaceRoot = realpathSync(metadata.workspace_root);
  if (actualWorkspaceRoot !== expectedWorkspaceRoot) {
    fail(`apps/desktop/src-tauri/Cargo.toml: cargo metadata reports workspace_root as ${metadata.workspace_root}, expected ${expectedWorkspaceRoot}; cargo honours [profile.*] only from the workspace-root manifest, so a [profile.release] in this manifest would be ignored if the workspace root differs`);
  }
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
  // Invariant 3 (Fix 2): the two wdio plugin crates must be reachable
  // EXCLUSIVELY from the root feature named `wdio`.  A non-default feature such
  // as `webdriver-alt = ["dep:tauri-plugin-wdio", "dep:tauri-plugin-wdio-webdriver"]`
  // links both wdio crates into a release binary while the compile_error!
  // backstop's `feature = "wdio"` reads false, because
  // `cargo build --release --features webdriver-alt` activates that feature
  // instead.  The previous walk parsed feature strings as text: it matched an
  // entry against the two plugin package names and their aliases and expanded
  // only bare entries into other root features, so a feature that reaches the
  // plugins through a third crate (e.g. `webdriver-alt = ["bridge/wdio"]`, where
  // `bridge` is another dependency whose own `wdio` feature enables the
  // plugins) was not seen -- refName resolved to `bridge`, which matched
  // nothing and was not expanded.  Do not extend the walk; ask cargo.  For each
  // root feature other than `wdio`, run a metadata resolve with only that
  // feature enabled and fail if either plugin package appears in
  // metadata.packages.  This is the same question Invariant 1 already asks
  // about the default resolve, asked once per feature; it cannot be evaded by a
  // feature path of any shape, because it does not reason about the path --
  // cargo answers.  The manifest has exactly one root feature, `wdio`, so this
  // adds zero metadata calls to a clean run; the cost is one resolve per added
  // feature, so the guard gets slower only when someone adds a feature.  A
  // per-feature resolve failure is a failure, not a skip.
  for (const featureName of Object.keys(rootFeatures)) {
    if (featureName === "wdio") continue;
    let featureMetadata;
    try {
      featureMetadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--offline", "--locked", "--no-default-features", "--features", featureName, "--manifest-path", manifestPath], metadataOptions));
    } catch (error) {
      const detail = error instanceof Error ? (error.stderr?.toString().trim() || error.message) : String(error);
      fail(`cargo metadata failed for feature "${featureName}" (offline, --locked, --no-default-features, --features ${featureName}): ${detail}`);
      continue;
    }
    for (const pkg of featureMetadata.packages) {
      if (pkg.name === "tauri-plugin-wdio" || pkg.name === "tauri-plugin-wdio-webdriver") {
        fail(`feature "${featureName}" must not reach ${pkg.name} (wdio crates must be reachable only from the root feature named "wdio")`);
      }
    }
  }
  // Change 2 (insurance): a reviewer argued that per-feature resolves miss
  // feature combinations, because dep?/wdio is cargo's one conjunction: it
  // enables wdio on dep only if something else activates dep.  So feature a
  // could activate the dependency, feature b could carry the weak reference,
  // and neither singleton resolve would show the plugin crates while a,b would.
  // That construction was built in a throwaway workspace and did not reproduce:
  // cargo metadata resolved the weak reference even with nothing activating the
  // bridge, so the singleton check already catches it.  The reviewer's
  // mechanism is real cargo semantics for a build; it is not what cargo metadata
  // reports.  This union check exists so the guard's correctness does not depend
  // on that over-approximation continuing to hold.  It does not close a
  // reproduced bypass.  Collect every root feature name except wdio; if the
  // list is empty, make no call.  Otherwise run one resolve with
  // --no-default-features --features <comma-joined list> and fail if either
  // plugin package appears, naming the feature set.  Cargo features are
  // additive, so a set that cannot reach the plugin crates has no subset that
  // can.  Cargo states features SHOULD be additive as a recommendation, not a
  // guarantee, and acknowledges mutually exclusive features exist; this union
  // check assumes additivity.  If a mutually exclusive feature pair is ever
  // added to this manifest, the check must be revisited rather than deleted,
  // because the maximal-set resolve would error on the conflict and the
  // additivity inference would no longer hold.  The manifest has exactly one
  // root feature today (wdio), so a clean run makes zero calls here and the
  // total metadata calls remain one.
  const nonWdioFeatures = Object.keys(rootFeatures).filter((name) => name !== "wdio");
  if (nonWdioFeatures.length) {
    const featureSet = nonWdioFeatures.join(",");
    let unionMetadata;
    try {
      unionMetadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--offline", "--locked", "--no-default-features", "--features", featureSet, "--manifest-path", manifestPath], metadataOptions));
    } catch (error) {
      const detail = error instanceof Error ? (error.stderr?.toString().trim() || error.message) : String(error);
      fail(`cargo metadata failed for union feature set "${featureSet}" (offline, --locked, --no-default-features, --features ${featureSet}): ${detail}`);
    }
    if (unionMetadata) {
      for (const pkg of unionMetadata.packages) {
        if (pkg.name === "tauri-plugin-wdio" || pkg.name === "tauri-plugin-wdio-webdriver") {
          fail(`union feature set "${featureSet}" must not reach ${pkg.name} (cargo features are additive, so a set that cannot reach the plugin crates has no subset that can)`);
        }
      }
    }
  }
}

// Change 4: the guard reasons in detail about a manifest whose whole purpose is
// to protect a compile-time backstop it never reads.  Nothing in any gate opens
// apps/desktop/src-tauri/src/lib.rs: architecture-guard.mjs touches it only for
// a launchd rule, source-scan.mjs never opens it, and this guard mentions
// compile_error! only inside a comment string.  Deleting the backstop, or
// removing a registration gate, passed every gate.  These two rules read the
// file directly.
const libRs = read("apps/desktop/src-tauri/src/lib.rs");
const libRsLines = libRs.split("\n");
// 4a: the backstop attribute #[cfg(all(feature = "wdio", not(debug_assertions)))]
// must be present and immediately followed by a compile_error! on the next
// non-blank line.  Whitespace is tolerated around = and after commas (rustfmt
// may re-space an attribute).  The condition is not negotiable:
// not(debug_assertions) is the point.
const backstopAttr = /^#\[\s*cfg\s*\(\s*all\s*\(\s*feature\s*=\s*"wdio"\s*,\s*not\s*\(\s*debug_assertions\s*\)\s*\)\s*\)\s*\]\s*$/;
let backstopAttrIndex = -1;
for (let i = 0; i < libRsLines.length; i++) {
  if (backstopAttr.test(libRsLines[i].trim())) { backstopAttrIndex = i; break; }
}
if (backstopAttrIndex === -1) {
  fail('apps/desktop/src-tauri/src/lib.rs: the #[cfg(all(feature = "wdio", not(debug_assertions)))] backstop attribute is absent; the release invariant loses its compile-time backstop without it');
} else {
  let nextNonBlank = -1;
  for (let i = backstopAttrIndex + 1; i < libRsLines.length; i++) {
    if (libRsLines[i].trim() !== "") { nextNonBlank = i; break; }
  }
  if (nextNonBlank === -1 || !/^\s*compile_error!\s*\(/.test(libRsLines[nextNonBlank])) {
    fail(`apps/desktop/src-tauri/src/lib.rs:${backstopAttrIndex + 1}: the #[cfg(all(feature = "wdio", not(debug_assertions)))] backstop attribute must be immediately followed by a compile_error!; the release invariant loses its compile-time backstop without it`);
  }
}
// 4b: this is a canonical-text policy over the source of one file, not proof
// that no ungated use of tauri_plugin_wdio:: or tauri_plugin_wdio_webdriver::
// exists.  Every line naming either path must have the gate attribute
// #[cfg(all(debug_assertions, feature = "wdio"))] as its immediately preceding
// non-blank line.  Whitespace is tolerated around = and after the comma.  The
// condition is not negotiable: debug_assertions is the point.  This is not a
// count: a count breaks when a plugin call is added or removed, and does not
// say what is wrong.  The preceding-line rule is deliberately narrow: it
// refuses a correct file in several ways, each a one-line reformat to satisfy,
// and never accepts a wrong one.  The false rejections are: a rustfmt
// continuation line (e.g. builder.plugin(\n    tauri_plugin_wdio::init(),\n);),
// a comment or string containing either path, a use inside a gated mod, a
// reordered all(...), and an attribute or comment placed between the cfg and
// the item.  Widening towards real Rust syntax would mean a parser, and this
// guard's whole shape is the opposite decision.  A reviewer raised a gated
// alias import with an ungated call as a possible hole:
//   #[cfg(all(debug_assertions, feature = "wdio"))]
//   use tauri_plugin_wdio::init as wdio_init;
//   let builder = builder.plugin(wdio_init());   // no path token, rule never fires
// This was built in a scratch crate and compiled.  In the shipping
// configuration, --release with the feature off, it fails:
// error[E0425]: cannot find function `wdio_init` in this scope, cargo exit 101.
// The positive control, the same file with the feature on, compiled cleanly.
// The alias cannot ship silently, because the import it depends on is compiled
// out with it.  The rule does not need to see this case.
const gateAttr = /^#\[\s*cfg\s*\(\s*all\s*\(\s*debug_assertions\s*,\s*feature\s*=\s*"wdio"\s*\)\s*\)\s*\]\s*$/;
for (let i = 0; i < libRsLines.length; i++) {
  if (/tauri_plugin_wdio::|tauri_plugin_wdio_webdriver::/.test(libRsLines[i])) {
    let prevNonBlank = -1;
    for (let j = i - 1; j >= 0; j--) {
      if (libRsLines[j].trim() !== "") { prevNonBlank = j; break; }
    }
    if (prevNonBlank === -1 || !gateAttr.test(libRsLines[prevNonBlank].trim())) {
      fail(`apps/desktop/src-tauri/src/lib.rs:${i + 1}: a line naming tauri_plugin_wdio:: or tauri_plugin_wdio_webdriver:: is not on the line immediately after the #[cfg(all(debug_assertions, feature = "wdio"))] gate attribute; the registration must be written in the canonical single-line form directly under the gate (e.g. let builder = builder.plugin(tauri_plugin_wdio::init());); this is a canonical-text policy over one file, not proof the use is ungated -- reformat so the path token and the call are on one line, with the gate attribute as the immediately preceding non-blank line`);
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
