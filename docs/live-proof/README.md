# Live proof evidence

`LiveProofV1` is the only C0 acceptance format. A bundle is valid only when its manifest is schema-valid, artifact hashes match files in the same artifact directory, the commit matches the current repository, evidence is redacted, and the verdict is supported by a real production-like run.

The repository currently contains the schema and validator contract but no accepted C0 bundle. The live journey is blocked by the missing Apple signing identity and fresh disposable macOS environment recorded in the preflight.

Expected layout:

```text
docs/live-proof/C0/<artifact-sha256>/manifest.json
docs/live-proof/C0/<artifact-sha256>/evidence/<redacted-files>
```
