# Cleanup Audit

## Description

Reference for `$audit` when a plan or implementation replaces an old approach with a new canonical path. Load this to find stale routes, imports, docs, tests, config, and UI entrypoints.

Use when a plan or implementation changes approach.

## Required Matrix

| Item | Required Answer |
| --- | --- |
| New canonical path | File, route, service, or module now authoritative |
| Old path | File, route, service, module, or behavior being replaced |
| Compatibility reason | Why both paths may exist, if they must |
| Compatibility owner and expiry | Who owns removal and what condition removes the bridge |
| Removal list | Imports, registrations, docs, tests, fixtures, env keys, UI links |
| Negative proof | Test, grep, route probe, or browser proof showing old path is inactive |

## Fail Conditions

- Old and new systems both remain active without a written compatibility reason, owner, expiry, and guard test.
- Old tests still patch the previous production owner.
- Old docs still instruct users or builders to use the replaced path.
- Old route registrations, nav links, config keys, or generated docs still expose the replaced path.
- Cleanup is deferred without a blocker and owner.

## Useful Search

Run `scripts/find_stale_approach_refs.sh <old-pattern> [path]` from the audit skill directory, or run equivalent `rg` searches from the repo root.
