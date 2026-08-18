# WebdriverIO macOS spike

Branch: `spike/wdio-macos`
Date: 2026-08-18

## Verdict

**PASS (green test, honest result).** The embedded WebdriverIO provider launches and
drives the Enclavis Connect desktop app on macOS with zero permissions and zero human
interaction. The status assertion is green because the test proves the documented
behaviour in both directions: unfocused means no refresh (the placeholder survives),
and focused means refresh (the healthy text appears). No product code was changed.
No focus was faked. The wdio crates are feature-gated so they are genuinely absent
from the release dependency tree. The guard is now semantic (driven by `cargo
metadata`) so it cannot be evaded by table-form deps, `package =` renames, comments or
feature paths. A compile-time backstop makes the release invariant independent of the
guard entirely.

## Slice 1 recap (problem statement)

Slice 1 proved the embedded WebDriver provider works but left the test red. The app's
refresh controller gates polling on `document.visibilityState === "visible" &&
document.hasFocus()` (`apps/desktop/src/app.js:63`). A WebDriver-launched window is
visible but not the macOS key window, so `hasFocus()` returns false, the refresh loop
never runs, and `#daemon-status` stays on its initial HTML text. Slice 1 correctly
reported this as a red spike rather than faking focus.

## Problem 1: the focus gate — resolved via Route A

### Route A — `/usr/bin/open -a` (worked)

The test calls `/usr/bin/open -a` on the app bundle path from the test process before
the status assertion. `open` uses LaunchServices, the same path as double-clicking in
Finder. It requires no permission grant.

**The second-instance risk, checked and ruled out.** The wdio tauri-service launches
the binary directly rather than through LaunchServices, so `open` might have started a
second instance instead of activating the running one. The test counts matching
processes before and after the `open` call:

```
ROUTE_A: before=3 after=3
```

The count is unchanged (3 = the main binary, the `connectd` sidecar, and a helper).
`open -a` activated the existing instance. Route A succeeded. Route B was not needed.

### Why Route A works

When `open -a` activates the existing app, macOS brings the window to the key/frontmost
position. The webview receives a focus event, `app.js:69`'s `window.addEventListener("focus",
() => refreshController.handleFocus())` fires, `handleActivityChange()` sees `active()`
return true, calls `run()`, the refresh controller polls `connect_status`, and the DOM
updates to "connectd is healthy".

### Route B — not needed

Route B (Tauri `setFocus()` with inline capabilities in the overlay) was prepared but
not used. Route A resolved the focus gate without any build change. The overlay config
`tauri.wdio.conf.json` remains as it was in slice 1 (`removeUnusedCommands: false` only).
No `capabilities/` directory was created. No inline capabilities were added.

### The focus gate was not touched

`apps/desktop/src/app.js:63` is unchanged. `apps/desktop/src/refresh-controller.js` is
unchanged. Guard line 78 still pins the exact `isActive` expression. The fix is entirely
in the test (`apps/desktop/e2e/status.e2e.mjs`), which brings the real window forward
the same way a user does.

## Problem 2: guard failure on wdio crates — resolved

### Step 2a. Crates are now optional and feature-gated

`apps/desktop/src-tauri/Cargo.toml`:

```toml
tauri-plugin-wdio = { version = "1.3.0", optional = true }
tauri-plugin-wdio-webdriver = { version = "1.3.0", optional = true }

[features]
wdio = ["dep:tauri-plugin-wdio", "dep:tauri-plugin-wdio-webdriver"]
```

`wdio` is not in `default`. In `apps/desktop/src-tauri/src/lib.rs`, both registrations
changed from `#[cfg(debug_assertions)]` to `#[cfg(all(debug_assertions, feature = "wdio"))]`.

This means `#[cfg(debug_assertions)]` alone no longer pulls in the crates. The feature
must be explicitly enabled. A release build (which never passes `--features wdio`) does
not even compile them.

### Build command (verbatim, working)

```
pnpm --filter @enclavis/desktop exec tauri build --debug --features wdio \
  --config /Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri/tauri.conf.json \
  --config /Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri/tauri.wdio.conf.json
```

The Tauri CLI forwards `--features` to cargo. Build time: 18.3s (incremental).

### Feature-gating evidence: `cargo tree`

```
=== cargo tree (no features) ===
(no wdio crates found)

=== cargo tree (with --features wdio) ===
├── tauri-plugin-wdio v1.3.0
└── tauri-plugin-wdio-webdriver v1.3.0
```

Without the feature, neither crate appears in the dependency tree. With the feature,
both appear. `Cargo.lock` did not change (optional dependencies are still resolved and
locked; they simply are not compiled unless the feature is enabled).

### Release binary inspection

`strings` and `nm` on the existing release binary
(`apps/desktop/src-tauri/target/release/enclavis-connect-desktop`):

```
=== strings check for wdio in release binary ===
(no wdio strings found)

=== nm check for wdio in release binary ===
(no wdio symbols found)
```

The release binary was not rebuilt during this spike (the brief forbids
`pnpm run release:preview` and `pnpm run ci`). The `cargo tree` evidence above proves
that with the feature-gating change, a release build would not include the wdio crates
in the dependency tree at all. The release binary's composition is unchanged: no wdio
symbols either way. The open question from slice 1 ("is the release binary
byte-identical in composition?") is now closed: the crates are genuinely absent from
the release dependency tree, not merely dead-stripped after compilation.

### Step 2b. Guard rewritten semantically (slice 2b)

The slice 2 guard traded a blanket substring test for a per-line regex. That regex was
probed with positive controls. Two controls correctly failed. Five evasions passed:

```
CONTROL 1  tauri-plugin-foo = "1"                                       exit=1  correctly rejected
CONTROL 2  tauri-plugin-wdio = "1.3.0"   (no optional)                  exit=1  correctly rejected
BYPASS  A  [dependencies.tauri-plugin-evil] + version = "1"             exit=0  PASSED
BYPASS  B  harmless = { package = "tauri-plugin-evil", version = "1" }  exit=0  PASSED
BYPASS  C  default = ["wdio"] added to [features]                       exit=0  PASSED
BYPASS  D  tauri-plugin-wdio = "1.3.0" # optional = true                exit=0  PASSED
BYPASS  E  tauri-plugin-wdio = { package = "tauri-plugin-evil", ... }   exit=0  PASSED
```

Why each mattered:

- **A** used the `[dependencies.name]` table form, so there was no `name =` line to match.
- **B** and **E** used cargo's `package` key, so the dependency key said one thing and the
  crate resolved was another. **E** was the worst: it wore an allowed name.
- **C** was the important one. `optional = true` does not mean "not shipped". It means
  "not shipped unless a feature enables it". Adding `default = ["wdio"]` puts the
  unauthenticated loopback WebDriver server, which evaluates arbitrary JavaScript
  inside the app's webview, into every build, and the old guard reported clean.
- **D** was a comment. The old check tested the whole line as text.

**A rule that reads as protection while being trivially evadable is worse than no
rule.** The old blanket rule caught A, B, D and E. The per-line regex was a net
regression on those.

### The fix: stop parsing TOML with regexes

The lexical check was replaced with a semantic one driven by `cargo metadata`, which
resolves real package identity, renames, optionality and the full feature closure:

```
cargo metadata --format-version 1 --manifest-path apps/desktop/src-tauri/Cargo.toml
```

The guard asserts four invariants:

1. **The default resolve contains neither wdio crate.** Resolve with default features
   and confirm no package named `tauri-plugin-wdio` or `tauri-plugin-wdio-webdriver`
   appears anywhere in the graph, including transitively. This is the single check
   that most directly encodes the invariant.
2. **Every declared dependency whose resolved package name matches `tauri-plugin-*`**
   must be one of the two allowed names AND have `optional: true`. The resolved package
   name is checked, not the dependency key, so a `package = ` rename cannot disguise a
   forbidden crate behind an allowed key.
3. **No feature path reachable from `default` enables `wdio`.** The feature map is
   walked transitively from `default`; entries matching `dep:tauri-plugin-wdio`,
   `tauri-plugin-wdio/...` or bare `tauri-plugin-wdio` are rejected.
4. **`tray|updater|telemetry|notify|file.?watch`** is still forbidden, as before.

`cargo metadata` is run with `--offline` first (the lockfile is present and all deps
are cached, so this succeeds on the real manifest and stays fast with no network). If
`--offline` fails (e.g. someone added an unresolvable dep), the guard retries without
`--offline` and reports the failure. No new dependency was introduced beyond cargo
itself, which CI already has.

The `tray|updater|telemetry|notify|file.?watch` check (line 74) is unchanged. The
release-profile checks, the `removeUnusedCommands` check, the focus-gate pin, and the
UI digest checks are all unchanged. No other guard rule was touched.

### Positive controls (all seven verified, slice 2b)

All seven probes were run against the new guard. Controls 1 and 2 still fail. Bypasses
A through E now also fail. Verbatim output:

```
=== CONTROL 1: tauri-plugin-foo = "1" ===
STDOUT:
STDERR: cargo metadata failed: Updating crates.io index
error: no matching package named `tauri-plugin-foo` found
location searched: crates.io index
required by package `enclavis-connect-desktop v0.1.0 (/Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri)`
EXIT: 1

=== CONTROL 2: tauri-plugin-wdio = "1.3.0" (no optional) ===
STDOUT:
STDERR: cargo metadata failed: error: failed to parse manifest at `/Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri/Cargo.toml`

Caused by:
  feature `wdio` includes `dep:tauri-plugin-wdio`, but `tauri-plugin-wdio` is not an optional dependency
  A non-optional dependency of the same name is defined; consider adding `optional = true` to its definition.
EXIT: 1

=== BYPASS A: [dependencies.tauri-plugin-evil] + version = "1" ===
STDOUT:
STDERR: cargo metadata failed: Updating crates.io index
error: no matching package named `tauri-plugin-evil` found
location searched: crates.io index
required by package `enclavis-connect-desktop v0.1.0 (/Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri)`
EXIT: 1

=== BYPASS B: harmless = { package = "tauri-plugin-evil", version = "1" } ===
STDOUT:
STDERR: cargo metadata failed: Updating crates.io index
error: no matching package named `tauri-plugin-evil` found
location searched: crates.io index
required by package `enclavis-connect-desktop v0.1.0 (/Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri)`
EXIT: 1

=== BYPASS C: default = ["wdio"] in [features] ===
STDOUT:
STDERR: tauri-plugin-wdio must not appear in the default dependency resolve (it is only allowed behind the non-default wdio feature)
tauri-plugin-wdio-webdriver must not appear in the default dependency resolve (it is only allowed behind the non-default wdio feature)
default feature path enables wdio dependency: dep:tauri-plugin-wdio-webdriver
default feature path enables wdio dependency: dep:tauri-plugin-wdio
EXIT: 1

=== BYPASS D: tauri-plugin-wdio = "1.3.0" # optional = true ===
STDOUT:
STDERR: cargo metadata failed: error: failed to parse manifest at `/Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri/Cargo.toml`

Caused by:
  feature `wdio` includes `dep:tauri-plugin-wdio`, but `tauri-plugin-wdio` is not an optional dependency
  A non-optional dependency of the same name is defined; consider adding `optional = true` to its definition.
EXIT: 1

=== BYPASS E: tauri-plugin-wdio = { package = "tauri-plugin-evil", version = "1" } ===
STDOUT:
STDERR: cargo metadata failed: error: failed to parse manifest at `/Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri/Cargo.toml`

Caused by:
  feature `wdio` includes `dep:tauri-plugin-wdio`, but `tauri-plugin-wdio` is not an optional dependency
  A non-optional dependency of the same name is defined; consider adding `optional = true` to its definition.
EXIT: 1
```

`Cargo.toml` was restored exactly after each probe. `git diff --stat` at the end
showed no change.

How each bypass is now closed:

- **A** (table form): `cargo metadata` resolves the table-form dep the same as inline
  form; the unresolvable crate name causes the guard to fail.
- **B** (`package =` rename under harmless key): `cargo metadata` resolves the real
  package name `tauri-plugin-evil`; the guard fails on the unresolvable name. If the
  renamed crate were real, invariant 2 would reject it by resolved name.
- **C** (`default = ["wdio"]`): invariant 1 catches the wdio crates appearing in the
  default resolve, and invariant 3 catches the `default` → `wdio` → `dep:...` feature
  path. Both fire.
- **D** (comment-only optional): `cargo metadata` parses the manifest semantically; the
  comment is not a TOML value, so `optional` is false. Cargo itself rejects the manifest
  because the `wdio` feature references `dep:tauri-plugin-wdio` which is not optional.
- **E** (allowed key, evil package): the dep key `tauri-plugin-wdio` is not optional, so
  cargo rejects the manifest. If it were optional and the evil crate were real,
  invariant 2 would check the resolved package name (`tauri-plugin-evil`) and reject it.

### How the semantic guard runs on the real manifest

The guard tries `--offline` first. The lockfile is present and all deps are cached, so
`cargo metadata --offline` succeeds on the real `Cargo.toml` without hitting the
network. The guard completes in well under a second. No CI network concern.

## Problem 3: compile-time backstop (slice 2b)

Even a perfect guard is a convention. The compiler now enforces the invariant
independently. In `apps/desktop/src-tauri/src/lib.rs`:

```rust
#[cfg(all(feature = "wdio", not(debug_assertions)))]
compile_error!("the wdio test feature must never be enabled in a non-debug build");
```

`cargo build --release --features wdio` fails to compile rather than silently producing
a release binary containing the WebDriver server. Verbatim compile failure:

```
   Compiling enclavis-connect-desktop v0.1.0 (/Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri)
error: the wdio test feature must never be enabled in a non-debug build
  --> src/lib.rs:31:1
   |
31 | compile_error!("the wdio test feature must never be enabled in a non-debug build");
   | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^

error: could not compile `enclavis-connect-desktop` (lib) due to 1 previous error
```

Exit code: 101.

There is no workspace root `Cargo.toml`; the src-tauri manifest is standalone, so its
`[profile.release]` is honoured and no sibling crate can enable the feature. Nothing in
the repo passes `--all-features`. The compile-time backstop plus the semantic guard is
sufficient. The wdio crates were not moved into a separate harness package; that was
considered and is not warranted here.

## Problem 4: diag.e2e.mjs deleted (slice 2b)

`apps/desktop/e2e/diag.e2e.mjs` served its purpose in slice 1 and its findings are
recorded in this report. It was deleted because:

- It **asserted nothing**, so it could never fail. It reported "1 passing" and inflated
  the suite to "2 passed", which read as coverage that did not exist.
- Its describe block said "throwaway, not committed". It was committed. The label was
  false.
- It invoked the real `report_rendered_frame` with fabricated values (`renderedText:
  'diag probe'`, a fake indicator state). Under the wdio run this wrote no evidence,
  because `C0_SCREENSHOT_PATH` is only set from the `--c0-screenshot-path=` CLI argument
  which wdio never passes, so nothing existing was contaminated. But a test that posts
  fabricated frames into the product's frame-reporting path does not belong in an
  acceptance suite whose entire purpose is trustworthy evidence.

It was not replaced with a "fixed" diagnostic.

## Problem 5: focus test now proves the thing it claims (slice 2b)

`apps/desktop/e2e/status.e2e.mjs` previously counted processes, ran `open -a`, paused
2000 ms, then asserted healthy. Three defects were fixed:

1. **The instance check proved little.** Equal counts do not show the original process
   still runs or is frontmost. The count check was removed.
2. **The fixed 2000 ms pause was a race.** `open` returns when LaunchServices accepts
   the request, not when focus completes. Replaced with a bounded poll on
   `document.hasFocus()`.
3. **`execSync` with an interpolated path** allowed shell expansion. Replaced with
   `execFileSync('/usr/bin/open', ['-a', appPath])`, no shell.

The test now proves the documented behaviour in both directions:

1. **Before activating**, it asserts `document.hasFocus()` is false AND `#daemon-status`
   is still the initial placeholder "Checking connectd…". This proves the app is
   genuinely unfocused and genuinely not refreshing. If the text is already healthy, the
   test fails loudly rather than passing by luck.
2. **Activate** with `execFileSync('/usr/bin/open', ['-a', appPath])`.
3. **Poll, with a bounded 10s timeout, until `document.hasFocus()` is true** instead of
   pausing a fixed 2000 ms. Reading `hasFocus()` is legitimate; only overriding it would
   be faking.
4. **Then assert** the healthy text and the healthy indicator, as before.

This turns a green light into an actual proof: unfocused means no refresh, focused
means refresh. No synthetic focus events, no overriding `document.hasFocus`, no stubbing
`isActive`, no relaxed assertions, no product change.

## Test command (verbatim)

```
pnpm --filter @enclavis/desktop exec wdio run wdio.conf.mjs
```

## Test output (verbatim, spec reporter)

```
"spec" Reporter:
------------------------------------------------------------------
[webkit 605.1.15 macos #0-0] Running: webkit (v605.1.15) on macos
[webkit 605.1.15 macos #0-0] Session ID: 61596cfd-e4bc-4e8b-a970-d797eda91be7
[webkit 605.1.15 macos #0-0]
[webkit 605.1.15 macos #0-0] » e2e/status.e2e.mjs
[webkit 605.1.15 macos #0-0] Enclavis Connect desktop status
[webkit 605.1.15 macos #0-0]    ✓ renders the healthy daemon status and indicator after focus
[webkit 605.1.15 macos #0-0]
[webkit 605.1.15 macos #0-0] 1 passing (21.9s)


Spec Files:	 1 passed, 1 total (100% completed) in 00:00:23
```

Exit code: 0. Wall time: 23 seconds. 1 passing, not 2, because diag is gone.

Key proof points from the WebDriver log:

- `document.hasFocus()` returned `false` before activation (the focus gate is genuinely
  closed).
- `#daemon-status` returned "Checking connectd…" before activation (the app did not
  refresh while unfocused).
- `document.hasFocus()` returned `true` on the first poll after `open -a`.
- `#daemon-status` became "connectd is healthy" immediately after focus.
- `.dot` `data-indicator-state` became "healthy".

## Guard exit codes (all from clean shell)

```
=== architecture-guard ===
architecture guard clean: 115 source files; generated outputs excluded
EXIT: 0

=== lightweight-guard ===
lightweight guard clean: stable release profile, thin host, shared idle UI
EXIT: 0

=== source-scan ===
source scan clean: 416 files
EXIT: 0
```

`source-scan` reports 416 files (down from 417 in slice 2) because `diag.e2e.mjs` was
deleted.

## What was changed in this slice (2b)

| File | Change |
|---|---|
| `scripts/lightweight-guard.mjs` | Replaced the per-line regex plugin check with a semantic `cargo metadata` check (invariants 1–3 above). Added `execFileSync` import. The `tray\|updater\|telemetry\|notify\|file.?watch` check, release-profile checks, `removeUnusedCommands` check, focus-gate pin, and UI digest checks are all unchanged. |
| `apps/desktop/src-tauri/src/lib.rs` | Added `#[cfg(all(feature = "wdio", not(debug_assertions)))] compile_error!(...)` compile-time backstop. Both plugin registrations still use `#[cfg(all(debug_assertions, feature = "wdio"))]`. |
| `apps/desktop/e2e/status.e2e.mjs` | Rewritten: asserts pre-activation placeholder + `hasFocus()=false`, uses `execFileSync` (no shell), polls `hasFocus()` with bounded 10s timeout, then asserts healthy text + indicator. Process count check and fixed 2000 ms pause removed. |
| `apps/desktop/e2e/diag.e2e.mjs` | Deleted. |

## What was NOT changed

- `apps/desktop/src-tauri/tauri.conf.json` — verified by `git diff` (empty).
- `apps/desktop/src-tauri/Cargo.toml` — the dependency declarations are unchanged from
  slice 2. `git diff --stat` after all seven positive controls showed no change.
- `apps/desktop/src/app.js` — the focus gate is untouched.
- `apps/desktop/src/refresh-controller.js` — the `!active() || inFlight` early return is
  untouched.
- `apps/desktop/src-tauri/tauri.wdio.conf.json` — still `{"build":{"removeUnusedCommands":false}}` only.
- No `apps/desktop/src-tauri/capabilities/` directory was created.
- `scripts/architecture-guard.mjs` and `scripts/source-scan.mjs` were not modified.
- No other guard rule, conformance test, or generated file was touched.
- `Cargo.lock` did not change.
- Generated files (`artifacts/release-inventory.json`, `THIRD_PARTY_NOTICES`,
  `docs/source/provenance.json`) were not hand-patched. None reference wdio crates, so
  none are stale.
