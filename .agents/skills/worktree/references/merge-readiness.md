# Merge Readiness

## Description

Reference for `$worktree` before merging or cleaning a lane. Load this to verify branch cleanliness, root worktree safety, post-merge validation, and stale sibling worktrees.

Use this before merging any worktree.

## Lane Proof

- Branch is clean after validation.
- Branch is rebased onto the merge target or explicitly reconciled.
- Merge target freshness is recorded: fetched SHA, or offline reason plus local base SHA.
- Targeted tests passed in the lane.
- `$qa` passed in the lane.
- `$audit` implementation mode passed in the lane.
- the canonical aggregate `pnpm run guard` ran with its exact package-script expansion, tracked
  repository scope, exit status and output preserved. Because the tracked `&&` expansion
  short-circuits, run each configured constituent skipped by the aggregate separately as diagnostic
  evidence so all findings remain visible; constituent success is never aggregate success. The
  aggregate itself must exit zero for merge readiness.
- Generated docs and inventories are stable.

## Root Guard

- Target `main` has no overlapping tracked dirt.
- Any unrelated untracked files are named and left untouched.
- Conflict magnets are reviewed deliberately.

## Main Proof

After merge:

- rerun targeted tests on `main`
- rerun the canonical aggregate `pnpm run guard`, preserve its exact exit/output, and require exit
  status zero; run any constituents skipped by short-circuit separately only as diagnostic evidence
- verify worktree list for stale sibling lanes
- remove only clean, merged worktrees
