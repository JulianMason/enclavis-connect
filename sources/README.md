# Source provenance inputs

These pins are verified public-source inputs. Run `pnpm run sources:fetch` to clone the exact commits into the gitignored `.cache/public-sources/` directory and verify each commit and actual licence-file digest. `EXECUTOR_SOURCE_DIR` may point at a separately inspected pinned Executor checkout; clean CI uses a public clone by default.

The Executor capability manifest is parsed from the verified checkout by `scripts/generate-executor-manifest.mjs`. It records stable source record identities, line locators, public commit-addressed evidence and every required behavior category. No upstream source code, private registry, Clavis checkout or task/trace evidence is copied into this repository.
