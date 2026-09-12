# C0 live proof

`C0-LIVE` is one integrated real-Mac journey over the exact npm tarball and Tauri DMG from one release inventory. It runs the installed `enclavis-connect` command, invokes the real macOS `/usr/bin/open`, and accepts that public handoff only after the shipped page redeems its one-use capability and `connectd` records the receipt. It separately renders the UI in a gate-owned isolated browser with a different capability, mounts/installs the DMG, launches the real Tauri app, proves one daemon/database owner, checks browser capability negatives, kills/recoveries the daemon, verifies reload/state preservation, and exercises explicit cleanup.

The current acceptance contract is `LiveProofV10`. The public handoff receipt proves that the default handler delivered the exact capability far enough for the shipped page to obtain its authenticated browser session. The independently owned render proves pixels and DOM in the isolated observer; it never substitutes for the public handoff. This permission-free proof does not claim the operator browser's handler PID, tab/window identity, pixels, or user visibility. A hostile same-user process could scrape and replay a capability, which is outside C0's declared threat model.

The C0 release status is honestly `Developer Preview — not notarized` with an ad-hoc signature. This proof cannot satisfy C5's later Developer ID/notarized release gate.

## What this proof shows—and does not show

The proof is produced on one Mac by whoever runs the gate. It shows that the bundle has not been altered since it was written: every evidence file is sealed with a digest, and the directory tree is append only.

It does not show that the person who ran the gate was honest. Someone who runs the gate can rewrite both the recorded observation and the conclusion drawn from it, and hide a process from the resource numbers. This gap is real and demonstrated.

Closing this gap needs a signature from a machine the project does not control. That is deliberately out of scope for C0 and is planned for a later milestone.

The shared UI performs one immediate status refresh, pauses completely while hidden, refreshes on foreground/focus, and uses only a visible 15-second cadence with bounded backoff. C0-LIVE records exact `.app`, `.dmg`, Tauri executable, daemon and five-file UI sizes, then measures a five-second quiescent window across the Tauri parent, WebKit children and `connectd`. Process count, RSS, CPU, network and file activity are compared with the immutable profile named by the inventory digest; available violations fail the verdict. Privileged wakeup sampling is recorded as unavailable when the unprivileged journey cannot obtain it.

Run:

```sh
pnpm run release:preview
pnpm run live:c0
```

To independently validate the explicitly selected bundle against the exact artifact root:

```sh
pnpm run validate:live-proof -- docs/live-proof --require-pass C0-LIVE --artifact-set <artifact_set_sha256> --artifact-root <repository-root>
```

The validator rejects ZIP inventories, two-machine claims, stale or manually edited evidence, fixture/source-tree substitutions, missing security negatives, duplicate UI/idle regressions, artifact size/resource mismatches and any C0 manifest that claims C5 release eligibility. Pre-V10 bundles remain structurally readable as historical evidence but prove only the substituted CDP journey and are ineligible for current artifact-root acceptance. An unselected directory is retained as historical data. It is not acceptance validated.

Expected layout:

```text
docs/live-proof/C0/<artifact_set_sha256>/manifest.json
docs/live-proof/C0/<artifact_set_sha256>/artifact_inventory.json
docs/live-proof/C0/<artifact_set_sha256>/evidence/*.json
```
