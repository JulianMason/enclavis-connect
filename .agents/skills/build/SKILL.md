---
name: build
description: Implement one Enclavis owner-local work package with contract-first changes, same-cutover cleanup, bounded diagnostics, QA, audit, and evidence for integration eligibility. Use under autonomous-loop inside an assigned owner worktree; never use this skill to merge directly or claim product acceptance.
---

# Build

Use this skill to implement one assigned owner-local package under `$autonomous-loop`. Consume one
validated `writer_packet` from
`../autonomous-loop/references/delivery-contracts.md`; do not reconstruct scope from chat or define
another worker packet.

Build owns minimum-implementation prevention at the owner-writing seam. Read and apply
[minimum-implementation.md](references/minimum-implementation.md) before choosing an implementation
form and whenever a net-new construct becomes necessary. Do not delegate that construction
decision to another callable skill.

## Load The Owner Context Bundle

Read only what the current owner package needs. The WriterPacket must identify the existing system
to extend; never infer a new owner from an empty directory or a test fixture:

1. `AGENTS.md`
2. the active plan doc
3. the canonical owner service/query/store/registry, its callers and the visible outcome path
4. the relevant types, including each touched trust crossing, decoder/constructor, precise domain
   type carried inward, and any intentional representation reset
5. distinct domain-transition, authority/policy, idempotency, concurrency and recovery checks at
   their true owners, plus changed state/retry/fallback edges when applicable
6. generated documentation, focused tests, named losing/dead paths and their same-cutover deletion
7. the next browser plus Product Control/UAL journey and only its stated fault models
8. delegated diagnostics and the read-only `tasks/todo.md` human view

The supervisor alone updates delivery/DAG state, `.phase`, and trace closeout.

## Preflight

1. Prove the runtime/toolchain before trusting failures.
2. Consume the supervisor's accepted plan-audit and WriterPacket; do not run another admission gate.
3. Append facts to the supervisor-created trace; do not create another scope or state machine.
4. Run only the delegated baseline diagnostics and build from the delta.
5. Compare the lane to the packet base and intended merge target.
   - Fetch/prune first when network access and repo policy allow it.
   - If offline, record the local base SHA and why remote freshness was not checked.
   - Recover stale lanes before adding code.
6. Name the canonical owner for the scope and the old path being replaced, if any.

## Build Loop

Work in small vertical slices.

1. Freeze or extend the owning contract. Before the first edit, trace the canonical owner, current
   caller-to-visible path, existing mechanisms relevant to the requested behaviour, and the exact
   implementation that the change will replace or delete. Separate accepted requirements from
   proposed implementation constructs.
2. Implement only the current gate delta and necessary support. Decode a foreign representation
   once at its true ingress, consume that refined result, and carry the precise domain type across
   ordinary internal calls. Do not widen it to `unknown`, dictionary/object, generic payload or
   JSON merely to reparse it later.
3. Put stateful behavior in the named service/query/package module; keep routes thin. Do not hide
   missing ownership with generic guards, casts, parser plumbing, pass-through option bags, shadow
   state, or a helper that only satisfies lint.
4. Add a deterministic check only when it proves a named production fault model that the next live
   journey cannot practically cover: hostile ingress, authorization isolation, canonical encoding,
   migration/recovery, durable effect settlement, concurrency or a reproduced regression. Exercise
   the public or canonical owner boundary; do not create call-count, private-shape, mock-only or
   implementation-mirroring assertions merely to claim progress.
5. Implement the smallest correct fix. Reapply the minimum-implementation ladder before adding a
   module, public or cross-owner interface, state holder, dependency, fallback, compatibility path,
   duplicated parser/validator/recovery mechanism, or abstraction whose only rationale is reducing
   the current file. Stop at the first option that fully preserves the WriterPacket and its named
   risks.
6. Run targeted verification.
7. Delete displaced code, imports, registrations, routes, docs, fixtures, config, UI links and
   tests in the same cutover when they no longer own a distinct risk. For every changed test, record
   `kept | moved | consolidated | removed`, its risk, and the retained/replacement owner proof.
8. Append a `$traces` event for the slice: changed files, type/trust-line decision, test proof,
   cleanup, and risk.
9. Return the exact OwnerPatch to the supervisor; do not invoke the independent QA/Audit reviewers
   from inside Build or advance `tasks/todo.md` state yourself.

Before freezing the OwnerPatch, verify that the deepest lawful owner now contains the root-cause
repair, no existing mechanism was needlessly duplicated, no dependency or abstraction was added
without earning its lifecycle, displaced code was deleted in the same cutover, required explicit
complexity and distinct risk evidence remain, and the result still matches the WriterPacket.
Record exceptional construction rationale in existing trace or OwnerPatch evidence; do not add a
minimum-implementation report or field.

When `assurance.decision_note.required=true`, create or update only the named note and run
`python scripts/verify-decision-notes.py`. For each declared reconstruction profile, return the
owner evidence required by that profile. A `native_containment_only` profile proves exact opaque
bytes and its limitation; it never invents segment origins or irrelevant model/cache fields.

If a new approach replaces an old one, run the cleanup loop in [change-of-approach-cleanup.md](references/change-of-approach-cleanup.md) before the slice is done.
Record deleted files, retired routes, compatibility bridges, and intentionally retained legacy paths in `$traces`.
For a cleanup or refactor, use `$clean-code` as the type-lineage and test-risk guide; it does not
replace the owner packet or create a second review state.

## Error Recovery

When something fails:

1. Reproduce it with one command or one browser action.
2. Localize it to the smallest domain boundary.
3. Fix the root cause; do not hide it behind a silent fallback.
4. Add a guard at the canonical boundary only when the failure exposes a repeatable production fault
   model; otherwise record the real-journey reproduction and keep the repair inside the owner lane.
5. Record the failed attempt and fix in `$traces`.
6. Rerun targeted owner verification.

If two focused fixes fail, stop the owner loop and return the reproduction, attempted fixes,
diagnostics, and exact unresolved boundary to the supervisor. Do not reduce or reassign the packet,
write `tasks/todo.md`, declare an external blocker, or select another worker from this skill; those
are supervisor decisions.

## Package Diagnostics

Use the canonical runtime from preflight.

Required before package review:

- targeted contract-safety diagnostics with an explicit fault model required by the touched risk
- a real-entrypoint smoke invocation when it helps localise integration risk; it is not product
  acceptance
- the canonical aggregate `pnpm run guard` from `package.json`, exactly
  `node scripts/architecture-guard.mjs && node scripts/lightweight-guard.mjs &&
  node scripts/source-scan.mjs`, with its tracked repository scope, exit status and output preserved;
  because this tracked `&&` expansion short-circuits, run each configured constituent skipped by the
  aggregate separately with its tracked scope as diagnostic evidence so all findings remain visible.
  Separate constituent success is diagnostic only and never aggregate success. Package review
  adjudicates only findings attributable to this exact OwnerPatch and keeps unrelated global findings
  open for their owners and the final integration gate
- the relevant diagnostic gate, or an exact non-applicability/blocker record

If a command is not applicable, state the exact reason.

## Owner-Package Closeout

Before returning owner-patch evidence:

1. validate the owner lane and deletion obligations
2. emit the validated `owner_patch` containing the exact uncommitted diff digest,
   changed/deleted paths, diagnostics, Decision Note, reconstruction evidence and
   residual risk keyed to the validated WriterPacket
3. leave read-only QA/Audit and package review to the supervisor at the package boundary. A
   cohesive standard-risk owner sequence is reviewed once when it is ready for checkpoint or
   integration; elevated and critical boundaries receive the stricter delegated review. A
   PackageVerdict binds their exact reports to this immutable OwnerPatch. Leave immutable
   `package_candidate` formation to `$patch-harvest` after a package `accept` verdict
4. do not commit; after package accept, Worktree creates the content-compared owner checkpoint
5. leave integration-bundle assembly, anti-slop, digest freeze, Computer Use plus UAL proof,
   protected-target merge, descendant rebase, and final trace closure to `$autonomous-loop`

Never merge or fast-forward an owner lane directly to the protected target. Never call the product
slice complete from this skill.
