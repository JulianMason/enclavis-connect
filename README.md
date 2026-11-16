# Enclavis Connect

Enclavis Connect links the AI agents and tools on your Mac to Enclavis. One local daemon, `connectd`, owns all state. The desktop app, the browser UI and the CLI are clients of that daemon.

New to the repo? Read `docs/PLAN.md` first.

## Install

Connect runs on Apple Silicon Macs with macOS 14 or later. You download it from the Enclavis website as a DMG. Enclavis signs it with its own certificate. Apple does not notarize it, so you allow it once in System Settings the first time. The npm package is not published yet.

1. Download the DMG. Check its SHA-256 with `shasum -a 256` against the checksum on the download page.
2. Open the DMG and drag Enclavis Connect to Applications.
3. Open it from Applications. When macOS stops it, open System Settings, then Privacy & Security, and click **Open Anyway**.

See `docs/release/install.md` for the full steps.

## Build

Use an Apple Silicon Mac with official Node 24.19.0, pnpm 10.33.0 and Rust from rustup first on `PATH`. An nvm shell `node` function shadows `PATH`, so run `unset -f node npm npx` first.

```sh
cargo fetch --manifest-path apps/desktop/src-tauri/Cargo.toml --locked
pnpm install --frozen-lockfile
pnpm run sources:fetch
pnpm run ci                # build, typecheck, tests and guards
pnpm run release:preview   # needs a clean tracked tree; commit first
```

`release:preview` writes the DMG, the CLI tarball, checksums and provenance to `artifacts/`. It is ad hoc signed.

`release:c5` builds the public release. It signs the app with one stable self signed identity and signs the DMG with the updater key. It needs `ENCLAVIS_SIGNING_IDENTITY` (the certificate name), `ENCLAVIS_SIGNING_KEYCHAIN` (the path of an unlocked keychain that holds it), `ENCLAVIS_UPDATER_PRIVATE_KEY` (the path of the updater key file; put its password in `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if it has one), `ENCLAVIS_UPDATER_PUBLIC_KEY`, `ENCLAVIS_UPDATER_ENDPOINT` and `ENCLAVIS_UPDATER_MANIFEST_URL`. Keep the identity and the updater key outside this repo, and use the same ones for every release: an update signed by any other certificate is refused. `pnpm run validate:c5` checks the result.

To install the build:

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

The desktop shell stays light: one menu bar item to pause or resume Connect, and no updater, telemetry or background window. Use the in-product **Update** action for Herdr and agents.
