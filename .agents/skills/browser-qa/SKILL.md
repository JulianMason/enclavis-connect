---
name: browser-qa
description: Collect Enclavis LiveEvidence through real Computer Use and the equivalent ProductControl/UAL interface against one validated IntegrationBundle and RuntimeBinding. Use for user-visible, API, auth, streaming, worker, connector, engine, control-plane, or recovery behaviour that must be proven as a user would experience it rather than through mocks or lower-level tests; return evidence to acceptance-review for the verdict.
---

# Browser QA

Use this as the live evidence driver under `$autonomous-loop` and `$acceptance-review`. The
browser and UAL are two drivers of the same product authority, not separate acceptance systems.
This skill cannot issue the acceptance verdict.

Consume the process-scoped IntegrationBundle and RuntimeBinding defined in
`../autonomous-loop/references/delivery-contracts.md`. Do not infer candidate identity from a port,
branch name or prose claim.

## Inputs

Require:

- frozen live-journey specification and equivalence assertions
- validated IntegrationBundle with executable, acceptance-spec and evidence-bundle digests
- validated RuntimeBinding for that executable digest
- production-shaped launch/deployment procedure discovered from the active plan and current repo
- Computer Use entrypoint and ProductControl/UAL entrypoint
- isolated subjects and permitted test identities
- expected success, denial, recovery, concurrency, cleanup, settlement, and evidence outcomes

If a required internal admission input is absent or invalid, return an `admission_missing` finding
to the supervisor. Do not start the live journey, emit `LiveEvidence`, invent a journey, or use a
mock. `blocked` LiveEvidence is reserved for a genuine external dependency that becomes unavailable
after valid admission and must retain all partial observations collected before that loss.

## Preflight

1. Record branch, dirty state, all three bundle digests, runtime binding, services,
   ports/endpoints, identities, and target journey.
2. Use `$environment-bootstrap` when dependencies, migrations, browser, services, credentials, or
   external providers are unavailable or untrusted.
3. Start services through worktree-owned launchers and prove their repo path and commit identity.
4. Reject an already-running service whose identity cannot be tied to the candidate.
5. Content-verify the frozen contract-safety and configured anti-slop/preflight refs in the
   IntegrationBundle. Do not reinstall tooling or mutate the candidate from the evidence driver.

## Computer Use Journey

Use real interactive Computer Use through the public product surface:

1. Start from the specified clean or seeded subject.
2. Perform the same actions available to the intended user; do not call private routes or mutate
   the database to skip product behaviour.
3. Observe post-hydration UI, streaming, prompts/approvals, errors, recovery, and final state.
4. Check relevant console and network failures without treating absence of errors as success.
5. Capture bounded screenshots/video and evidence locators for the frozen assertions.

Programmatic browser automation may drive repeatable setup, but a raw HTTP probe, static render,
DOM assertion, mocked e2e, or screenshot alone is not Computer Use acceptance.

## UAL Twin Journey

Run the equivalent journey through the real ProductControl/UAL catalogue and action/query/
subscription surfaces on a separate isolated subject:

1. Discover and describe the same public affordance.
2. Execute through UAL prepare/approve/commit/settle where an effect occurs.
3. Query or subscribe through the canonical owner projection.
4. Record visible result, authority generations, transition, terminal class, settlement, and
   evidence references.
5. Do not use a private service method, direct repository write, test helper, or alternate route
   as the UAL driver.

## Equivalence And Adversarial Proof

Evaluate only the assertions frozen in the journey specification. Require equivalent:

- admitted principal and authority
- owner transition and generation effects
- terminal success, denial, cancellation, or failure class
- user-visible outcome and recovery instruction
- settlement and canonical evidence

Do not require identical ids, timestamps, cost, generated prose, or stream chunk boundaries
unless explicitly contracted.

Exercise the applicable negative journeys: unauthorized role, revoked access, malformed input,
concurrent last-slot admission, restart/recovery, privacy restriction, cleanup/tombstone, and
external dependency loss. Never fabricate an unavailable provider result.

## Invalidation

An executable or runtime-identity change invalidates preflight, runtime binding and both live
journeys. An acceptance-spec change invalidates both journeys. An evidence-only change reruns
evidence validation through Acceptance Review and cannot change the observed product verdict.

Stop only the processes created for this proof. Leave unrelated user processes and data alone.

## LiveEvidence Result

Emit the validated `live_evidence` artifact, preserving every partial proof/observation on fail or
block, plus this rendering:

```text
Live proof result: pass|fail|blocked
Executable digest:
Acceptance-spec digest:
Evidence-bundle digest:
Runtime identity:
Journey/spec digest:
Computer Use proof:
UAL proof:
Equivalence assertions:
Negative/recovery journeys:
Console/network/runtime observations:
Evidence locators:
Remaining failures:
Trace update:
```

Return the evidence to `$acceptance-review`. Only its fresh `live_slice` review may return the
product `accept` verdict.
