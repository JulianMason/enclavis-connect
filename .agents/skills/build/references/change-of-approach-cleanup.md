# Change Of Approach Cleanup

## Description

Reference for `$build` when implementation changes direction or replaces an older path. Load this before calling a slice complete if old code, routes, tests, docs, or config may remain.

Use this during `$build` whenever a new implementation replaces an old one.

## Cleanup Loop

1. Write down the new canonical path and the old path.
2. Land the new path with a failing-then-passing test.
3. Remove old imports, registrations, routes, docs, fixtures, tests, env keys, and UI links. Do
   not retain a private helper, pass-through abstraction or mock-only test solely because it makes
   the old path look covered.
4. If both paths must coexist, document the compatibility boundary, owner, expiry condition, and guard test.
5. Search for stale references by old noun, old route prefix, old config key, and old module path.
6. Map each removed or moved test to `removed | moved | consolidated`, its distinct risk, and a
   retained/replacement owner-interface proof. Add a guard test proving the canonical path is used
   only when it protects a real production fault model.
7. Return the cohesive OwnerPatch to `$autonomous-loop`; it runs the immutable package diagnostics
   in parallel. Do not invoke `$audit` from inside Build or create a review per internal edit.

## Efficiency Rule

Delete code before adding abstraction. Add a new abstraction only when it removes real duplication or matches an existing repo pattern.

## Completion Rule

A slice that leaves dead code behind is not done. Delete by default. Mark it blocked if cleanup cannot be completed immediately.
