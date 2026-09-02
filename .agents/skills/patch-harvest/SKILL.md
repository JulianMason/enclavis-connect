---
name: patch-harvest
description: Compile exact Enclavis package and integration-candidate identity. Use after an accepted OwnerPatch and Worktree checkpoint, or after Worktree assembles an integration commit; content-compare reviewed bytes, emit PackageCandidate, CandidateManifest, and IntegrationBundle, and never own Git policy, unowned fixes, or product acceptance.
---

# Patch Harvest

Own deterministic candidate identity under `$autonomous-loop`. Worktree performs Git mechanics;
Acceptance Review adjudicates; this skill content-compares and composes the immutable artifacts in
`../autonomous-loop/references/delivery-contracts.md`.

## Package Identity

Consume the resolved WriterPacket, OwnerPatch, accepted PackageVerdict and Worktree checkpoint
facts.

1. Verify checkpoint parent/base and authority.
2. Recompute `git diff --binary --full-index <base> <checkpoint>` SHA-256.
3. Require exact equality with the reviewed OwnerPatch digest and changed/deleted path sets.
4. Require a clean lane; reject untracked runtime dependencies, generated churn and forbidden
   paths.
5. Emit one `package_candidate` with base, checkpoint commit, tree id and patch digest.

The implementer never checkpoints itself. Worktree creates the owner-local commit only after an
accepted PackageVerdict. Deletion-only packages are valid.

## Integration Identity

After Worktree applies exactly the required PackageCandidates in dependency order and returns a
clean integration commit:

1. Resolve the exact accepted package set and compare every applied patch/tree fact.
   Record one ordered application step per package: parent commit, result commit and result tree.
   The chain must start at the target base and end at the integration commit; a package merely
   listed but absent from that chain fails.
2. Run or resolve the already-recorded preflight facts; fix nothing here.
3. Compile sorted executable and acceptance-spec file lists from the frozen content-addressed
   inventory. Classify every changed path exactly once; do not silently omit scripts or deletion.
4. Read their bytes from the exact integration commit, never the dirty filesystem, and hash every
   file.
5. Collect role-typed content-addressed inventory/runtime specs, diagnostics, QA, Audit,
   implemented Decision Notes, reconstruction and preflight evidence. Require the exact union;
   the same bytes cannot be relabelled for several roles.
6. Compute the three aggregate digests using the canonical JSON algorithm implemented by the
   delivery validator.
7. Emit `candidate_manifest`, then `integration_bundle` referencing it and the structured expected
   runtime identity (repository, commit, launch digest and public-entrypoint digest).
8. Validate the complete graph with `--repo-root` before launch.

This is the sole candidate-digest compiler. It does not decide which files should be executable or
acceptance evidence; those sets come from frozen owner contracts/inventories. It owns canonical
encoding, byte resolution and digest composition.

## Return Instead Of Patching

Return to the authoritative lane when:

- checkpoint bytes differ from the reviewed patch
- ownership or dependency order is wrong
- application conflicts or needs a code change
- a declared manifest file is absent from the integration commit
- a digest/evidence locator cannot be resolved
- preflight or source-derived catalogue validation fails

Never resolve an integration defect with an unowned edit.

## Output

```text
Harvest result: package_candidate|integration_bundle|revise|block
Resolved input artifact refs:
Base/checkpoint/integration commit and tree:
Patch/file/evidence digests:
Changed/deleted paths:
Public entrypoints:
Validation command/result:
Required owner action:
Trace event:
```

Append identity facts to the trace. Do not advance state, merge, accept product behaviour, or close
the trace.
