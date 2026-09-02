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
- `scripts/arch-lint.py` passed in the lane.
- `scripts/phase-gate.sh` passed in the lane for the target phase.
- Generated docs and inventories are stable.

## Root Guard

- Target `main` has no overlapping tracked dirt.
- Any unrelated untracked files are named and left untouched.
- Conflict magnets are reviewed deliberately.

## Main Proof

After merge:

- rerun targeted tests on `main`
- rerun `scripts/arch-lint.py`
- rerun `scripts/phase-gate.sh`
- verify worktree list for stale sibling lanes
- remove only clean, merged worktrees
