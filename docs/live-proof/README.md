# Live proof evidence

`LiveProofV1` is the only C0 acceptance format. The validator uses Draft 2020-12 schema validation plus semantic checks. A `pass` bundle must match the current commit and rehash every release artifact in its directory; a `blocked` bundle may carry an artifact inventory without binaries, but it is never accepted as a milestone. `artifact_sha256` always identifies actual Desktop, daemon, or npm release artifacts; it never identifies this evidence note.

The repository contains an honest blocked C0 bundle after the correction pass. C0-LIVE remains blocked by the missing production Apple signing identity and fresh disposable macOS environment.

Expected layout:

```text
docs/live-proof/C0/<artifact-sha256>/manifest.json
docs/live-proof/C0/<artifact-sha256>/artifact_inventory.json
docs/live-proof/C0/<artifact-sha256>/<redacted-evidence>
```
