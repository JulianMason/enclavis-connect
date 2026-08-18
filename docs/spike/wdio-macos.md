# WebdriverIO macOS spike

Branch: `spike/wdio-macos`
Date: 2026-08-18

## Verdict

**PASS (green test, honest result).** The embedded WebdriverIO provider launches and
drives the Enclavis Connect desktop app on macOS with zero permissions and zero human
interaction. The status assertion is green because the test brings the real window to
the macOS key position using `/usr/bin/open -a`, which activates the already-running
app instance without spawning a second one. No product code was changed. No focus was
faked. The wdio crates are now feature-gated so they are genuinely absent from the
release dependency tree, and the guard has been narrowed to permit them only as
optional dependencies.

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

### Step 2b. Guard line 74 narrowed

`scripts/lightweight-guard.mjs` line 74 was:

```js
if (/tauri-plugin-|tray|updater|telemetry|notify|file.?watch/i.test(cargo)) fail("unnecessary Tauri plugins/features are forbidden");
```

Now:

```js
if (/tray|updater|telemetry|notify|file.?watch/i.test(cargo)) fail("unnecessary Tauri plugins/features are forbidden");
for (const line of cargo.split("\n")) {
  const plugin = line.match(/^\s*(tauri-plugin-\S+)\s*=/);
  if (!plugin) continue;
  if (plugin[1] === "tauri-plugin-wdio" || plugin[1] === "tauri-plugin-wdio-webdriver") {
    if (!/optional\s*=\s*true/.test(line)) fail(`${plugin[1]} must be declared optional = true`);
  } else {
    fail(`unnecessary Tauri plugin dependency: ${plugin[1]}`);
  }
}
```

The `tray|updater|telemetry|notify|file.?watch` check is unchanged. The
`tauri-plugin-` check now iterates over each line of `Cargo.toml`, matches dependency
declarations (lines starting with `tauri-plugin-...= `), and:
- For `tauri-plugin-wdio` and `tauri-plugin-wdio-webdriver`: requires `optional = true`
  on the same line. A plain `tauri-plugin-wdio = "1.3.0"` fails.
- For any other `tauri-plugin-*`: fails unconditionally.

No other guard rule was touched. Line 78 (focus gate pin) is unchanged. Line 67
(`removeUnusedCommands` must remain enabled) is unchanged. The release-profile checks,
architecture-guard, source-scan, and all conformance tests are untouched.

### Positive controls (both verified)

**Control 1: non-wdio plugin.** Temporarily added `tauri-plugin-foo = "1"` to
`Cargo.toml`:

```
unnecessary Tauri plugin dependency: tauri-plugin-foo
EXIT: 1
```

**Control 2: wdio crate without optional.** Temporarily changed
`tauri-plugin-wdio = { version = "1.3.0", optional = true }` back to
`tauri-plugin-wdio = "1.3.0"`:

```
tauri-plugin-wdio must be declared optional = true
EXIT: 1
```

Both were reverted immediately after capture. The guard passes on the real `Cargo.toml`:

```
lightweight guard clean: stable release profile, thin host, shared idle UI
EXIT: 0
```

## Test command (verbatim)

```
pnpm --filter @enclavis/desktop exec wdio run wdio.conf.mjs
```

## Test output (verbatim, spec reporter)

```
"spec" Reporter:
------------------------------------------------------------------
[webkit 605.1.15 macos #0-0] Running: webkit (v605.1.15) on macos
[webkit 605.1.15 macos #0-0] Session ID: 99117a1f-2585-4017-aaa6-af2b8d823596
[webkit 605.1.15 macos #0-0]
[webkit 605.1.15 macos #0-0] » e2e/diag.e2e.mjs
[webkit 605.1.15 macos #0-0] diagnostic (throwaway, not committed)
[webkit 605.1.15 macos #0-0]    ✓ captures app state under embedded webdriver
[webkit 605.1.15 macos #0-0]
[webkit 605.1.15 macos #0-0] 1 passing (44ms)
------------------------------------------------------------------
[webkit 605.1.15 macos #0-1] Running: webkit (v605.1.15) on macos
[webkit 605.1.15 macos #0-1] Session ID: 6c4b07fe-9987-47d7-95bc-c8463121fdb5
[webkit 605.1.15 macos #0-1]
[webkit 605.1.15 macos #0-1] » e2e/status.e2e.mjs
[webkit 605.1.15 macos #0-1] Enclavis Connect desktop status
[webkit 605.1.15 macos #0-1]    ✓ renders the healthy daemon status and indicator
[webkit 605.1.15 macos #0-1]
[webkit 605.1.15 macos #0-1] 1 passing (25.7s)


Spec Files:	 2 passed, 2 total (100% completed) in 00:00:27
```

Exit code: 0. Wall time: 27 seconds. No hang, no dialog.

## Diagnostic data (from diag.e2e.mjs, same run)

```
ROUTE_A: before=3 after=3
DIAG_STATE={"coreInvoke":"function","dotState":"unavailable","hasFocus":false,"location":"tauri://localhost","statusText":"Checking connectd…","tauri":"object","visibility":"visible","wdioOriginalCore":"undefined"}
DIAG_INVOKE={"daemonStatus":"healthy","ok":true,"socketTransport":"unix-domain"}
DIAG_WDIO_LIST_WINDOWS={"executeError":"WebDriverError: wdio.list_windows not allowed. Permissions associated with this command: wdio:allow-list-windows when running \"execute/async\" with method \"POST\""}
DIAG_WDIO_WINDOW_STATES={"executeError":"WebDriverError: wdio.get_window_states not allowed. Permissions associated with this command: wdio:allow-get-window-states when running \"execute/async\" with method \"POST\""}
DIAG_WDIO_ACTIVE_LABEL={"executeError":"WebDriverError: wdio.get_active_window_label not allowed. Permissions associated with this command: wdio:allow-get-active-window-label when running \"execute/async\" with method \"POST\""}
DIAG_REPORT_RENDERED_FRAME={"ok":true}
```

The diag test runs before the status test, so `hasFocus: false` is the expected initial
state. The status test then calls `open -a` and the window becomes key.

### Existing commands still work

- `connect_status` — returned `{"daemonStatus":"healthy","ok":true,"socketTransport":"unix-domain"}`.
- `report_rendered_frame` — returned `{"ok":true}`.
- `plugin:wdio|*` commands — still ACL-rejected (no capabilities were added; Route A
  does not need them).

## Guard exit codes (all from clean shell)

```
=== architecture-guard ===
architecture guard clean: 116 source files; generated outputs excluded
EXIT: 0

=== lightweight-guard ===
lightweight guard clean: stable release profile, thin host, shared idle UI
EXIT: 0

=== source-scan ===
source scan clean: 417 files
EXIT: 0
```

## What was changed in this slice

| File | Change |
|---|---|
| `apps/desktop/e2e/status.e2e.mjs` | Added Route A: `open -a` to bring the real window to key position before the assertion. Counts processes before/after to verify no second instance. |
| `apps/desktop/src-tauri/Cargo.toml` | Made both wdio crates `optional = true`, added `[features] wdio = [...]` (not in default). |
| `apps/desktop/src-tauri/src/lib.rs` | Changed both plugin registrations from `#[cfg(debug_assertions)]` to `#[cfg(all(debug_assertions, feature = "wdio"))]`. |
| `scripts/lightweight-guard.mjs` | Narrowed line 74: `tauri-plugin-` check now per-line, exempts the two wdio crates only when `optional = true`. |

## What was NOT changed

- `apps/desktop/src-tauri/tauri.conf.json` — verified by `git diff` (empty).
- `apps/desktop/src/app.js` — the focus gate is untouched.
- `apps/desktop/src/refresh-controller.js` — the `!active() || inFlight` early return is untouched.
- `apps/desktop/src-tauri/tauri.wdio.conf.json` — still `{"build":{"removeUnusedCommands":false}}` only.
- No `apps/desktop/src-tauri/capabilities/` directory was created.
- No other guard rule, conformance test, or generated file was touched.
- `Cargo.lock` did not change.
- Generated files (`artifacts/release-inventory.json`, `THIRD_PARTY_NOTICES`,
  `docs/source/provenance.json`) were not hand-patched. None reference wdio crates, so
  none are stale.
