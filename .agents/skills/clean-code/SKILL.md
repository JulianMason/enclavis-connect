---
name: clean-code
description: Repair bounded owner-local semantic and structural complexity while preserving typed trust evidence, canonical state, failure transparency, recovery ownership, and observable behaviour. Use when a known owner path loses type evidence, repeats validation, silently degrades through fallbacks, exports a shallow interface, carries avoidable interaction or state complexity, or is flagged by the repository-configured complexity analyzer. Do not use for broad architecture discovery, lint installation, delivery supervision, security acceptance, QA, or product acceptance.
---

# Clean Code

Repair the smallest known owner seam that causes the waste or complexity. Delete the losing path,
deepen the owner, and preserve the guarantees that matter at real interfaces. Do not make code look
smaller by moving decisions, widening types, hiding policy, or creating another state path.

## Boundary and authority

`clean-code` owns owner-local semantic diagnosis, repair, and before/after cleanup evidence after
the relevant owner seam is known.

`$code-hygiene` owns broad structural ambiguity. When the real owner, interface, or source of truth
cannot be selected inside the bounded scope, return the ambiguity to `$code-hygiene`; it runs the
exact AIHero improve-codebase-architecture workflow, selects the seam, then re-enters
`$clean-code` for repair and configured anti-slop verification.

`$install-anti-slop` owns one-time lint or analyzer installation. Consume the repository's pinned
tooling and canonical configuration; do not create a second rule file, threshold, or linter.

`$autonomous-loop` is the sole delivery supervisor. This skill does not create a loop, delivery
state, merge decision, or acceptance decision.

`$build` owns the canonical construction discipline in
[minimum-implementation.md](../build/references/minimum-implementation.md). Read it before changing
code in bounded repair mode and use it independently when diagnosing an immutable OwnerPatch. Do
not copy its ladder here or turn it into another callable skill, mode, report, or review stage.

QA, Audit, Browser QA, and Acceptance Review remain separate authorities. Static analysis,
tests, and lower complexity can block a candidate; they never accept product behaviour.
User-visible behaviour is accepted only by the relevant live Computer Use or UAL journey.

## Non-negotiable rules

1. **Decode at real trust crossings.** Network, file, environment, queue, plugin, foreign-process,
   and raw storage representations not already decoded by a trusted typed adapter enter as
   untrusted. Decode at that ingress owner and return the precise owner type needed inward.
2. **Preserve established proof.** Consumers must use the decoder or constructor result. Fail flows
   that validate raw input and continue forwarding it, or widen a trusted value into `unknown`,
   `object`, `Record<string, unknown>`, a generic payload, or JSON only to reconstruct it later.
3. **Do not re-decode ordinary internal calls.** A new serialization, independently versioned
   representation, foreign callback, uncontrolled mutation, or raw-storage read creates a new
   decode obligation. An ordinary typed function call does not.
4. **Keep guarantees distinct.** Representation decoding does not replace domain invariants,
   current authority or policy, idempotency, concurrency, recovery, or a reproduced regression.
   Preserve each guarantee at its legitimate owner.
5. **Use types that carry a real invariant.** A type name, cast, or brand is not proof. When the
   language cannot express the invariant structurally, keep construction behind the owner with an
   opaque or branded value issued by a real validating constructor.
6. **Keep one canonical owner and state path.** Delete shadow copies, compatibility twins,
   alternate retries, fallback owners, and parallel recovery branches. Make required ordering,
   lifecycle, terminal-state, serialization, and recovery semantics explicit at the owner
   interface.
7. **Forbid silent degradation.** Fail empty or broad catch-and-continue blocks, log-and-continue
   after a required effect fails, ignored promises/results, default-success returns after partial
   work, and substitution of null, empty collections, stale cache, fixtures, alternate providers,
   models, routes, files, implementations, or weaker behavior for an error. A fallback is lawful
   only when the product contract names it, the effect owner governs it, its trigger and result are
   typed as distinct observable states, it cannot weaken authority or guarantees, it has explicit
   idempotency/terminal/recovery semantics, and the user-facing surface plus canonical ledger or
   diagnostics reveal that it occurred. Otherwise delete the fallback and return the real failure.
8. **Demand depth and a small interface.** Fail pass-through modules, parser-option plumbing,
   broad parameter bags, generic coordinators, and interfaces that force callers to understand the
   implementation. An abstraction must hide a cohesive decision, invariant, state machine, or
   justified variation.
9. **Treat measured complexity as evidence, not the objective.** The repository-pinned analyzer,
   canonical configuration, and raw machine-readable output are authoritative for cyclomatic
   complexity. Never substitute manual counts when they disagree. A lower number is not a repair
   unless the owner, state, interactions, or policy are genuinely simpler.
10. **Reject semantic and metric evasion.** Fail chained casts, reflective predicates, cosmetic
   wrappers, branch relocation into helpers, one-use facades, policy-hiding lookup tables,
   polymorphism with one implementation, generic dispatchers that own no invariant, inline
   suppressions, per-file exceptions, grandfather baselines, and mechanical file or function
   splits. If canonical lint rejects a legitimate decoder or constructor, report the exact rule
   conflict and propose one bounded correction at the canonical configuration; do not cast, wrap,
   disable, or duplicate the rule.
11. **Prove behaviour and practical risks before and after.** Compilation alone, a green mock
    suite, line coverage, test count, or a lower complexity score is not behavioural equivalence.
12. **Delete tests by risk, not count.** A removed test must be an exact duplicate, assert only a
    deleted private mechanism, or move to a more truthful owner interface. No distinct ingress,
    domain, authority or policy, concurrency, recovery, or reproduced-regression risk may become
    unowned.
13. **Do not automate a one-off cleanup.** Create a script only when a repeated deterministic
    transformation genuinely requires one and the script has a clear owner, validation, and
    removal or maintenance policy.

## Conditional references

Read only the references required by the path:

- Read [references/trust-line.md](references/trust-line.md) when deciding whether a check is
  representation decoding, a domain invariant, an authority or policy check, an independent
  defense, or redundancy.
- Read [references/interaction-complexity.md](references/interaction-complexity.md) when the path
  contains mutable state, async handoffs, transactions, retries, fallbacks, timeouts, cleanup, or
  recovery.
- Read [references/test-evidence.md](references/test-evidence.md) before changing tests or claiming
  baseline/candidate equivalence.
- Read
  [references/complexity-and-structure.md](references/complexity-and-structure.md) when complexity
  is measured, a function is near or above a configured ceiling, a ceiling is introduced or
  ratcheted, analyzer configuration is changed, or package review must include metric evidence.

## Procedure

1. **Freeze scope and identity.** Record the exact baseline and candidate identity, bounded paths,
   public or owner interface, externally observable behaviour, and practical fault models. Do not
   widen an owner-local cleanup into a repository survey.
2. **Establish the owner interface and live behaviour before editing.**
   - Run the smallest stable public or owner-interface probe on the baseline.
   - For a user-visible slice, identify the exact live Computer Use or UAL journey and capture its
     baseline when the parent workflow can execute it.
   - If no meaningful probe exists, add one focused characterization test at the legitimate
     interface before deleting code.
   - If the required live journey cannot run, record that acceptance is blocked; do not replace it
     with static evidence.
3. **Trace trust, ownership, state, and interactions.**
   - Follow each relevant value from its first untrusted representation through decoding,
     construction, owner types, transformations, serialization, foreign callbacks, storage reads,
     and consumers. Mark where proof is gained, discarded, or legitimately reset.
   - Map every owner or copy of mutable state, policy decision, ordering dependency, async handoff,
     transaction boundary, retry, fallback, timeout, terminal state, cleanup, and recovery edge
     touched by the change.
   - Trace every failure from origin to caller-visible outcome. Record swallowed exceptions,
     ignored promises/results, log-only handling, default substitution, partial-success reporting,
     stale-cache use and provider/model/route/file/implementation changes. Absence of an explicit
     outcome is itself a finding; logs alone do not make a required failure observable.
4. **Measure only when applicable.**
   - Run the exact repository-pinned analyzer command from the documented root against the
     baseline.
   - Capture analyzer identity and version, canonical configuration, scope, configured ceiling,
     exit status, and raw machine-readable output.
   - Rank hotspots by current ceiling violation, authority/security/state/recovery risk,
     production criticality, grounded change frequency, and proximity to the ceiling. Mark
     unavailable change evidence as unknown; never guess it.
   - Do not install another analyzer, invent a universal threshold, or rank by score alone.
5. **Classify checks, fallbacks, and tests.** Assign every affected fallback a named trigger,
   owner, typed outcome, authority effect, user/ledger visibility, terminal state and recovery
   proof—or delete it. Assign every affected check and test to representation decoding, domain
   invariant, authority or policy, independent defense, concurrency, recovery, reproduced
   regression, another explicit practical fault model, or redundancy. Similar code, shared line
   coverage, and the same safe outcome do not establish redundancy.
6. **Select the smallest semantic repair.** Choose the root-cause match:
   - deletion of a dead, duplicate, or superseded path;
   - simplification after a stronger invariant makes branches impossible;
   - one canonical normalization at a real boundary;
   - declarative data when the variation is genuinely data and policy remains typed and visible;
   - a deeper owner with a smaller interface;
   - a legitimate strategy for multiple current variations with an independent change axis;
   - an explicit state model for real states and transitions; or
   - extraction of a cohesive operation with its own semantic contract.

   Reject the proposal if it merely moves branches, preserves caller orchestration, hides policy
   in data, introduces a one-implementation strategy, or creates a coordinator with no owned
   invariant. Apply the canonical minimum-implementation ladder before introducing any new helper,
   module, interface, state holder, dependency, fallback, compatibility path, or test seam. A
   repair must minimize the implementation without minimizing the accepted behaviour or its named
   guarantees.
7. **Repair the canonical owner.**
   - Return the precise decoded or constructed type downstream code needs.
   - Change consumers to accept that type and delete later parses, guards, casts, clones, and JSON
     round-trips.
   - Use discriminated unions for genuine domain variants and exhaust them where the variants
     matter.
   - Collapse shadow state, duplicate policy, and parallel recovery into the canonical owner.
   - Replace swallowed errors, catch-and-default branches and false-success outcomes with one
     precise typed failure or an explicitly declared degraded result at the effect owner. Preserve
     the original cause for diagnostics without exposing secrets, and make required failures
     visible through the public/owner interface and canonical evidence path.
   - Keep transport-specific authentication, sessions, timeouts, grants, tickets, and lifecycle
     behaviour at their legitimate ingress or host owner; consolidate only the transport-neutral
     domain decision.
   - Delete obsolete wrappers, compatibility paths, configuration, and tests in the same cutover.
8. **Preserve risk evidence.** Consolidate tests only after every affected risk key maps to one
   retained or replacement test at its closest production interface. Prove each new or replacement
   test is sensitive to the fault. For changed stateful interactions, exercise the smallest
   credible combined or degraded failure path, not only isolated faults.
9. **Remeasure and inspect structure.**
   - Run the same analyzer, version, configuration, command, and scope on the candidate.
   - Preserve raw candidate output and compare every changed or newly extracted symbol.
   - State which decisions, representations, owner crossings, state copies, interactions, and
     recovery paths were deleted or made explicit. Account for every branch moved to a new symbol.
   - Fail the cleanup when only the number improved or when interface, interaction, state, or
     ownership complexity increased without a justified trade.
10. **Re-run behavioural and static proof.** Repeat the exact baseline probes on the candidate,
    then run every retained fault-model test, typecheck, and configured lint. Reconcile every
    observable difference. The parent workflow runs the relevant live journey and the separate
    authorities adjudicate QA, security, browser behaviour, and acceptance.
11. **Verify performance claims empirically.** When performance motivated the cleanup, compare the
    same representative corpus and environment before and after. Report parse or serialization
    counts, timing, allocation, or I/O evidence as appropriate. Do not claim a speedup from code
    inspection.

## Ceiling rollout and ratcheting

Use one canonical repository threshold and no permanent exceptions.

1. Produce a machine-readable global inventory under the proposed canonical threshold.
2. Repair every current violation at its real owner seam; do not make the gate green with
   suppressions, baselines, excluded files, or mechanical extraction.
3. Enforce the threshold in the existing lint CI only after the configured scope has no current
   violation.
4. When rule wiring, threshold inclusivity, analyzed scope, CI forwarding, or an analyzer upgrade
   needs verification, run analyzer-certified `threshold - 1` and `threshold + 1` boundary probes
   through the same local and CI-equivalent command. The lower probe must pass and the upper probe
   must fail for the expected rule. Delete temporary probes after evidence capture.
5. Ratchet downward only when a fresh global inventory has no violation above the proposed next
   threshold and the change does not force metric-driven splits. Update the one canonical
   configuration and repeat the boundary probe when warranted.

A baseline inventory is evidence, not a waiver. Never retain a list of exempt functions.

## Scope and stop conditions

Prefer the smallest owner-local cut that deletes the cause. Stop and return a bounded design
question to `$code-hygiene` when repair would select or move ownership across architectural domains,
create or remove a public module, choose between competing state paths, or require a broad
interface redesign. Do not start a parallel architecture workflow inside this skill.

Stop for an explicit owner decision when deletion would change public compatibility, weaken a
security or policy guarantee, merge independently versioned representations, or change durable
state or recovery semantics. Treat a red or flaky baseline as insufficient equivalence evidence:
reproduce or replace the probe without discarding its risk. If the repository lacks the required
analyzer or canonical configuration, do not add an ad hoc setup here; route one-time installation
to `$install-anti-slop`.

## Autonomous package-review mode

When `$autonomous-loop` supplies an exact `OwnerPatch`, act as a read-only diagnostic. Do not edit
the candidate, create delivery state, supervise another loop, or adjudicate package acceptance.
Inspect only the touched owner paths and directly coupled seams for lost type evidence, repeated
decoding, shallow abstractions, duplicate policy, unowned state or recovery, silent degradation,
unowned or invisible fallbacks, metric gaming, and code or tests that should have been deleted in
the same cutover. Independently test whether each net-new construct is necessary, an existing owner
or mechanism was overlooked, a standard-library/native-platform/admitted-dependency capability was
needlessly reimplemented, repeated caller edits conceal one owner defect, a new dependency or
abstraction earns its lifecycle, or shorter code would sacrifice a required guarantee. Do not trust
the writer's minimality rationale and do not add a `minimum_solution`, `ponytail`, score, or other
top-level report field; express violations through the existing owner, structure, fallback,
deletion, risk, and evidence findings.

Return exactly one structured record:

```yaml
clean_code_report:
  owner_patch:
    id: <exact OwnerPatch identity>
    baseline: <exact baseline identity>
    candidate: <exact candidate identity>
    paths: [<inspected paths>]
  owner_interfaces: [<public or owner interfaces inspected>]
  trust_lineage: [<ingress -> decoder/constructor -> owner type -> consumers>]
  state_and_recovery_edges: [<owned state, ordering, concurrency, retry, recovery changes>]
  failure_transparency:
    swallowed_or_ignored_failures: [<path/symbol and hidden failure>]
    fallbacks:
      - trigger: <exact trigger>
        owner: <effect owner>
        outcome: <typed observable outcome or missing>
        authority_effect: <none | narrowed | changed | unknown>
        user_visibility: <surface/evidence locator or missing>
        terminal_and_recovery: <explicit semantics or missing>
        disposition: <kept | made_explicit | deleted | fail>
    false_success_paths: [<partial or failed work reported as success>]
  metric_evidence:
    applicable: <true | false>
    analyzer: <name or null>
    version: <pinned version or null>
    config: [<canonical config paths>]
    command: <exact command or null>
    threshold: <configured value or null>
    raw_baseline: <artifact path/hash or null>
    raw_candidate: <artifact path/hash or null>
    boundary_probe: <not_warranted | passed | failed | blocked>
    hotspots:
      - symbol: <symbol>
        path: <path>
        before: <analyzer value>
        after: <analyzer value>
        risk_basis: <grounded priority evidence>
        structural_disposition: <deleted | simplified | normalized | owner_deepened |
          state_modelled | strategy | extracted_with_contract | merely_moved>
  risk_dispositions:
    - risk_key: <stable risk name>
      disposition: <kept | moved | consolidated | removed>
      proof: <retained or replacement evidence>
  findings: [<owner-local findings>]
  required_owner_fixes: [<smallest owner repairs>]
  static_checks: [<observed typecheck/lint/test evidence; never acceptance>]
  live_acceptance:
    required_journey: <journey identity or not_applicable>
    status: not_adjudicated
  status: <pass | fail | blocked>
```

`pass` means no owner-local clean-code defect was found in the inspected scope. It does not mean
the package or product is accepted. `fail` means an owner-local repair is required. `blocked` means
the identity, baseline, analyzer evidence, owner seam, or behavioural proof is insufficient to
decide. Under `$autonomous-loop`, the owner lane applies required fixes through the existing
`$build` or `$repair-loop` lane. Acceptance Review consumes this report alongside QA, Audit,
Browser QA, and configured anti-slop evidence.

## Completion proof

Report:

- exact baseline and candidate identity, bounded paths, owner interface, and before/after probes;
- the relevant live journey and its status when behaviour is user-visible, without claiming its
  authority;
- ingress owner, decoder or constructor, and precise type carried inward;
- checks retained with their distinct guarantees and redundant work deleted;
- owner, state, interaction, ordering, concurrency, and recovery edges before and after;
- every swallowed/ignored failure, fallback and partial-success path, including its trigger, owner,
  typed outcome, authority effect, user/ledger visibility, terminal/recovery semantics and final
  disposition;
- every changed test as `kept | moved | consolidated | removed`, its risk key, and retained or
  replacement proof;
- when metrics apply, analyzer/version/config/command, raw before/after output, threshold, hotspot
  ranking basis, symbol lineage, and any boundary-probe evidence;
- why the candidate is structurally simpler, including decisions deleted rather than merely moved;
- exact typecheck, configured lint, fault-model tests, and empirical performance evidence when
  claimed; and
- unresolved compatibility, security, policy, ownership, baseline, or live-journey blockers.

Completion cannot be satisfied by lower complexity, fewer lines, more tests, or green static checks
alone. This skill establishes cleanup evidence only; it does not replace delivery supervision,
QA, Audit, Browser QA, live product proof, Acceptance Review, or merge authority.
