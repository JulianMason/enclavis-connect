# CI and releases

Four GitHub workflows build Connect. `ci.yml` checks Connect on both Mac chips. `linux.yml` checks every push on Linux, as `docs/platforms/linux.md` describes. `windows.yml` checks every push on Windows, as `docs/platforms/windows.md` describes. `release.yml` builds the release files and attaches them to a draft release. None of them signs, notarizes or publishes anything, and none holds a key or a secret.

## When the jobs run

Mac minutes cost GitHub the most, so the Mac jobs in `ci.yml` run only for a push to `main`, a pull request, or a run by hand (Actions, then CI, then Run workflow, or `gh workflow run ci.yml --ref <branch>`). A push to any other branch runs Linux and Windows only. The release builds on both Macs in its own jobs.

`ci.yml`, `linux.yml` and `windows.yml` each set `concurrency` with `cancel-in-progress`. A newer run on the same branch cancels the older one. For `ci.yml` the event is part of the group, so a push never cancels a run by hand. A called workflow sees its caller's name, so the Linux and Windows runs that a release calls have groups of their own, and no push can cancel them. The release itself never cancels a run in progress.

## Pin updates

`pin-updates.yml` runs once a day and by hand. It lists every pin in the run summary with `node scripts/update-pins.mjs`. For Node, OpenCode Browse and Deadbolt it also writes the newer release with `--write`, rebuilds the files made from the pins, and opens one pull request per upstream on `pin-updates/<name>`, or updates the open one. Each new digest comes from the downloaded bytes, after the upstream signature or published checksum is checked. A push made with the workflow token starts no workflow, so the update workflow starts `ci.yml`, `linux.yml` and `windows.yml` on the branch with `workflow_dispatch`. Nothing merges by itself. The reference corpora are reported only. GitHub Actions may open the pull requests only when Settings, Actions, General, Workflow permissions has "Allow GitHub Actions to create and approve pull requests" on. `.github/dependabot.yml` opens one grouped pull request a week each for npm, Cargo and GitHub Actions.

## Runners

The jobs use the GitHub hosted runner labels from the GitHub runner reference at https://docs.github.com/en/actions/reference/runners/github-hosted-runners and the list at https://github.com/actions/runner-images.

- `macos-15` is a Mac with Apple silicon (arm64).
- `macos-15-intel` is a Mac with an Intel chip (x64).
- `ubuntu-24.04` is Linux on x64, and `ubuntu-24.04-arm` is Linux on arm64.
- `windows-2025` is Windows Server 2025 on x64.

GitHub no longer offers `macos-14`. Every action is pinned by its full commit SHA, with the version in a comment above it. The shared setup is in `.github/actions/macos-setup`: Node 24.24.0, Bun 1.4.5, the same as Linux (OpenCode loads Connect's plugin under Bun, and the suite proves it), pnpm 10.33.0, Rust 1.97.1 for the runner's own chip, the cargo graph and `pnpm install --frozen-lockfile`.

## What each CI job proves

### macos-arm64

1. `sources:fetch` downloads the pinned Node for Apple silicon and checks its SHA-256 and its licence.
2. `release:preview` builds the ad-hoc signed DMG, the `enclavis-connect` and SDK npm tarballs, and the packaged daemon from a clean tree.
3. `ci` builds the types, runs the typecheck, the Rust tests, the test suite and the guards, and fails when a generated file differs from the one checked in.
4. `test:installed-package`, `smoke:installed`, `smoke:host-lifecycle` and `smoke:browser` install the packed CLI and drive the packaged daemon.

### macos-intel

1. `sources:fetch` downloads the pinned Node for Intel and checks it the same way.
2. `ci` runs the same build, typecheck, Rust tests, test suite and guards on Intel.
3. `package:daemon` and `package:headless --target darwin-x64` build the Intel daemon and the darwin-x64 headless tarball.
4. `smoke:headless` (`scripts/headless-tarball-smoke.mjs`) unpacks that tarball, starts its daemon on loopback with a fresh data folder, asks the tarball's own `enclavis-connect status`, and stops it.
5. `pnpm --filter @enclavis/desktop build --target x86_64-apple-darwin` builds the Intel app and DMG with the Intel daemon inside.

## Cut a release

Run the Release workflow by hand: in GitHub open Actions, then Release, then Run workflow, and pick the branch. Or run `gh workflow run release.yml --ref <branch>`. Pushing a tag that starts with `v` runs it too.

Either way the result is a draft release. A draft makes no tag and only people with write access see it. Its name is the tag that was pushed, or `connect-<version>-run-<run id>` for a run by hand.

The jobs:

- `darwin-arm64` on `macos-15`: the arm64 DMG, the CLI and SDK npm tarballs, and the darwin-arm64 headless tarball, which it starts and stops once.
- `darwin-x64` on `macos-15-intel`: the Intel DMG and the darwin-x64 headless tarball, which it starts and stops once.
- `linux` calls `linux.yml` itself, so the Linux tarballs come from the same build, test suite and systemd smoke as every Linux push. It makes the linux-x64 and linux-arm64 headless tarballs and the x64 and arm64 desktop deb and AppImage, each set with its own `SHA256SUMS`.
- `windows` calls `windows.yml` itself: the Windows test suite, then the win32-x64 zip and its live smoke. It makes the zip with its own `SHA256SUMS`.
- `assemble` on Ubuntu: it checks each Linux tarball, each Linux deb and AppImage and the Windows zip against their own `SHA256SUMS`, lays out and runs `npm pack` on the headless npm packages, fills the Homebrew cask and formula, adds a copy of each download under a name with no version (see below), writes one `SHA256SUMS` for every file, checks it, uploads all of it as the `connect-release` workflow artifact, and attaches it to the draft.

`package:headless` downloads the official Node archive for each target and `SHASUMS256.txt` from nodejs.org. It refuses the archive unless its SHA-256 matches both that file and the pin in `sources/runtime-pins.json`.

To check a run's files, download the `connect-release` artifact, or the draft's files, into one folder and run `shasum -a 256 -c SHA256SUMS`.

The Homebrew cask and formula are filled with both DMGs and all four headless tarballs. If one is missing, the assemble job fails.

### Names that never change

Each download is in the release twice: under its versioned name and as a byte copy under a name with no version. So `https://github.com/JulianMason/enclavis-connect/releases/latest/download/<name>` always gets the newest, and the download page needs no version for its links:

- `Enclavis-Connect-macos-arm64.dmg` (added by `scripts/cut-release.sh` from the signed DMG, step 4 below)
- `Enclavis-Connect-macos-x64.dmg` (the CI build, ad hoc signed)
- `Enclavis-Connect-linux-x64.AppImage` and `Enclavis-Connect-linux-arm64.AppImage`
- `Enclavis-Connect-linux-x64.deb` and `Enclavis-Connect-linux-arm64.deb`
- `enclavis-connect-win32-x64.zip`

Every copy is in `SHA256SUMS`. `scripts/install.sh` picks only versioned names, so the copies do not change what it installs.

### Windows

The win32-x64 zip joins the release beside the tarballs and is listed in `SHA256SUMS`. The headless npm packages include `enclavis-connect-headless-win32-x64`, with `connectd.exe` taken from the zip, so `npm install -g enclavis-connect-headless` works on Windows too. Homebrew has no Windows line.

## What is not signed

Every file the workflow makes is unsigned for distribution until the owner runs `scripts/cut-release.sh`:

- The two DMGs and the apps inside carry an ad hoc signature only, and the draft has no update signature (`.sig`) or update list (`latest.json`). The script replaces the arm64 DMG and adds both. The Intel DMG stays the CI build.
- The `connectd` in each macOS headless tarball carries an ad hoc signature only.
- The npm tarballs are packed, not published, and carry no registry provenance. The CLI tarball's `connectd` carries an ad hoc signature only. The script replaces the CLI and SDK tarballs with the C5 build.
- The Homebrew cask and formula point at the draft's download address and are in no tap.
- `SHA256SUMS` has no release signature (`SHA256SUMS.sig`), so `scripts/install.sh` refuses the draft until the script signs it.

## What stays with the owner

The owner cuts the release on a Mac with Apple silicon. The keys never reach GitHub. In a clean enclavis-connect folder, at the draft's commit:

```sh
ENCLAVIS_UPDATER_MANIFEST_URL=https://<update host>/<folder>/latest.json scripts/cut-release.sh --dry-run
ENCLAVIS_UPDATER_MANIFEST_URL=https://<update host>/<folder>/latest.json scripts/cut-release.sh
```

`--dry-run` does every step except the upload. The script takes the newest draft, or the draft tag you name. It asks for no password when `ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` are set. `ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD` is the password of the signing keychain, empty for a keychain with none: the owner's own publish wrapper reads it from the login Keychain, and the build hands it only to the keychain unlock, never to another program and never to the screen or a log. `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` is the update key password, empty for a key with none. Without them, security asks for the signing keychain password and tauri for the update key password, each in its own prompt. The release key has no passphrase, so ssh-keygen asks nothing.

The script:

1. Checks that the folder is clean and at the draft's commit on `main`, that gh is signed in, that the key files exist, that the release key is `RELEASE_KEY` in `scripts/install.sh`, and that `ci.yml`, `linux.yml` and `windows.yml` passed for that commit.
2. Downloads the draft into `~/.cache/enclavis-work/release/` and checks it against its `SHA256SUMS`.
3. Builds the Mac app with `pnpm run release:c5`, which signs the app with the stable identity and signs the update file, then runs `pnpm run validate:c5`.
4. Replaces the arm64 DMG, adds a copy named `Enclavis-Connect-macos-arm64.dmg` so https://github.com/JulianMason/enclavis-connect/releases/latest/download/Enclavis-Connect-macos-arm64.dmg always gets the newest, adds its `.sig` and `latest.json`, replaces the CLI and SDK tarballs with the ones `pnpm run validate:c5` checked, so the CLI carries the release-signed `connectd`, puts the new DMG hash in the Homebrew cask, and checks the update signature with Connect's own check.
5. Writes `SHA256SUMS` again over the final files, stops unless the DMG, its `.sig`, `latest.json` and both tarballs are the C5 bytes, signs it, and checks the signature with the key in `scripts/install.sh`.
6. Serves the final files on 127.0.0.1 and runs `scripts/install.sh` against them with a scratch home and app folder. It stops when the installer refuses, or when the installed app lacks the release signature.
7. Uploads the changed files, renames the draft, and reads the uploads back. It never publishes.

At the end it prints the files, the one command that publishes the draft, and what is left: put `latest.json` and the arm64 DMG at the update address, publish the npm packages, and copy the cask and formula into the Homebrew tap.

The keys live in `~/Library/Application Support/Enclavis Release`: `release-signing.keychain-db`, `updater.key` with `updater.key.pub`, and `install-signing.key` with `install-signing.key.pub`. The top of `scripts/cut-release.sh` names the variable that moves each one. The release key is an Ed25519 SSH key, made once with `ssh-keygen -t ed25519 -C enclavis-connect-release -N '' -f install-signing.key`, with no passphrase, so signing asks for nothing. Its public half is `RELEASE_KEY` in `scripts/install.sh`. Use the same key for every release.

### The update address

Connect never follows a redirect, and it downloads an update only from the host that served `latest.json`. A GitHub release download answers with a redirect, so it cannot be the update address. `ENCLAVIS_UPDATER_MANIFEST_URL` must be an https address on a server that answers `latest.json` and the DMG directly. The DMG address defaults to the same folder, and `ENCLAVIS_UPDATER_ENDPOINT` changes it. The build puts the address of `latest.json` into the app, so every app built with it looks there for good.

### Intel Macs

An Intel Mac asks the update list for `darwin-x86_64`, and the list has only `darwin-aarch64`. The Intel DMG is the CI build: ad hoc signed, with no update address or update key inside. It installs the same way, but it cannot update itself. To close that, the Intel build must carry the update address and key, and the owner must sign it.

## Intel builds Connect fetches

Connect fetches some programs when it runs. Each one has a pinned Intel build, fetched and hashed from the vendor's own release:

- OpenCode Browse 0.1.1: `opencode-browse-darwin-x64-0.1.1.tgz` from anoma.ly, the same bytes as the npm package `@opencode/browse-darwin-x64`.
- Herdr: Connect takes the `macos-x86_64` file and SHA-256 from Herdr's own `latest.json`.
- Codex CLI 0.177.3: the npm package `@openai/codex@0.177.3-darwin-x64`, checked against its registry integrity.
- Kimi Code 0.43.1: `kimi-code-darwin-x64.zip` from the MoonshotAI/kimi-code release.
- Pi, Hermes, Claude Code, OpenCode, Grok Build, Kilo Code, Cursor CLI and Droid: Connect opens each vendor's own install journey, and each vendor ships an Intel Mac build.

No vendor that Connect uses lacks an Intel build today. An agent with no pinned record for this Mac's chip is refused with a plain reason, and nothing is installed.
