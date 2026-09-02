---
name: repair-loop
description: Specialized reproduced-failure repair stage under autonomous-loop. Use for failing diagnostics, package reviews, live journeys, broken runtimes, regressions, effect ambiguity, or repeated owner-local failures that need bounded investigation and return to the canonical integration path; never use it as a second supervisor, acceptance owner, packet format, candidate identity, or direct merge path.
---

# Repair Loop

Repair one witnessed failure under `$autonomous-loop`. Consume a validated `writer_packet` with
`mode=repair` from `../autonomous-loop/references/delivery-contracts.md`. Do not define another
delegation packet, delivery state machine, reviewer, candidate identity or closeout record.

## Authority

- `$autonomous-loop` owns scope, dependency progression, IntegrationBundle, live acceptance and
  merge readiness.
- `$model-router` alone owns investigator and repairer selection.
- `$build` owns the owner-local implementation procedure and same-cutover cleanup.
- `$qa` and `$audit` own diagnostics and conformance findings.
- `$acceptance-review` owns package and live-slice verdicts.
- `$patch-harvest` owns immutable PackageCandidate formation and return to integration.
- `$traces` stores repair evidence; the supervisor owns state and closeout.

Repair returns one validated `owner_patch` to the supervisor. It cannot mint a package verdict,
product `accept`, package candidate, product CompletionProof or delivery outcome.

## Preconditions

Require:

- an exact failure evidence locator
- a validated repair WriterPacket naming one authority and owner lane
- a reproducible command or public journey, or an exact reason reproduction is blocked
- the expected corrected outcome
- the failure class

Reject broad refactors, unknown credentials, mixed dirty work, cross-owner edits and any attempt to
weaken acceptance criteria.

## Procedure

### 1. Confirm The Lane

1. Confirm worktree, branch, base SHA, dirty state, owned and forbidden paths.
2. Read only the packet, failure evidence, current owner implementation and relevant contract.
3. Start or reuse the parent trace and cite the packet artifact id.
4. Stop when the packet and repository reality disagree.

### 2. Confirm Failure Classification

Use the class frozen by the supervisor:

- `localized`: the exact owner and cause are already proved. Reproduce directly; an investigator is
  optional.
- `ambiguous | high_risk | effect_unknown | repeated`: require the packet's fresh read-only
  investigation reference before designing a repair.
- A failed package review or live-slice review always requires a fresh investigation reference.

The investigator is selected through `$model-router`, traces the failure end to end and never
edits, approves or merges. Inspect current primary/upstream sources and declared reference
codebases when they can resolve causal uncertainty. If the defect is purely local and
deterministic, record the exact non-applicability reason rather than performing ceremonial
research. Return source queries, URLs/dates and reference repository path/commit only when used.

### 3. Reproduce Once

1. Run the smallest command or public journey that proves the failure.
2. Bind the observed symptom, owner state and terminal/effect evidence to one cause report.
3. Distinguish the cause from downstream symptoms and rejected alternatives.
4. Stop if reproduction changes the failure class, exposes another owner or risks user data.

Do not repeat an equivalent search, read or command more than twice without new evidence. Narrow
the query or stop and re-plan.

### 4. Patch Through Build

Invoke `$build` with the same validated repair WriterPacket and the bounded cause report. Require
the owning implementer to:

- fix the smallest durable cause
- preserve domain/import/ledger/evidence contracts
- delete the losing path in the same cutover
- update the named Decision Note only when the durable decision changes
- return applicable coverage-aware reconstruction evidence
- run the packet's owner-local diagnostics and return the immutable OwnerPatch for fresh QA/Audit

Never hide the failure with a fallback, skip, expectation change, fake success or broad cleanup.

### 5. Return To The Supervisor

Return the validated OwnerPatch keyed to the original repair packet, including:

- failure and reproduction refs
- investigation ref or localized/non-applicable rationale
- root cause and authoritative owner
- changed/deleted paths
- owner-local diagnostic refs
- Decision Note and reconstruction evidence refs
- residual risk and exact blocker

The supervisor then requests package review, PackageCandidate formation, IntegrationBundle rebuild,
preflight, runtime binding and fresh live proof. Repair never applies its own patch to the
integration branch.

## Retry Rule

- Return one exact revision to the same owner while the approach remains sound.
- After a second failure caused by missing capability, ask `$model-router` for a stronger eligible
  repairer.
- After the same design assumption fails twice, stop patching and return to architecture planning.
- Escalate unexpected authority crossing, unsafe deletion, credential exposure or contradictory
  effect evidence immediately.

## Stop Conditions

Stop and record `blocked` when credentials/services are missing, dependencies cannot be installed,
the plan conflicts with reality, the repair would cross owners, tests cannot be meaningful, the
same attempt repeats without information, forbidden files change or a human authorization is
required.
