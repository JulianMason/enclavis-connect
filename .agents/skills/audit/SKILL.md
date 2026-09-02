---
name: audit
description: Run a fail-closed, read-only Enclavis plan, ownership, and architecture-conformance audit. Use before an owner lane starts and after its patch exists; report bounded findings without editing, driving live journeys, duplicating QA, or accepting product behaviour.
---

# Audit

Audit conformance under `$autonomous-loop`. The skill emits facts; the supervisor owns progression
and the owner lane fixes them.

## Modes

- `plan`: intended slice against current code/contracts before writing.
- `implementation`: exact OwnerPatch against its frozen WriterPacket and plan.
- `full`: both, without widening scope.

## Preflight

Resolve current repository reality, target/base, exact plan/work packages, owner, affected
contracts, generated inventories and losing path. Fail closed on stale or hidden dependencies.
Use current primary/vendor sources only when an external interface or security practice can have
changed; record the link or exact non-applicability reason.

## Plan Conformance

Verify:

- one authority owner, writer and migration/cutover path
- a deep interface hiding real complexity without a second state store, ledger, catalogue or route
- concrete artifacts, dependencies, failure grammar and cleanup
- pre-authored live journey plus Computer Use/ProductControl equivalence assertions
- deterministic routing before latent/model execution
- evidence, replay, privacy and cost behaviour where applicable
- honest source-of-truth conflicts and external gates

## Implementation Conformance

Build a plan-item → expected artifact → actual artifact → diagnostic evidence matrix. Verify:

- every changed/deleted path belongs to the WriterPacket
- runtime/import direction and canonical owner are preserved
- displaced paths are deleted in the same cutover
- generated catalogues come from their one source
- Decision Note and reconstruction assurance are complete when required
- targeted gates run against the current owner rather than a stale adapter
- no mock, direct owner write or test-only route is presented as acceptance

Do not rerun QA's correctness/security scan, spawn another general reviewer, drive Browser QA, or
issue an acceptance verdict. Those are separate owners.

## Output

Write a content-addressed AuditReport and return its evidence ref:

```text
Verdict: pass|fail|blocked
Mode, plan, owner, base/target reality:
Conformance matrix:
Architecture/ownership findings with exact required fixes:
Cleanup disposition:
External-source check or non-applicability:
Residual risk:
```

Append the report ref to the active trace. Never edit the candidate, advance `.phase`, or close the
trace.
