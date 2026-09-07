# Source provenance inputs

These pins are verified public-source inputs. Run `pnpm run sources:fetch` to clone the exact commits into the gitignored `.cache/public-sources/` directory and verify each commit and actual licence-file digest. `EXECUTOR_SOURCE_DIR` may point at a separately inspected pinned Executor checkout; clean CI uses a public clone by default.

The verified checkouts are admitted by `scripts/generate-source-admission-artifacts.mjs`. It emits the source-pinned `ParityOutcomeLedgerV1` and the separate `PackageSourceCandidateManifestV1`; neither is a runtime authority. The ledger preserves every admitted source locator and digest while keeping all parity claims unproven until the applicable exact-artifact live bundle passes. No upstream runtime, private registry, credential system, policy, catalogue or task/trace evidence is copied into this repository.
