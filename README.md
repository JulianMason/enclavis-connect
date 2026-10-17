# Enclavis Connect

Enclavis Connect is a local connection point for AI agents. C0 establishes one daemon composition path, one shared browser/Tauri UI, and honest empty status surfaces.

## Development

Build on an Apple Silicon Mac with official Node 24.19.0, pnpm 10.33.0 and Rust from rustup first on `PATH`. A shell `node` function from nvm shadows `PATH`, so remove it with `unset -f node npm npx` before building.

```sh
cargo fetch --manifest-path apps/desktop/src-tauri/Cargo.toml --locked
pnpm install --frozen-lockfile
pnpm run sources:fetch
pnpm run release:preview   # refuses a dirty tracked tree; commit first
pnpm test
pnpm run guard
```

Install and launch the desktop app built into `artifacts/`:

```sh
hdiutil attach -nobrowse -mountpoint /tmp/enclavis-connect-dmg artifacts/Enclavis-Connect-0.1.0-c4.0-macos-arm64.dmg
cp -R "/tmp/enclavis-connect-dmg/Enclavis Connect.app" /Applications/
hdiutil detach /tmp/enclavis-connect-dmg
open "/Applications/Enclavis Connect.app"
```

Or install the CLI and open Connect in the browser: `npm install -g ./artifacts/enclavis-connect-0.1.0-c4.0.tgz && enclavis-connect`. Connect signs in to `https://api.enclavis.io` by default; set `ENCLAVIS_CONNECT_DEPLOYMENT` and `ENCLAVIS_CONNECT_SIGN_IN_ORIGIN` (the origin of that deployment's sign-in page) to use another Enclavis deployment.

The public developer-preview command is `enclavis-connect` (or `npx enclavis-connect` after publication). With no subcommand it ensures the one local `connectd` owner, invokes macOS `/usr/bin/open` for a one-use capability URL, and succeeds only after the shipped page redeems that exact capability. `status`, `install`, `start`, `stop`, and explicit `uninstall --preserve|--remove` are the supported lifecycle/status commands. The exact packed tarball can be tested without a registry with `npm install ./artifacts/enclavis-connect-0.1.0-c0.0.tgz`.

The browser host is served by the same packaged `connectd` on `127.0.0.1`; it is capability-gated and does not expose an unauthenticated localhost admin API. Tauri and browser use the exact same UI source/build and observe the same daemon-owned SQLite projection.

The supported build/runtime baseline is official Node 24.19.0 LTS. The npm lifecycle copies the immutable sidecar into a versioned Connect-owned application-data runtime directory before registering one per-user LaunchAgent; it never points into an npm cache and uses no postinstall action.

The C0 developer preview supports Apple Silicon (`arm64`) on macOS 14+. Intel, Windows and Linux artifacts are deliberately not implied or shipped.

The website release is an unsigned/ad-hoc web download for Apple Silicon (`arm64`) macOS. The DMG is labelled `Developer Preview — not notarized`; it does not claim Apple Developer ID signing, warning-free Gatekeeper distribution, App Store distribution, or an updater service. To open an ad-hoc download, right-click the DMG or app in Finder and choose **Open**, then choose **Open** again in the macOS warning. The npm package is installed with `npm install enclavis-connect@0.1.0-c4.0` (or `npx --yes enclavis-connect@0.1.0-c4.0`). Download the exact DMG and checksums from the GitHub website release, verify SHA-256 before opening, and use the in-product **Update** action for Herdr, vendor-owned agents, or Connect-managed agents; those actions retain their existing owner, verification and rollback paths. Run `pnpm run release:preview` to create the exact DMG/npm inventory, checksums and provenance, `pnpm run smoke:browser` for browser security negatives, and `pnpm run live:c0` for the artifact-bound journey. See `docs/release/install.md` and `docs/live-proof/README.md`.

The Tauri shell is deliberately lightweight: no tray, updater, telemetry, watcher, background window or unnecessary plugin. Browser and Tauri use the same five dependency-free UI files: `index.html`, `app.js`, `render.js`, `styles.css` and `refresh-controller.js`. Status refreshes immediately once, pauses while hidden and otherwise uses a visible-only 15-second cadence with bounded backoff. Release inventory and C0-LIVE evidence measure the exact app/DMG/sidecar/UI sizes and the quiescent Tauri parent, WebKit children and `connectd` resource profile.
