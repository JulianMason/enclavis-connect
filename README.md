# Enclavis Connect

Enclavis Connect links the AI agents and tools on your Mac to Enclavis. One local daemon, `connectd`, owns all state. The desktop app, the browser UI and the CLI are clients of that daemon.

New to the repo? Read `docs/PLAN.md` first.

## Install

The current release is an unsigned developer preview for Apple Silicon Macs on macOS 14 or later. You get it as a DMG. A signed and notarized download is coming. The npm package is not published yet.

1. Download the DMG and `checksums-sha256.txt`, or build them yourself (see below).
2. Check the DMG SHA-256 against the checksum file.
3. Open the DMG and drag Enclavis Connect to Applications.
4. The app is ad hoc signed. Right-click it in Finder, choose **Open**, then choose **Open** again in the macOS warning.

See `docs/release/install.md` for details.

## Build

Use an Apple Silicon Mac with official Node 24.19.0, pnpm 10.33.0 and Rust from rustup first on `PATH`. An nvm shell `node` function shadows `PATH`, so run `unset -f node npm npx` first.

```sh
cargo fetch --manifest-path apps/desktop/src-tauri/Cargo.toml --locked
pnpm install --frozen-lockfile
pnpm run sources:fetch
pnpm run ci                # build, typecheck, tests and guards
pnpm run release:preview   # needs a clean tracked tree; commit first
```

`release:preview` writes the DMG, the CLI tarball, checksums and provenance to `artifacts/`. To install the build:

```sh
hdiutil attach -nobrowse -mountpoint /tmp/enclavis-connect-dmg artifacts/Enclavis-Connect-0.1.0-c4.0-macos-arm64.dmg
cp -R "/tmp/enclavis-connect-dmg/Enclavis Connect.app" /Applications/
hdiutil detach /tmp/enclavis-connect-dmg
open "/Applications/Enclavis Connect.app"
```

Or install the CLI tarball and open Connect in the browser:

```sh
npm install -g ./artifacts/enclavis-connect-0.1.0-c4.0.tgz && enclavis-connect
```

## Use

`enclavis-connect` with no subcommand starts the one local `connectd` and opens the UI with a one-use capability URL. `status`, `install`, `start`, `stop` and `uninstall --preserve|--remove` manage the daemon.

Connect signs in to `https://api.enclavis.io` by default. To use another Enclavis deployment, set `ENCLAVIS_CONNECT_DEPLOYMENT` and `ENCLAVIS_CONNECT_SIGN_IN_ORIGIN` (the origin of that deployment's sign-in page).

The browser UI is served by `connectd` on `127.0.0.1`. It is capability gated. There is no unauthenticated localhost admin API. The desktop app and the browser load the same built UI from `apps/web/dist`.

The desktop shell stays light: no tray, updater, telemetry or background window. Use the in-product **Update** action for Herdr and agents.
