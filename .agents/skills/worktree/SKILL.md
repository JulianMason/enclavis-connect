---
name: worktree
description: Perform Enclavis Git/worktree mechanics for isolated owner lanes, reviewed checkpoints, integration application, accepted merge, rebase, and safe cleanup. Use under autonomous-loop; return exact Git facts and never decide eligibility, candidate identity, phase, acceptance, or trace closeout.
---

# Worktree

Provide the local-substitutable Git adapter for `$autonomous-loop`. One authoritative writer gets
one lane; one live slice gets one fresh integration worktree. Policy and identity stay with the
supervisor, Acceptance Review and Patch Harvest.

## Create And Triage

1. Create owner lanes under `../clavis-prod-worktrees/<owner>-<phase>` and integration lanes under
   `../clavis-prod-worktrees/integration-<slice>` from the supervisor-supplied base.
2. Record path, branch, base/target SHA, owner, exclusions and dirty state.
3. Fetch/prune when permitted; otherwise record the offline base limitation.
4. Return stale, mixed-scope, overlapping or dirty-dependent lanes without writing.

Use `.agents/skills/worktree/scripts/triage_worktrees.sh` for inventory. Prefer a clean rebase,
then an explicit salvage/recreate; never hide conflicts or user dirt.

## Owner Checkpoint

Only after Acceptance Review accepts the exact OwnerPatch:

1. content-compare current `git diff --binary --full-index <base>` with its patch digest
2. verify changed/deleted paths and clean untracked dependency state
3. create one owner-local checkpoint commit when commits are authorized
4. return base, checkpoint commit, tree id and diff facts to Patch Harvest

The checkpoint is not integration eligibility, product acceptance or a merge. The implementer does
not create it.

## Integration Mechanics

1. Create a fresh integration worktree from the accepted target.
2. Apply supervisor-selected PackageCandidates in dependency order by clean cherry-pick/merge or
   exact patch application as instructed.
3. Return every conflict or required code change to the owning lane.
4. Return the target base and an ordered `(package ref, parent commit, result commit, result tree)`
   chain to Patch Harvest. Each adjacent diff must equal that package's reviewed patch digest.
5. Run commands only when the supervisor delegates mechanical execution; interpretation and
   candidate composition stay with their owners.

## Merge Mechanics

Merge only the IntegrationBundle accepted by LiveVerdict and only with durable authorization.
Before writing, verify target cleanliness/freshness and exact accepted integration commit. After
writing, run the delegated merged-target smoke and return facts for `merge_result`:

- `merged_validated` only after the smoke passes
- `merge_written_validation_blocked` when the merge was written but validation failed
- exact target commit/tree, smoke/blocker evidence and descendant lanes needing rebase

`merged_validated` is true only when the declared target branch ref itself resolves to that exact
target commit and the accepted integration commit is in its ancestry. A detached or invented
commit cannot substitute for branch state.

Do not advance `.phase`, mark a task complete, close the trace or grant merge authority.

## Cleanup

Remove only explicitly selected, merged, clean worktrees/branches. Abort on dirt or unmerged work
and leave unrelated files/processes untouched.

## Output

Return exact Git facts for the requested mechanic:

```text
Operation: create|triage|checkpoint|apply|merge|rebase|clean
Lane/target/base/head/tree:
Dirty/untracked/conflict state:
Changed/deleted paths or applied candidate refs:
Smoke/blocker evidence:
Remaining lanes:
Trace event:
```

Append facts to the active trace; the supervisor alone progresses or closes the run.
