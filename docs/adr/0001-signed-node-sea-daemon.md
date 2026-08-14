# ADR 0001: signed Node SEA daemon sidecar

Status: accepted for C0 spike; production signing and notarization remain externally provisioned.

## Context

C0 needs one per-user `connectd` with no separately installed Node.js runtime. The candidate must self-contain its SQLite and credential adapter path, start under two seconds on the oldest supported Mac, and survive the normal macOS codesign/notarization path. Desktop must not retain a second daemon implementation.

## Decision

Select the pinned official Node `v24.15.0` LTS Single Executable Applications (SEA) plus `postject@1.0.0-alpha.6` path. The daemon is bundled to one JavaScript entrypoint, embedded in the Node SEA executable, and treated as one artifact for hashing, codesigning, notarization and release evidence. The runtime's built-in `node:sqlite` is the C0 database implementation; the credential adapter is an internal OS-credential-store seam and reads no secret material in C0.

Supported C0 macOS target: macOS 14 Sonoma or newer, Apple Silicon `arm64`. Intel `x86_64`, Windows and Linux are not supported targets. The selection is intentionally narrow so the first production artifact has one tested CPU/signing path.

## Comparison against C0 criteria

| Candidate | No system runtime | SQLite/credential ownership | One signing target | Complexity | Result |
|---|---:|---|---:|---|---|
| Node 24 SEA + postject | yes | built-in SQLite + internal adapter | yes | lowest | selected |
| Tauri native shell + bundled sidecar | yes | sidecar-owned | Desktop host plus one daemon resource | higher | rejected as daemon packager |
| Deno compile | yes | additional runtime/adapter decisions | yes | higher | rejected |

The spike records actual startup, SQLite/control, credential-seam, fixture-byte, artifact-size and codesign measurements in `artifacts/packaging-spike.json`. The Tauri candidate is probed through `cargo metadata`; a missing toolchain is recorded as a concrete failure, never treated as a signability pass. Only the selected `scripts/package-daemon.mjs` daemon packager exists; Tauri consumes its exact bytes as a Desktop resource.

## Consequences

SEA injection is a packaging operation, not a signing claim. A locally produced unsigned executable is a release-candidate artifact for merge-safety only. C0-LIVE cannot pass until a valid Apple signing identity, notarization path and clean disposable macOS environment produce artifact-bound evidence.
