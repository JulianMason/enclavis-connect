# WebdriverIO macOS spike

Branch: `spike/wdio-macos`
Date: 2026-08-18

## Verdict

**FAIL (red spike, honest result).** The embedded WebdriverIO provider launches and
drives the Enclavis Connect desktop app on macOS with zero permissions and zero human
interaction. The status assertion stays red because the app's refresh controller only
polls when the window is visible **and focused**, and a WebDriver-launched window is not
the macOS key/frontmost window. Installing the companion `tauri-plugin-wdio` crate and
disabling `removeUnusedCommands` for the debug build did not resolve the focus gate,
because the service's `ensureActiveWindowFocus()` only switches the WebDriver session's
current window handle — it does not bring the OS window to front or make it key. No
product change was made to fake focus.

## What was added (all debug-only, exact versions)

### Rust crates (`apps/desktop/src-tauri/Cargo.toml`)

| Crate | Version | Published |
|---|---|---|
| `tauri-plugin-wdio` | 1.3.0 | 2026-08-03 |
| `tauri-plugin-wdio-webdriver` | 1.3.0 | (already present from prior run) |

Both resolve from `crates.io` under the `github.com/webdriverio/desktop-mobile` project.
`tauri-plugin-wdio` is the companion crate that registers the `plugin:wdio|*` commands
(`get_window_states`, `list_windows`, `get_active_window_label`, `execute`,
`log_frontend`, `debug_plugin`). `tauri-plugin-wdio-webdriver` embeds the W3C WebDriver
HTTP server on port 4445.

### Plugin registration (`apps/desktop/src-tauri/src/lib.rs`)

Both plugins are registered under `#[cfg(debug_assertions)]`, so they are compiled out of
release builds:

```rust
let builder = tauri::Builder::default();
#[cfg(debug_assertions)]
let builder = builder.plugin(tauri_plugin_wdio::init());
#[cfg(debug_assertions)]
let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
```

### Overlay config (`apps/desktop/src-tauri/tauri.wdio.conf.json`)

A new, minimal overlay config that only flips `removeUnusedCommands` to `false`:

```json
{ "build": { "removeUnusedCommands": false } }
```

The real `apps/desktop/src-tauri/tauri.conf.json` is **unchanged** (verified by
`git diff` — empty). `removeUnusedCommands: true` still governs the release build. The
overlay is only applied when both `--config` flags are passed to `tauri build --debug`.

### Node packages (`apps/desktop/package.json`, from prior run)

`@wdio/cli`, `@wdio/local-runner`, `@wdio/mocha-framework`, `webdriverio` at 9.30.1;
`@wdio/tauri-service` at 1.3.0.

### Capabilities

No `apps/desktop/src-tauri/capabilities/default.json` was added. See the Findings section
for why this matters and why it was deliberately left out.

## Build command (verbatim)

```
pnpm --filter @enclavis/desktop exec tauri build --debug \
  --config /Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri/tauri.conf.json \
  --config /Users/owner/Developer/enclavis-connect/apps/desktop/src-tauri/tauri.wdio.conf.json
```

The build downloaded `tauri-plugin-wdio v1.3.0`, compiled both crates, and produced the
debug bundle at `apps/desktop/src-tauri/target/debug/bundle/macos/Enclavis Connect.app`.
Build time: 45.3s (incremental).

## Test command (verbatim)

```
pnpm --filter @enclavis/desktop exec wdio run wdio.conf.mjs
```

## Test output (verbatim, spec reporter)

```
[webkit 605.1.15 macos #0-0] » e2e/diag.e2e.mjs
[webkit 605.1.15 macos #0-0] diagnostic (throwaway, not committed)
[webkit 605.1.15 macos #0-0]    ✓ captures app state under embedded webdriver
[webkit 605.1.15 macos #0-0] 1 passing (43ms)

[webkit 605.1.15 macos #0-1] » e2e/status.e2e.mjs
[webkit 605.1.15 macos #0-1] Enclavis Connect desktop status
[webkit 605.1.15 macos #0-1]    ✖ renders the healthy daemon status and indicator
[webkit 605.1.15 macos #0-1] 1 failing (1m 10.1s)
[webkit 605.1.15 macos #0-1] 1) ... #daemon-status did not become healthy within 60s
[webkit 605.1.15 macos #0-1]     at async Context.<anonymous> (file:///.../e2e/status.e2e.mjs:4:5)

Spec Files:  1 passed, 1 failed, 2 total (100% completed) in 00:01:11
```

Exit code: 1. Wall time: 71 seconds. No hang, no dialog.

## Diagnostic data (captured via `browser.execute` / `browser.executeAsync`)

The `e2e/diag.e2e.mjs` diagnostic test (kept on the branch for reproducibility) probes
the live app under WebDriver. Verbatim console output from the final run:

```
DIAG_STATE={"coreInvoke":"function","dotState":"unavailable","hasFocus":false,"location":"tauri://localhost","statusText":"Checking connectd…","tauri":"object","visibility":"visible","wdioOriginalCore":"undefined"}
DIAG_INVOKE={"daemonStatus":"healthy","ok":true,"socketTransport":"unix-domain"}
DIAG_WDIO_LIST_WINDOWS={"executeError":"WebDriverError: wdio.list_windows not allowed. Permissions associated with this command: wdio:allow-list-windows when running \"execute/async\" with method \"POST\""}
DIAG_WDIO_WINDOW_STATES={"executeError":"WebDriverError: wdio.get_window_states not allowed. Permissions associated with this command: wdio:allow-get-window-states when running \"execute/async\" with method \"POST\""}
DIAG_WDIO_ACTIVE_LABEL={"executeError":"WebDriverError: wdio.get_active_window_label not allowed. Permissions associated with this command: wdio:allow-get-active-window-label when running \"execute/async\" with method \"POST\""}
DIAG_REPORT_RENDERED_FRAME={"ok":true}
```

### What this proves

- `document.visibilityState` = `"visible"` — the window is on screen.
- `document.hasFocus()` = `false` — the window is **not** the macOS key window. This is
  the `isActive()` gate at `apps/desktop/src/app.js:63`, and it never becomes true.
- `#daemon-status` text = `"Checking connectd…"` — the literal initial HTML, unchanged
  for the full 60s because `refresh()` never ran.
- `.dot` `data-indicator-state` = `"unavailable"` — the initial indicator state.
- `connect_status` (custom Tauri command) **succeeds** when invoked directly: the daemon
  reports `healthy` over a `unix-domain` socket. The daemon is up; the app simply never
  asked it because `isActive()` returned false.
- `report_rendered_frame` (custom Tauri command) **succeeds** when invoked directly
  (`{"ok":true}`). The three `generate_handler!` commands remain callable.
- `plugin:wdio|list_windows`, `plugin:wdio|get_window_states`,
  `plugin:wdio|get_active_window_label` are **present in the binary** (the
  `removeUnusedCommands: false` overlay took effect — they were not stripped) but
  **blocked by the Tauri ACL**: `"wdio.list_windows not allowed. Permissions associated
  with this command: wdio:allow-list-windows"`. No `capabilities/default.json` grants
  `wdio:allow-*`, so every `plugin:wdio|*` call is rejected at the permission layer.
- `window.__wdio_original_core__` = `undefined` — the frontend `@wdio/tauri-plugin`
  import was not added (the frontend never imports it), so the service's direct-eval
  channel cannot find the wrapped invoke. The service logs:
  `Failed to get window states: Error: Tauri core.invoke not available after 5s timeout`.

## Permission evidence (verbatim `log show`)

Command run immediately after the test, without touching the machine:

```
/usr/bin/log show --predicate 'subsystem == "com.apple.TCC"' --info --last 15m
```

50,167 total TCC lines across all processes; 46 named `com.enclavis.connect` or
`enclavis-connect-desktop`. **Zero** lines named `node` or `wdio` as a process
identifier or binary path. **Zero** enclavis-relevant lines contained `preflight`,
`prompt`, `dialog`, `granted`, or `denied`.

The only services probed by the app were standard WebKit media probes, each issued once
and answered in milliseconds with no dialog:

| Service | Count |
|---|---|
| `kTCCServiceCamera` | 1 |
| `kTCCServiceListenEvent` | 1 |
| `kTCCServiceMicrophone` | 1 |

Representative lines (from the 46 enclavis-relevant entries):

```
enclavis-connect-desktop: (TCC) [com.apple.TCC:access] SEND: 0/7 synchronous to com.apple.tccd: request: msgID=58769.1, function=TCCAccessRequest, service=kTCCServiceListenEvent,
tccd: [com.apple.TCC:access] AUTHREQ_ATTRIBUTION: msgID=58769.1, attribution={responsible={TCCDProcess: identifier=com.microsoft.VSCode, pid=24297, ...}, requesting={TCCDProcess: identifier=com.enclavis.connect, pid=58769, ... binary_path=.../target/debug/bundle/macos/Enclavis Connect.app/Contents/MacOS/enclavis-connect-desktop}, }
enclavis-connect-desktop: (TCC) [com.apple.TCC:access] RECV: synchronous reply <dictionary: ...> { count = 6, ... }
enclavis-connect-desktop: (WebKit) [com.apple.TCC:access] WebContent[58777] TCCAccessRequest_block_invoke: Connection invalid
```

The `Connection invalid` / `XPC_ERROR_CONNECTION_INVALID` lines are WebKit's user-tccd
probe failing silently (no user-session tccd for the spawned context); the request is
dropped without a prompt. The `AUTHREQ_ATTRIBUTION` lines are TCC's attribution logging
for every access request, not prompts. TCC attributes responsibility to the parent
process (`com.microsoft.VSCode`, the terminal host); no prompt was shown to the user.

**The run completed with zero human interaction.** No Accessibility grant, no Automation
grant, no System Settings change, no `sudo`, no `osascript` was used or needed.

## Findings and frictions

### 1. `removeUnusedCommands` — resolved by the overlay

`tauri.conf.json` ships with `"removeUnusedCommands": true`. Tauri strips commands it
cannot see invoked from the frontend. Our frontend never calls `plugin:wdio|*` (the
service injects those calls at runtime via `executeAsyncScript`), so without the overlay
the focus commands would be stripped and the service would see "command not found".

The overlay `tauri.wdio.conf.json` with `{"build":{"removeUnusedCommands":false}}`
merged via the second `--config` flag. The diagnostic confirms the commands are present:
the ACL rejects them with a permission error (`wdio.list_windows not allowed`), not a
"command not found" error. So the merge took effect.

The real `tauri.conf.json` is untouched. Release builds use only the real config, so
`removeUnusedCommands: true` still applies and the release binary is not affected.

### 2. Capabilities — the missing `wdio:allow-*` permissions

The companion crate's commands are registered but **not permitted** by any capability.
Tauri v2's ACL rejects every `plugin:wdio|*` call with:
`"wdio.<command> not allowed. Permissions associated with this command: wdio:allow-<command>"`.

The fix would be to add `apps/desktop/src-tauri/capabilities/default.json` granting
`wdio:default` (or the individual `wdio:allow-list-windows`,
`wdio:allow-get-window-states`, `wdio:allow-get-active-window-label` permissions).

This was **deliberately not done** for this spike, for two reasons:

1. **It would not change the verdict.** Even with the permissions granted, the service's
   direct-eval channel still fails (see §3 below), and even with the channel fixed,
   `ensureActiveWindowFocus()` only switches the WebDriver session handle — it does not
   bring the OS window to front (see §4 below). `document.hasFocus()` would remain
   false and the assertion would still fail.
2. **Release-binary safety.** A `capabilities/default.json` is auto-loaded by Tauri from
   `src-tauri/capabilities/` for every build, including release. If it references
   `wdio:default` but the `tauri-plugin-wdio` crate is not registered in release
   (it is `#[cfg(debug_assertions)]`), the release build would fail to resolve the
   permission. Gating a capability file to debug-only requires either an explicit
   `app.security.capabilities` list in the overlay (which means touching the real config
   or relying on merge semantics) or a `platforms` field (which gates by OS, not by
   debug/release). Neither is byte-for-byte safe for the release binary without further
   plumbing that is out of scope for a spike.

### 3. CSP — not a blocker

`tauri.conf.json` sets `"csp": "default-src 'self'; style-src 'self'; script-src 'self'"`.
The embedded WebDriver server communicates via HTTP on `127.0.0.1:4445` at the native
level, not through the webview's fetch, so CSP does not gate WebDriver traffic. The
`plugin:wdio|log_frontend` console-forwarding script is injected via
`executeAsyncScript` (a WebDriver primitive), which bypasses CSP. No CSP change was
needed and none was made.

### 4. The focus gate — the real blocker, and why the service cannot resolve it

`apps/desktop/src/app.js:63`:

```js
isActive: () => document.visibilityState === "visible" && document.hasFocus(),
```

The refresh controller only polls when the window is visible **and focused**. Under
WebDriver the window is visible (`visibilityState === "visible"`) but not focused
(`document.hasFocus() === false`), because macOS does not make a subprocess-spawned app
the key/frontmost window.

`@wdio/tauri-service` implements `ensureActiveWindowFocus()` (in
`node_modules/@wdio/tauri-service/dist/esm/index.js:3024`). Its flow:

1. Call `plugin:wdio|get_window_states` via `browser.tauri.execute(...)`.
2. Find the active window (visible+focused > visible > focused > first).
3. If the current WebDriver title differs from the active window's title, call
   `switchToWindowByTitle`, which iterates handles and calls `browser.switchToWindow(handle)`.

The embedded driver's `switch_to_window` handler
(`tauri-plugin-wdio-webdriver-1.3.0/src/server/handlers/window.rs:104`) only updates
`session.current_window` (a string label) and clears the frame context. It does **not**
call `makeKeyAndOrderFront`, `set_focus`, `NSApplication.activate`, or any other OS-level
focus API. So even if steps 1–3 succeeded, the OS window would not become key and
`document.hasFocus()` would stay false.

For our single-window app the situation is even starker: there is only one window, so
`findActiveWindow` would return it, the current title would already match, and
`ensureActiveWindowFocus` would log "Already on active window, no switch needed" and
return without doing anything at all.

In practice the service never gets that far because of two upstream failures:

- **ACL**: `plugin:wdio|get_window_states` is rejected (`wdio.get_window_states not
  allowed`). `getWindowStates()` catches the error and returns `[]`, so
  `ensureActiveWindowFocus` logs "No window states available, skipping focus check" and
  returns.
- **Direct-eval channel**: even if the ACL were fixed, the service's
  `browser.tauri.execute()` uses a direct-eval channel that waits for
  `window.__wdio_original_core__` (set up by the frontend `@wdio/tauri-plugin` import,
  which we do not ship). It times out after 5s with `"Tauri core.invoke not available
  after 5s timeout"`.

**Conclusion:** the focus gate cannot be resolved by the service or the companion crate
without either (a) a product change that brings the window to front via a Tauri window
API such as `setFocus()`, or (b) faking `document.hasFocus()`. Option (a) is a product
change the brief forbids for this spike; option (b) is explicitly disallowed. The honest
result is red.

### 5. Do the crates link into the release binary?

No. Both crates' `init()` registrations are `#[cfg(debug_assertions)]`. In a release
build `debug_assertions` is false, so no symbol from either crate is referenced. The
release profile (`lto = true`, `strip = true`, `opt-level = "s"`, `codegen-units = 1`)
dead-strips unreferenced code. The crates are still compiled by cargo (they are in
`[dependencies]`, not target-gated), but their object code is not linked into the final
release binary. The release `tauri.conf.json` is unchanged, so `removeUnusedCommands:
true` still applies and no `plugin:wdio|*` commands are exposed in release.

I did **not** rebuild the release binary during this spike to avoid mutating it and to
stay within the "do not run release:preview / ci" constraint. `Cargo.lock` did change
(added `tauri-plugin-wdio v1.3.0`); if a generated release inventory or provenance file
derives its crate list from `Cargo.lock`, that file is now stale and should be
regenerated by the normal release pipeline rather than hand-patched.

### 6. The three existing commands still work

- `connect_status` — directly invoked via `browser.executeAsync`, returned
  `{product.daemon.status: "healthy", socketTransport: "unix-domain"}`.
- `report_rendered_frame` — directly invoked via `browser.executeAsync` with a minimal
  `unavailable` payload, returned `{"ok":true}`.
- `connect_lifecycle` — not invoked (it would stop/uninstall the daemon and disrupt the
  spike environment). It is registered via the same `tauri::generate_handler!` macro as
  the other two; `generate_handler!` commands are not gated by the Tauri ACL, so adding
  the wdio plugin does not affect their callability.

## What this does not prove

- **It does not prove that WebdriverIO can drive the app to a green status assertion on
  macOS.** The focus gate blocks the app's own refresh loop, and the service has no
  mechanism to make the OS window key without a product change.
- **It does not prove the `plugin:wdio|*` commands resolve end-to-end.** They are
  present in the binary but blocked by the ACL, and the service's direct-eval channel
  cannot reach them without the frontend `@wdio/tauri-plugin` import. Granting
  `wdio:default` and importing the frontend plugin would let the commands resolve, but
  per the analysis above that would still not fix the focus gate.
- **It does not prove the release binary is byte-for-byte identical.** `Cargo.lock`
  changed (one crate added). The release `tauri.conf.json` is unchanged and the plugin
  registrations are `#[cfg(debug_assertions)]`, so the release binary's behaviour and
  command surface are unchanged, but a byte-level comparison was not performed.
- **It does not exercise `connect_lifecycle`, credentials, OAuth, catalogue invocation,
  agent mutation, or durable invocation recovery.** C0 scope: status and empty
  snapshots only.
- **It does not prove cross-platform behaviour.** The spike is macOS-only (arm64,
  WebKit/WKWebView). Linux WebKitGTK and Windows WebView2 have different focus
  semantics and were not tested.
