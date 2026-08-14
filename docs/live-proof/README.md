# C0 live proof

`C0-LIVE` is one integrated real-Mac journey over the exact npm tarball and Tauri DMG from one release inventory. It runs the installed `enclavis-connect` command, opens the real browser UI, mounts/installs the DMG, launches the real Tauri app, proves one daemon/database owner, checks browser capability negatives, kills/recoveries the daemon, verifies reload/state preservation, and exercises explicit cleanup.

The C0 release status is honestly `Developer Preview — not notarized` with an ad-hoc signature. This proof cannot satisfy C5's later Developer ID/notarized release gate.

Run:

```sh
pnpm run release:preview
pnpm run live:c0
```

To independently validate the retained bundle against the exact artifact root:

```sh
pnpm run validate:live-proof -- docs/live-proof --require-pass C0-LIVE --artifact-set <artifact_set_sha256> --artifact-root <repository-root>
```

The validator rejects ZIP inventories, two-machine claims, stale or manually edited evidence, fixture/source-tree substitutions, missing security negatives, artifact mismatches and any C0 manifest that claims C5 release eligibility.

Expected layout:

```text
docs/live-proof/C0/<artifact_set_sha256>/manifest.json
docs/live-proof/C0/<artifact_set_sha256>/artifact_inventory.json
docs/live-proof/C0/<artifact_set_sha256>/evidence/*.json
```
