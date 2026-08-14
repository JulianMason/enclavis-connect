# ADR 0001: signed Node SEA daemon sidecar

Status: accepted for C0 spike; production signing and notarization remain externally provisioned.

## Context

C0 needs one per-user `connectd` with no separately installed Node.js runtime. The candidate must self-contain its SQLite and credential adapter path, start under two seconds on the oldest supported Mac, and survive the normal macOS codesign/notarization path. Desktop must not retain a second daemon implementation.

## Decision

Select Node Single Executable Applications (SEA) on Node 26.1.0 or newer in the Node 26 line. The daemon is bundled to one JavaScript entrypoint, embedded in the Node SEA executable, and treated as one artifact for hashing, codesigning, notarization and release evidence. The runtime's built-in `node:sqlite` is the C0 database implementation; the credential adapter is an internal OS-credential-store seam and reads no secret material in C0.

Supported C0 macOS target: macOS 14 Sonoma or newer, Apple Silicon `arm64`. Intel `x86_64`, Windows and Linux are not supported targets. The selection is intentionally narrow so the first production artifact has one tested CPU/signing path.

## Comparison against C0 criteria

| Candidate | No system runtime | SQLite/credential ownership | One signing target | Complexity | Result |
|---|---:|---|---:|---|---|
| Node SEA | yes | built-in SQLite + internal adapter | yes | lowest | selected |
| Tauri + Node sidecar | yes | sidecar-owned | no, two coordinated artifacts | higher | rejected |
| Deno compile | yes | additional runtime/adapter decisions | yes | higher | rejected |

The spike records the same comparison in `artifacts/packaging-spike.json`. Only the selected `scripts/package-daemon.mjs` implementation exists; rejected implementations are not retained as alternate paths.

## Consequences

SEA injection is a packaging operation, not a signing claim. A locally produced unsigned executable is a release-candidate artifact for merge-safety only. C0-LIVE cannot pass until a valid Apple signing identity, notarization path and clean disposable macOS environment produce artifact-bound evidence.
