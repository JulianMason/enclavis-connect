---
name: autonomous-loop
description: Sole Enclavis implementation supervisor for carrying an approved non-trivial plan through owner-isolated worktrees, dependency-aware parallel packages, one validated delivery lineage, integration, independent review, live Computer Use and UAL acceptance, governed repair, merge readiness, and closeout. Use for long plan, build, repair, review, integration, cleanup, or release-preparation work that should continue autonomously until accepted or blocked by an exact external constraint.
---

# Autonomous Loop

Supervise non-trivial Enclavis delivery through one state machine. Compose the child skills; do not
copy their procedures or create another task ledger, review path, candidate identity or acceptance
authority.

`$orchestration-loop` is a compatibility alias. `$delivery-loop` may add human intent and taste
gates, but delegates every implementation mechanic here. Use `$skill-name` in Codex and
`/skill-name` in Claude Code; both resolve to the same repository skill.

## Authority

- Treat the approved plan and dependency graph as intended scope.
- Treat current code and generated documentation as implementation reality.
- Treat relevant architecture contracts as governing invariants.
- Stop the affected lane when these conflict; never choose silently.
- Use the active `$traces` record as execution evidence. Keep `tasks/todo.md` as a human view only;
  only this supervisor advances delivery state, phase, candidate or trace closeout.
- Preserve qualifying rationale in Decision Notes. Never use notes as plan scope, runtime state,
  policy, OM, trace evidence or acceptance authority.
- Let technical checks reject unsafe work. Let only fresh live-slice review accept product
  behaviour.

## One Delivery Interface

Use the process-scoped `AutonomousDeliveryArtifactV1` graph for every cross-skill handoff. It is
not a second Enclavis `AgentAssignment`, `CompletionProof` or `ReviewReport` family; cite those
canonical product records when the product journey emits them.

Read [delivery-contracts.md](references/delivery-contracts.md) before forming or consuming one.
Validate the new artifact before its handoff and the resolved graph before every state transition:

```bash
python .agents/skills/autonomous-loop/scripts/validate_delivery_artifact.py <artifact.json>
python .agents/skills/autonomous-loop/scripts/validate_delivery_artifact.py \
  --graph <trace-dir>/delivery-graph.json --repo-root .
```

Store the graph under the active trace. Every reference carries artifact id, kind and recomputed
content digest; dangling, cross-run or mismatched refs fail. Do not add a delivery database, queue
or second task state machine.

Read [stage-ownership.md](references/stage-ownership.md) when changing this workflow or deciding
which skill owns a stage. A child skill owns its procedure; this supervisor owns only admission,
state transition, dependency progression, candidate progression and fail-closed completion.

Read [model-allocation.md](references/model-allocation.md) at admission. Resolve the selected
`MODEL_PROFILE` and optional `MODEL_OVERRIDES` once; every later routing decision consumes one
slot from that same content-addressed profile. Profiles express user preferences, not eligibility.

## Core Units

- **Delivery baseline:** one Git commit containing the exact approved plan, supervisor/child-skill
  stack and accepted predecessor code from which every writing lane descends.
- **Work package:** one owner-local change with frozen contracts, cleanup and bounded evidence.
- **Owner lane:** one worktree with exclusive write authority for one module or contract family.
- **Live slice:** the smallest integrated user outcome proven through Computer Use and equivalent
  ProductControl/UAL use.
- **Integration bundle:** the exact executable, acceptance-spec and evidence identities presented
  to preflight, launch and fresh review.

Retain one implementer for a short dependent sequence inside one owner lane. Start a fresh
implementer at an accepted live-slice boundary, an ownership change or material context-drift risk.
Always use a fresh context-minimized live reviewer; that reviewer never patches its candidate.
Do not pay the context-reset cost for every small edit. Prefer a fast eligible worker for bounded
routine packages, a stronger worker for security/authority/migration work, and the strongest
independent eligible reviewer/investigator for integrated live acceptance or ambiguous repeated
failure. These are routing goals, not hard-coded model names; `$model-router` resolves the models
callable now.

## Build Cohesive Live Slices, Not Test-Shaped Fragments

The delivery unit is a coherent owner change that can contribute to a real user journey, not each
small edit or each red assertion. Keep one capable writer in an owner lane through closely related
contract, implementation, cleanup and focused-repair steps. Form an OwnerPatch only at a genuine
package boundary: a durable interface or migration, an authority/security boundary, a completed
owner cutover, or work ready to assemble into the next live slice.

Every WriterPacket must give the implementer a compact **Owner Context Bundle**, not just paths:

- the canonical owner and the one existing service/query/store/registry to extend;
- the caller-to-visible-outcome path, including the applicable Product Control/UAL settlement;
- the named existing types, migrations, events and tests that constrain the change;
- losing paths to delete and explicit paths that are read-only or belong to another owner; and
- the next real browser and UAL journey, plus the smallest fault models that require deterministic
  coverage.

The worker first traces that bundle in current source. It must extend the named authority or return
an exact contradiction; it must not invent a convenience store, registry, route, state machine,
compatibility layer or test-only production path. A packet that cannot name the existing owner is
not ready to dispatch.

Writer implementation and bounded semantic repair consume Build's canonical
[minimum-implementation.md](../build/references/minimum-implementation.md) construction contract
at their existing owner seams. This supervisor does not execute or reproduce that procedure and
introduces no child skill, mode, artifact, report, stage, or transition for it.

Use deterministic tests sparingly and purposefully. A test is required only where it proves a
distinct production fault model that the real journey cannot practically exhaust: hostile ingress,
authorization isolation, canonical encoding, migration/recovery, durable effect settlement,
concurrency or a reproduced regression. It must exercise the public or owner boundary and state
the fault it rules out. Do not add isolated call-count, private-shape, mock-only or implementation-
mirroring assertions merely to turn a test red first. Those checks may diagnose locally, but they
are not package progress or product proof.

Routine package review is therefore a package-boundary check, not a toll booth for each small
slice. Require fresh review before an owner checkpoint only for elevated/critical risk, a durable
contract/cutover, or a package entering integration. Otherwise retain the owner until that boundary
and review the cohesive diff once. Every integration and every live slice still receives its
required independent review; only Computer Use plus equivalent Product Control/UAL evidence accepts
the human outcome.

## Review Contract

Package review and major review are mandatory, separate state transitions:

- **Package review:** before a package enters integration, resolve the `package_reviewer` slot,
  invoke `$acceptance-review` with `level=package`, and require its validated read-only
  `package_verdict` over the exact OwnerPatch and diagnostics.
- **Major review:** after the integrated candidate has exact live evidence, resolve the
  `major_reviewer` slot, invoke `$acceptance-review` with `level=live_slice`, and require its
  validated read-only `live_verdict`.

The supervisor must call these review stages explicitly; QA, Audit, clean-code, anti-slop, a
self-review or an architecture report cannot substitute for either verdict. Both reviewers use
fresh, context-minimized routing decisions and never patch their candidate.

Reviewer identity is configuration, not workflow policy. Resolve `package_reviewer` and
`major_reviewer` exclusively from the run's content-addressed `MODEL_PROFILE` plus optional
`MODEL_OVERRIDES`, then pass each resolved slot through `$model-router`. Do not name or infer a
specific model in this skill, a child skill, review prompt or state transition. Changing reviewer
models changes profile data or run overrides, never this workflow.

## Child Skills

Load only the stage owner needed now:

- `$traces` — append-only evidence storage; this supervisor alone authorizes closeout.
- `$audit` — read-only plan, ownership and architecture conformance diagnostics.
- `$worktree` — Git lane, checkpoint, apply and merge mechanics only.
- `$model-router` — current capability/risk/independence `routing_decision`.
- `$build` — owner-local implementation and `owner_patch` evidence.
- `$clean-code` — owner-local type-lineage and deletion hygiene; read-only `clean_code_report`
  during package review.
- `$qa` — read-only bounded correctness/security diagnostics.
- `$repair-loop` — reproduced owner-local repair.
- `$acceptance-review` — read-only `package_verdict` and `live_verdict` adjudication.
- `$environment-bootstrap` — environment repair and `runtime_binding` evidence.
- `$patch-harvest` — package/candidate identity and IntegrationBundle composition.
- `$browser-qa` — sole Computer Use and UAL `live_evidence` driver.
- `$install-anti-slop` — explicit one-time tooling setup package only.

Do not invoke anti-slop installation from candidate verification. At admission classify the
repository `configured | not_applicable | missing`. `missing` creates an explicitly owned tooling
package before integration; preflight only runs the accepted configured repository command.

## Supervisor State Machine

### 1. Admit And Freeze

1. Create or select a dedicated bootstrap worktree from the intended canonical target branch. Do
   not implement from the user's dirty checkout, an unrelated feature branch or a transient review
   worktree.
2. Prove one reproducible Delivery baseline before creating the execution graph. The approved plan,
   `AGENTS.md`, this whole skill, every named child skill and `scripts/verify-decision-notes.py` must
   be Git-tracked, byte-clean and resolvable from that commit. The commit must contain every accepted
   predecessor required by the selected plan nodes. An untracked/modified process-critical path,
   missing ancestry or plan digest that exists only in the working tree blocks admission. Report the
   exact branch/path/digest mismatch; never stash, reset, copy or silently commit the user's work.
3. Record objective, mode, non-goals, forbidden actions, target branch and user-visible success.
4. Record approved plan path/digest, Delivery-baseline SHA, phase, exact live slice and a sorted
   digest inventory of the process-critical paths in one trace. Every WriterPacket base must descend
   from that SHA; rebuilding the baseline invalidates unopened packets and candidate evidence.
5. Resolve the run's model-allocation profile and overrides with `resolve_model_profile.py`; store
   the canonical output/digest as `model_allocation_profile` evidence. Missing or invalid variables
   block admission instead of falling back silently.
6. Freeze the journey and equivalence assertions before behaviour-changing implementation.
7. Classify anti-slop readiness and external credentials/services without mutating product state.
8. Stop for unresolved product intent, missing plan authority or an unsafe destructive action.

### 2. Audit And Build The Execution Graph

1. Use `$audit` in plan mode.
2. Assign every mutable contract, writer, migration, generated inventory and cutover to one owner.
3. Put genuinely independent owners in parallel groups; add only real prerequisites.
4. Use `$worktree` to create one worktree per writing owner and one later integration worktree.
5. Keep reviewers/researchers read-only and never run two writers against one authority.
6. Compile the approved plan's authoritative task rows with `plan_graph.py`; bind routing and each
   WriterPacket to one exact node. This is a derived view only. Reject duplicate nodes, cycles,
   unmet predecessors, duplicate active packets and unordered prefix-overlapping lanes.

Do not start a lane until the predecessor contracts it consumes are frozen or accepted.

### 3. Route And Dispatch Ready Packages

1. Use `$model-router` against candidates callable now, passing the resolved profile evidence and
   the exact `supervisor | implementer | package_reviewer | major_reviewer` slot for this role.
2. Consume its validated `routing_decision` and form one validated `writer_packet` for the owner
   lane without copying a lossy prose routing summary.
3. When a Decision Note is required, the packet carries only its stable identity and proposed /
   implemented paths. The owner lane's first bounded action creates the proposal without changing
   product code. Return to the supervisor, validate it against the exact packet, and only then
   unlock implementation:

   ```bash
   python scripts/verify-decision-notes.py --require-note <proposed-path> \
     --decision-key <key> --owner-module <owner> --journey-spec-id <id> \
     --required-status proposed --related-plan <repo-relative-plan> \
     --work-package-ids <id> [<id> ...]
   ```

   Hash the validated proposal into immutable role-typed trace evidence. This pre-code gate is a
   trace transition, not another WriterPacket or task state.

4. Use `mode=build` for planned work and `mode=repair` only for a reproduced failure.
5. Give the worker the packet and its Owner Context Bundle, not the conversation history or a
   restatement of this workflow.
6. Keep scope, acceptance criteria, integration and merge authority out of the worker.
7. Preserve an eligible worker across tightly related repairs in the same owner lane. Start fresh at
   an ownership boundary, accepted live slice, unreliable context frontier or explicit independence
   requirement—not for a cosmetic follow-up or every small package.

### 4. Collect Owner Candidates And Run Package Review

1. Let `$build` or `$repair-loop` retain the owner through related internal slices and return one
   `owner_patch` for the exact cohesive uncommitted diff at its real package boundary.
2. At a real package boundary, run the package diagnostics in parallel against the same immutable
   OwnerPatch: `$qa`, `$audit` implementation mode, `$clean-code` package-review mode, and the
   admitted configured anti-slop command. The reports are review facts, not patches or acceptance.
   A `missing` anti-slop configuration remains a separately owned tooling package at admission;
   never install or upgrade it during review. Return every slice-owned finding to the owner and
   form a fresh OwnerPatch after repair. Do not manufacture this review boundary for an internal
   edit.
   An unnecessary dependency, abstraction, duplicate path, or incomplete deletion reported by
   Clean Code follows this same existing owner-repair route; it never creates a separate
   minimum-implementation queue or remediation state.
3. For every qualifying Decision Note, move the same stable decision into its implemented path,
   replace the proposal with the present-tense decision, and validate exact packet identity:

   ```bash
   python scripts/verify-decision-notes.py --require-note <implemented-path> \
     --decision-key <key> --owner-module <owner> --journey-spec-id <id> \
     --required-status implemented --related-plan <repo-relative-plan> \
     --work-package-ids <id> [<id> ...]
   ```

   Do not retain a second proposed source copy. OwnerPatch carries the immutable proposal and
   implemented byte proofs; both must pass the exact same packet identity before package review.
4. Require reconstruction evidence only for applicable changed paths and only to certified
   coverage. Never fill irrelevant model/cache/attempt fields with ceremonial `N/A` values.
5. Resolve a fresh `package_reviewer` routing decision from the run's model-allocation evidence,
   then invoke `$acceptance-review` with `level=package`. It must consume the exact OwnerPatch plus
   QA, Audit, clean-code and anti-slop reports and emit a validated read-only `package_verdict`; it
   performs no live journey. Missing invocation or verdict blocks package progression.
6. After `accept`, use `$worktree` to checkpoint the exact reviewed bytes and `$patch-harvest` to
   content-compare the commit diff and emit `package_candidate`.

A package verdict cannot accept product behaviour.

### 5. Assemble And Preflight The Integration Bundle

1. Use `$worktree` to apply only required package candidates in dependency order to a fresh
   integration worktree. Patch Harvest owns identity/composition, not Git policy.
2. Return conflicts or integration defects to their owning lane; never patch around ownership in
   the integration worktree.
3. Run minimum touched-risk contract checks, configured anti-slop, architecture/build/type/lint and
   negative scans.
4. Validate Decision Notes, source-derived catalogues and applicable reconstruction profiles.
5. Fix every slice-owned blocker at its owner seam.
6. Use `$patch-harvest` as the sole deterministic identity compiler. It emits a
   `candidate_manifest` from exact Git/evidence bytes and one `integration_bundle` with separate:
   - executable digest
   - acceptance-spec digest
   - evidence-bundle digest

The manifest must prove every accepted package was applied exactly once from the target base,
classify every changed path exactly once, record every deletion tombstone and close the typed evidence inventory. A listed-file digest without
package-application proof is not a candidate.

Executable changes rerun preflight. Acceptance-spec changes rerun live proof. Evidence-only changes
rerun evidence validation without pretending product behaviour changed.

### 6. Bind The Runtime And Run Fresh Acceptance

1. Use `$environment-bootstrap` or the production launcher to emit a validated
   `runtime_binding` for the executable digest.
2. Reject stale ports, other worktrees, mocks, replacement servers, compatibility proxies and
   unbound processes. Require the public runtime identity probe to return the exact repository,
   commit, launch, entrypoint, executable and PID/deployment identity frozen in the bundle.
3. Resolve a fresh `major_reviewer` routing decision from the run's model-allocation evidence and
   give that reviewer only the journey, IntegrationBundle, RuntimeBinding, public entrypoints,
   test identities and permitted evidence locators.
4. Use `$browser-qa` alone to drive Computer Use and isolated ProductControl/UAL and emit
   `live_evidence`, preserving partial observations on an external block.
5. Invoke fresh read-only `$acceptance-review` with `level=live_slice` to emit the sole
   `live_verdict`. Missing invocation or verdict blocks live-slice progression. When the resolved
   `major_reviewer` slot selects `chatgpt_browser`, follow the bounded
   external-review procedure in `model-allocation.md`; the external chat adjudicates already-frozen
   evidence and never drives the product journey.

Missing credentials, hardware or external systems produce `block`, never synthetic success.

### 7. Repair A Failed Gate

Classify the failure before repair:

- `localized`: exact owner and cause are proved; reproduce and return directly to that owner.
- `ambiguous | high_risk | effect_unknown | repeated`: use `$model-router` to select a fresh
  read-only senior investigator with the strongest currently eligible reasoning posture before
  forming a repair packet.
- Any failed package review or live-slice review receives a fresh investigator.

Let `$model-router` alone own model selection. For an ambiguous, repeated, upstream/protocol or
environment-sensitive failure, the investigator traces the full journey, searches current primary
documentation/issues/source and inspects the plan-declared or repository reference codebases before
recommending a root-cause repair. Record exact versions/commits and distinguish copied mechanics
from architectural authority. For a purely local deterministic defect, record why external research
is non-applicable instead of performing ceremonial searches. The investigator never edits, approves
or merges.

Give the owning lane only the bounded cause report, evidence locator, exact reproduction and
expected outcome. Bind each repair packet to the exact failed artifact so append-only failure
history stays reachable. Rebuild the affected package, IntegrationBundle, preflight, runtime binding and
live proof. After the same design assumption fails twice, stop patching and revise the plan seam.

### 8. Merge And Complete

1. Merge only the accepted executable digest and only when durable authorization permits it.
2. Use `$worktree` for target validation, merged smoke proof and descendant-lane rebases; record
   the result as `merge_result` without granting itself merge authority.
3. Emit one validated process-scoped `delivery_outcome`. `completed` requires the exact graph to
   end in `merged_validated`; absent merge authority yields `ready_for_authorized_merge`; an
   external block records only the artifacts actually reached and immutable blocker evidence.
4. Close the trace only here. Child skills may append facts but never set pass, advance `.phase`,
   or close the delivery.
5. Advance only DAG-ready work and stop at declared human/orchestrator gates.

## Dispatch And Reconstruction Rules

Keep dispatch truth with the existing effect owner:

- Gateway/provider attempt owner for model delivery.
- UAL for governed effects.
- PI/Engine operation owner for native commands.

Each owner persists intent before its own dispatch. Only that owner's proved terminal
`not_dispatched` permits automatic redrive. Positive dispatch without terminal result remains the
same attempt under recovery; ambiguity becomes `effect_unknown`. Never create a universal dispatch
ledger or blindly replay prompts/effects.

For native prompt reconstruction, respect certification:

- `complete` proves exact ordered segments and origin semantics.
- `containment_only` proves exact opaque bytes, release/route, dependencies, trust summary and the
  limitation; never invent segment provenance.

## Autonomy Boundaries

Continue inside approved scope. Stop for:

- genuine product/UX ambiguity or material architecture tradeoff
- credentials, paid services, production data or new external authority
- destructive cleanup outside assigned cutovers
- scope expansion or owner conflict unresolved by the plan
- push, publication, release, protected merge or deletion without authorization
- a protected human-presence ceremony a model must never satisfy

Workers may not widen scope, edit another authority, change acceptance criteria, commit to the
integration branch, push, merge, delete branches/worktrees or clean unrelated user work.

## Completion Rule

Do not claim repository delivery from prose or mint another product `CompletionProof`. Validate the
entire `AutonomousDeliveryArtifactV1` graph and cite its `delivery_outcome`. A completed outcome
proves one plan/run lineage, owner packages, deterministic candidate manifest, all three digests,
runtime binding, Decision Note/reconstruction evidence, fresh live evidence and verdict, exact
validated merge, cleanup and residual risk. A stage-aware blocked outcome never fabricates later
artifacts or discards partial evidence.
