# Interaction Complexity

Use this guide only when the touched path has mutable state, async work, retries, fallbacks,
recovery, or a failure-driven patch. The aim is to expose and reduce coupling, not to turn every
cleanup into a resilience programme.

## Map the interaction delta

Record only state and interactions changed by the cleanup:

| Key | Owner | State or edge | Trigger/order | Existing defense | Candidate disposition |
| --- | --- | --- | --- | --- | --- |
| `I-*` | canonical state/effect owner | cache, copy, mutation, async handoff, retry, timeout, fallback, recovery, lifecycle | when it activates and what it assumes | check or recovery that blocks failure | `kept | removed | moved | replaced` with proof |

Fail the candidate when it adds or retains any of these without a named owner and distinct proven
need:

- a shadow copy of mutable truth, hidden cache authority, or state reconstructed independently by
  several layers;
- an implicit ordering/timing assumption between callers, workers, callbacks, or persistence;
- a retry, timeout, fallback, catch-and-continue branch, or compatibility path with no idempotency,
  terminal-state, and recovery semantics at the effect owner;
- two paths that can write, settle, recover, or invalidate the same fact;
- a local guard at the end of a failure chain that leaves the contributing interaction intact; or
- an abstraction whose only value is exposing these coordination details to more callers.

## No silent degradation

Trace failure behavior as a first-class interaction edge. Search the bounded path and its direct
callers for empty or broad catches; `catch`/`except` branches returning null, undefined, false,
empty data or success; log-and-continue; ignored promises/tasks/results; partial work reported as
complete; stale-cache or fixture substitution; and automatic provider, model, route, file,
implementation or capability downgrade. Language-specific syntax is evidence, not the rule: the
finding is that a required failure becomes invisible or changes behavior without an owned contract.

For each fallback record:

| Trigger | Effect owner | Typed outcome | Authority/behavior change | User + evidence visibility | Idempotency/terminal/recovery | Disposition |
| --- | --- | --- | --- | --- | --- | --- |
| exact failure or unavailable dependency | one canonical owner | distinct degraded/failure variant | none, narrowed, or explicit approved substitution | named product surface and canonical ledger/diagnostic fact | explicit | `keep | make_explicit | delete | fail` |

A log entry alone is not visibility when the caller or user needs to know the operation failed or
degraded. A metric or trace alone cannot turn a false success into a valid result. Preserve the
original cause in redacted diagnostics, return the precise typed outcome, and settle durable state
truthfully. Never quietly weaken authentication, authorization, validation, durability, model or
provider identity, tool capability, data freshness, or output completeness.

Keep a fallback only when the product contract deliberately permits it and live/owner-interface
evidence proves both the ordinary path and the exact degraded path. Otherwise remove it and fail
at the owning seam. Do not replace many local silent fallbacks with one global fallback manager;
that merely centralizes hidden degradation while widening its blast radius.

## Preserve independent defenses

Repeated representation parsing of the same trusted value is ceremony. Independent defenses are
not. Two checks may both reject an operation yet protect different failure trajectories, run under
different trust assumptions, or remain effective when the other fails. Classify the trigger,
owner, and failure independence before deleting either.

Do not search for one simplistic "root cause" when a failure required several contributing states
or interactions. Repair the smallest owning interaction set that permits the failure, then delete
end-of-chain guards made obsolete by that repair. Avoid a new universal abstraction or global
resilience layer; both usually add coupling while hiding the original path.

## Proof for a changed interaction

Before and after the refactor, prove the ordinary outcome and the smallest credible degraded or
combined-failure scenario affected by the interaction delta. Examples include timeout plus retry,
stale state plus concurrent write, partial persistence plus recovery, or fallback plus duplicated
effect. Use real owner interfaces and observable state/effects. Do not build a combinatorial mock
matrix or preserve every old interaction test.

Treat new state/edges as new failure opportunities even when happy-path output is unchanged. Every
added `I-*` edge needs a distinct requirement and risk proof; otherwise remove it. Every removed
defense needs a disposition showing which retained owner now blocks its failure trajectory.

## Source

Richard Cook's treatise explains that failures in complex systems arise from combinations of small
contributors, that layered defenses normally block many trajectories, that changes introduce new
failure forms, and that end-of-chain remedies can increase coupling and make future failures harder
to detect. Those claims support interaction-delta and independent-defense review; its broader human
and organizational safety claims are outside this skill's scope.
[How Complex Systems Fail](https://how.complexsystems.fail/)
