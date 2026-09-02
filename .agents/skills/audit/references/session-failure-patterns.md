# Session Failure Patterns

## Description

Reference for `$audit` when reviewing broad implementation, merge readiness, or repeated failure modes from prior Enclavis V2 sessions. Load this only when checking whether a scope is truly complete.

Use this before broad implementation audits and merge readiness checks.

## Patterns To Catch

- Route checks passed but the user path was not proven in browser.
- Frontend loaded but backend bootstrap, auth, CORS, or stream path failed.
- A provider or model picker showed optimistic options that could not run.
- A new canonical path landed while the old path still had imports, tests, routes, docs, or UI links.
- A branch passed only because untracked files were present.
- A stale lane carried old route names, path conventions, or generated docs through rebase.
- Tests patched old module owners after code moved to a service or gateway.
- Placeholder UI was treated as real host/runtime integration.
- Generated docs changed during hooks and were omitted from validation.

## Required Response

When any pattern appears:

1. block completion
2. name the exact stale or unproven path
3. require a cleanup or proof step
4. rerun validation after the fix
