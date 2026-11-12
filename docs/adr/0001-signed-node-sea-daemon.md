# ADR 0001: Node SEA daemon sidecar

Status: accepted for C0; Developer ID signing and notarization remain a later C5 release upgrade.

Status note, 2026-11-12: the owner chose not to use an Apple Developer ID or notarization. Connect ships as a website download. The public release is signed with one stable self signed identity that the owner keeps outside the repo (`scripts/release-preview-macos.mjs`, production mode). The in app updater requires each update to satisfy the installed app's designated requirement, so only that identity can update an installed Connect. Gatekeeper still blocks the first open, and the person allows it once in System Settings (`docs/release/install.md`). The references below to Developer ID and notarization as C5 work are superseded by this note.

## Context

C0 needs one per-user `connectd` with no separately installed Node.js runtime. The candidate must self-contain its SQLite and credential adapter path, start under two seconds on the oldest supported Mac, and be usable as a locally installed ad-hoc preview. Desktop must not retain a second daemon implementation.

## Decision

Select the pinned official Node `v24.19.0` LTS Single Executable Applications (SEA) plus `postject@1.0.0-alpha.6` path. The daemon is bundled to one JavaScript entrypoint, embedded in the Node SEA executable, and treated as one artifact for hashing, ad-hoc signing and release evidence. The runtime's built-in `node:sqlite` is the C0 database implementation; the credential adapter is an internal OS-credential-store seam and reads no secret material in C0.

Supported C0 macOS target: macOS 14 Sonoma or newer, Apple Silicon `arm64`. Intel `x86_64`, Windows and Linux are not supported targets. The selection is intentionally narrow so the first production artifact has one tested CPU/signing path.

## Comparison against C0 criteria

| Candidate | No system runtime | SQLite/credential ownership | One signing target | Complexity | Result |
|---|---:|---|---:|---|---|
| Node 24 SEA + postject | yes | built-in SQLite + internal adapter | yes | lowest | selected |
| Tauri native shell + bundled sidecar | yes | sidecar-owned | Desktop host plus one daemon resource | higher | rejected as daemon packager |
| Deno compile | yes | additional runtime/adapter decisions | yes | higher | rejected |

The release records actual startup, SQLite/control, shared-UI, artifact-size and ad-hoc codesign measurements in the artifact-bound C0 inventory. Only the selected `scripts/package-daemon.mjs` daemon packager exists; Tauri consumes its exact bytes as a Desktop resource.

## Consequences

SEA injection is a packaging operation, not a public signing claim. C0-LIVE uses the locally produced ad-hoc DMG and exact npm tarball on one clean disposable real Mac state. Developer ID signing, notarization and warning-free Gatekeeper distribution are explicitly C5 work.
