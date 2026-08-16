# C0 live proof

`C0-LIVE` is one integrated real-Mac journey over the exact npm tarball and Tauri DMG from one release inventory. It runs the installed `enclavis-connect` command, opens the real browser UI, mounts/installs the DMG, launches the real Tauri app, proves one daemon/database owner, checks browser capability negatives, kills/recoveries the daemon, verifies reload/state preservation, and exercises explicit cleanup.

The C0 release status is honestly `Developer Preview — not notarized` with an ad-hoc signature. This proof cannot satisfy C5's later Developer ID/notarized release gate.

The shared UI performs one immediate status refresh, pauses completely while hidden, refreshes on foreground/focus, and uses only a visible 15-second cadence with bounded backoff. C0-LIVE records exact `.app`, `.dmg`, Tauri executable, daemon and five-file UI sizes, then measures a five-second quiescent window across the Tauri parent, WebKit children and `connectd`. Process count, RSS, CPU, network and file activity are compared with `resource-profile-v1.json`; available violations fail the verdict. Privileged wakeup sampling is recorded as unavailable when the unprivileged journey cannot obtain it.

Run:

```sh
pnpm run release:preview
pnpm run live:c0
```

To independently validate the explicitly selected bundle against the exact artifact root:

```sh
pnpm run validate:live-proof -- docs/live-proof --require-pass C0-LIVE --artifact-set <artifact_set_sha256> --artifact-root <repository-root>
```

The validator rejects ZIP inventories, two-machine claims, stale or manually edited evidence, fixture/source-tree substitutions, missing security negatives, duplicate UI/idle regressions, artifact size/resource mismatches and any C0 manifest that claims C5 release eligibility. An unselected directory is retained as historical data. It is not acceptance validated.

Expected layout:

```text
docs/live-proof/C0/<artifact_set_sha256>/manifest.json
docs/live-proof/C0/<artifact_set_sha256>/artifact_inventory.json
docs/live-proof/C0/<artifact_set_sha256>/evidence/*.json
```
