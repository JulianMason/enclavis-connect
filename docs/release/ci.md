# CI and releases

Four GitHub workflows build Connect. `ci.yml` checks Connect on both Mac chips. `linux.yml` checks every push on Linux, as `docs/platforms/linux.md` describes. `windows.yml` checks every push on Windows, as `docs/platforms/windows.md` describes. `release.yml` builds the release files and attaches them to a draft release. Neither one signs, notarizes or publishes anything, and neither holds a key or a secret.

## When the jobs run

Mac minutes cost GitHub the most, so the Mac jobs in `ci.yml` run only for a push to `main`, a pull request, or a run by hand (Actions, then CI, then Run workflow, or `gh workflow run ci.yml --ref <branch>`). A push to any other branch runs Linux and Windows only. The release builds on both Macs in its own jobs.

`ci.yml`, `linux.yml` and `windows.yml` each set `concurrency` with `cancel-in-progress`. A newer run on the same branch cancels the older one. For `ci.yml` the event is part of the group, so a push never cancels a run by hand. A called workflow sees its caller's name, so the Linux and Windows runs that a release calls have groups of their own, and no push can cancel them. The release itself never cancels a run in progress.

## Runners

The jobs use the GitHub hosted runner labels from the GitHub runner reference at https://docs.github.com/en/actions/reference/runners/github-hosted-runners and the list at https://github.com/actions/runner-images.

- `macos-15` is a Mac with Apple silicon (arm64).
- `macos-15-intel` is a Mac with an Intel chip (x64).
- `ubuntu-24.04` is Linux on x64, and `ubuntu-24.04-arm` is Linux on arm64.
- `windows-2025` is Windows Server 2025 on x64.

GitHub no longer offers `macos-14`. Every action is pinned by its full commit SHA, with the version in a comment above it. The shared setup is in `.github/actions/macos-setup`: Node 24.19.0, Bun 1.4.5, the same as Linux (OpenCode loads Connect's plugin under Bun, and the suite proves it), pnpm 10.33.0, Rust 1.97.1 for the runner's own chip, the cargo graph and `pnpm install --frozen-lockfile`.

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
- `assemble` on Ubuntu: it checks each Linux tarball, each Linux deb and AppImage and the Windows zip against their own `SHA256SUMS`, lays out and runs `npm pack` on the headless npm packages, fills the Homebrew cask and formula, writes one `SHA256SUMS` for every file, checks it, uploads all of it as the `connect-release` workflow artifact, and attaches it to the draft.

`package:headless` downloads the official Node archive for each target and `SHASUMS256.txt` from nodejs.org. It refuses the archive unless its SHA-256 matches both that file and the pin in `sources/runtime-pins.json`.

To check a run's files, download the `connect-release` artifact, or the draft's files, into one folder and run `shasum -a 256 -c SHA256SUMS`.

The Homebrew cask and formula are filled with both DMGs and all four headless tarballs. If one is missing, the assemble job fails.

### Windows

The win32-x64 zip joins the release beside the tarballs and is listed in `SHA256SUMS`. The headless npm packages include `enclavis-connect-headless-win32-x64`, with `connectd.exe` taken from the zip, so `npm install -g enclavis-connect-headless` works on Windows too. Homebrew has no Windows line.

## What is not signed

Every file the workflow makes is unsigned for distribution:

- The two DMGs and the apps inside carry an ad-hoc signature only. They are not signed with the owner's certificate, and there is no update signature (`.sig`) or update list (`latest.json`).
- The `connectd` in each macOS headless tarball carries an ad-hoc signature only.
- The npm tarballs are packed, not published, and carry no registry provenance.
- The Homebrew cask and formula point at the draft's download address and are in no tap.
- `SHA256SUMS` has no release signature (`SHA256SUMS.sig`), so `scripts/install.sh` refuses the draft.

## What stays with the owner

These steps run on the owner's Mac, with keys that never reach GitHub:

1. Sign the Mac app with the owner's stable certificate and sign the update file, with `cut-release.sh`. In this repo that signing path is `ENCLAVIS_RELEASE_MODE=production pnpm run release:preview`. It refuses to start without the signing identity, the keychain and the update key.
2. Add the Intel app to the update list. An Intel Mac asks the list for `darwin-x86_64`, and today the production build writes only `darwin-aarch64`. Until the list has an Intel entry, Check for updates on an Intel Mac says the list is not one Connect can read, and changes nothing.
3. Sign `SHA256SUMS` with the release key, after every file in the release and `SHA256SUMS` itself are final. `scripts/install.sh` refuses a release with no `SHA256SUMS.sig`, or with one that the key in the script does not verify. In the folder that holds the final `SHA256SUMS`:

   ```sh
   ssh-keygen -Y sign -f <release key file> -n connect-release@enclavis.io SHA256SUMS
   printf 'enclavis-connect namespaces="connect-release@enclavis.io" %s\n' "$(cut -d ' ' -f 1,2 <release key file>.pub)" > allowed_signers
   ssh-keygen -Y verify -f allowed_signers -I enclavis-connect -n connect-release@enclavis.io -s SHA256SUMS.sig < SHA256SUMS
   gh release upload <tag> SHA256SUMS.sig --repo JulianMason/enclavis-connect
   ```

   The release key is an Ed25519 SSH key that stays with the owner, made once with `ssh-keygen -t ed25519 -C enclavis-connect-release -f <release key file>` and a passphrase. Its public half is `RELEASE_KEY` in `scripts/install.sh`. Use the same key for every release.
4. Publish the release, the npm packages and the Homebrew tap.

## Intel builds Connect fetches

Connect fetches some programs when it runs. Each one has a pinned Intel build, fetched and hashed from the vendor's own release:

- OpenCode Browse 0.1.1: `opencode-browse-darwin-x64-0.1.1.tgz` from anoma.ly, the same bytes as the npm package `@opencode/browse-darwin-x64`.
- Herdr: Connect takes the `macos-x86_64` file and SHA-256 from Herdr's own `latest.json`.
- Codex CLI 0.152.1: the npm package `@openai/codex@0.152.1-darwin-x64`, checked against its registry integrity.
- Kimi Code 0.43.0: `kimi-code-darwin-x64.zip` from the MoonshotAI/kimi-code release.
- Pi, Hermes, Claude Code, OpenCode, Grok Build, Kilo Code, Cursor CLI and Droid: Connect opens each vendor's own install journey, and each vendor ships an Intel Mac build.

No vendor that Connect uses lacks an Intel build today. An agent with no pinned record for this Mac's chip is refused with a plain reason, and nothing is installed.
