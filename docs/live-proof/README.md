# Live proof evidence

`LiveProofV1` is the generic C0-LIVE through C5-LIVE proof format. A milestone profile supplies its semantic requirements; it does not create another schema or manifest. The validator uses Draft 2020-12 schema validation plus semantic checks. `commit_sha` names the exact release/source commit and may be an ancestor of the later evidence commit. An observed `pass`/`fail` bundle requires an explicit artifact root and rehashes every immutable release file from its canonical inventory; a `blocked` bundle contains only observed blockers, executed attempts and unexecuted requirements and is never accepted as a milestone. `artifact_set_sha256` is the digest of the canonical inventory and is the evidence directory name; it never identifies an evidence note or blocker record.

The C0 profile uses one collector-record contract with two thin environment adapters: the exported `live-proof-c0-desktop.zsh` uses only native macOS tools for the Node-free `/Applications`/LaunchServices Desktop-only leg, while the bundled `live-proof-c0.bundle.mjs` performs the separate clean installed-Node CLI leg, installs both exact artifacts and proves Desktop+CLI concurrency against one daemon. Both adapters are transferred in the immutable `collector-kit.tar.gz`; its manifest and `verify-kit` operation cover every byte and dependency before collection. Inventory and phase digests use one byte-level macOS `plutil` representation. Aggregation derives the final manifest from independently schema-validated role records; it accepts an operator identity and real media paths only, never typed outcomes or a manually authored manifest. Proofs expire after 30 days. C0 pass validation requires exactly one distinct desktop and CLI machine, role-specific clean preflight, signed sidecar byte identity from ZIP/npm/installed process, structured recovery/cleanup/snapshot records, release command output hashes, and phase/evidence references. Blocked bundles remain structurally inspectable but never count as acceptance.

The repository contains an honest blocked C0 bundle after the correction pass. C0-LIVE remains blocked by the missing production Apple signing identity and fresh disposable macOS environment.

Expected layout:

```text
docs/live-proof/C0/<artifact_set_sha256>/manifest.json
docs/live-proof/C0/<artifact_set_sha256>/artifact_inventory.json
docs/live-proof/C0/<artifact_set_sha256>/<redacted-evidence>
```
