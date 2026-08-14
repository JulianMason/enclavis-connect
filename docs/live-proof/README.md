# Live proof evidence

`LiveProofV1` is the only C0 acceptance format. The validator uses Draft 2020-12 schema validation plus semantic checks. `commit_sha` names the exact release/source commit and may be an ancestor of the later evidence commit. A `pass` bundle requires an explicit artifact root and rehashes every immutable release file from its canonical inventory; a `blocked` bundle may carry that inventory without binaries, but it is never accepted as a milestone. `artifact_set_sha256` is the digest of the canonical inventory and is the evidence directory name; it never identifies an evidence note or blocker record.

The repository contains an honest blocked C0 bundle after the correction pass. C0-LIVE remains blocked by the missing production Apple signing identity and fresh disposable macOS environment.

Expected layout:

```text
docs/live-proof/C0/<artifact_set_sha256>/manifest.json
docs/live-proof/C0/<artifact_set_sha256>/artifact_inventory.json
docs/live-proof/C0/<artifact_set_sha256>/<redacted-evidence>
```
