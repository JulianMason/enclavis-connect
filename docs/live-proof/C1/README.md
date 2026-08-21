# C1 live proof

A C1-LIVE bundle lives at `docs/live-proof/C1/<artifact_set_sha256>/`. Its
`manifest.json` uses `LiveProofC1V1` and names every C1 journey leg. A leg may
say `passed` only when its sealed evidence file proves every fact for that leg.
The manifest binds the exact C1 artifact inventory, source commit, current plan,
agent executable hashes, upstream identities, and redacted evidence files.

After a durable `scripts/c1-live.mjs` run reaches `detach`, publish its immutable
bundle with:

```sh
C1_LIVE_STATE_ROOT=<state-root> node scripts/c1-live-publish.mjs --run-id <run-id>
```

The publisher refuses incomplete runs, changed evidence, a different source or
artifact set, an existing final bundle, and a staging collision. It validates
the staged bundle against the exact local release artifacts before the atomic
publish.

Validate one C1 release candidate with:

```sh
/Users/owner/Developer/enclavis-connect/.cache/public-sources/node-v24.19.0-darwin-arm64/bin/node scripts/validate-live-proof.mjs docs/live-proof --milestone C1-LIVE --require-pass --bundle-root docs/live-proof/C1/<artifact_set_sha256> --artifact-root <artifact-root>
```

`--milestone` selects the acceptance claim. A C0 pass cannot satisfy C1-LIVE,
and a C1 pass cannot satisfy C0-LIVE. The evidence directory is append-only:
every file other than the manifest and artifact inventory must appear once in
`evidence_files` with its SHA-256 digest.
