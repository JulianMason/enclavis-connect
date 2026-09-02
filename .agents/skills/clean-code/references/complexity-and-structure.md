# Complexity and Structure

Use this reference only after the relevant owner seam is known, or while performing read-only review
of an exact `OwnerPatch`. It defines how `clean-code` consumes complexity evidence without turning a
metric into a design or acceptance authority.

## 1. Measurement authority

The repository-pinned analyzer, its pinned version, the canonical project configuration, and raw
machine-readable output are the authoritative cyclomatic-complexity evidence.

- Run the repository's existing command from its documented root. Record the exact command,
  working directory, analyzer version, configuration paths, language or parser mode, included and
  excluded paths, configured variant, threshold, exit status, stdout artifact, and stderr artifact.
- Use a machine-readable formatter already supported by the pinned analyzer. Preserve the raw
  output as an evidence artifact and identify it by path and content hash. A hand-written table may
  summarize that artifact but never replace it.
- Do not eyeball decision points, manually recount a function, translate scores between analyzers,
  or override the project result because another tool reports a different number.
- Baseline and candidate measurements are comparable only when analyzer version, configuration,
  command, scope, and language mode are identical. When the analyzer or configuration itself is
  changed, run both baseline and candidate source through the candidate measurement contract and
  state that the measurement contract changed.
- When a repository contains multiple configured language analyzers, keep their outputs separate.
  Do not normalize unrelated metrics into one cross-language score.
- If the configured analyzer cannot produce machine-readable evidence and no repository-owned
  wrapper exists, mark metric proof blocked. Do not invent a parser or install a second analyzer
  for a one-off review. A parser is justified only when repeated deterministic transformation is a
  real maintained need with an owner.

The configured ceiling is a blocking static rule. It is not evidence that behaviour is correct or
that a design is accepted.

## 2. Keep the complexity dimensions separate

| Dimension | Inspect | Evidence | Proper use |
|---|---|---|---|
| Cyclomatic | Independent control-flow paths in an analyzer unit | Repository analyzer output | Enforce the ceiling and identify branch-heavy symbols |
| Cognitive | Nesting and flow interruptions | An already configured or emitted analyzer result | Optional prioritisation tie-breaker, never another gate |
| Interaction | Collaborators, ordering, callbacks, retries, timeouts, transactions, and fallbacks | Interaction and failure-edge map | Decide whether the owner or interface is too shallow |
| State | States, transitions, invariants, concurrency, terminal states, serialization, and recovery | State, transition, recovery map and fault probes | Decide whether one explicit state owner is needed |
| Ownership | Paths able to make the same decision or mutate or recover the same state | Owner map, graph, duplicate-policy and shadow-state trace | Delete parallel paths and deepen the canonical owner |

Do not add these dimensions into a synthetic score. A function can have low cyclomatic complexity
and still be unacceptable because it coordinates many owners, hides mutable state, or duplicates a
recovery path. A high cyclomatic score can also be legitimate evidence of a concentrated owner
decision; the repair must simplify that decision without exporting it to callers.

### Cognitive complexity decision

Use cognitive complexity only when the repository already emits it, or when the same pinned
analyzer can emit it without adding a new configuration, dependency, or CI gate. Use it to
distinguish equally risky hotspots whose nesting or interrupted flow differs materially. Do not
optimize to a cognitive-complexity number, and do not introduce a second threshold.

### Coverage-derived risk decision

Do not rank cleanup hotspots by coverage percentage, covered-line count, or test count. Those
values do not identify which authority, state, concurrency, recovery, or regression guarantees are
exercised and are easy to improve without stronger evidence. Coverage may reveal an unexecuted
changed branch under `test-evidence`, but fault-model sensitivity and live behaviour remain the
relevant proof.

## 3. Required metric evidence record

Capture this data before editing and again on the candidate:

```yaml
metric_evidence:
  repository:
    root: <absolute or repository-relative root>
    baseline: <commit/tree/worktree identity>
    candidate: <commit/tree/worktree identity>
  analyzer:
    name: <configured analyzer>
    version: <pinned version>
    pin_source: <lockfile/toolchain/manifest>
    command: <exact command>
    working_directory: <exact directory>
    config_paths: [<canonical config files>]
    language_mode: <mode>
    complexity_variant: <configured variant or not_applicable>
    threshold: <configured maximum>
    included_scope: [<paths or project selectors>]
    excluded_scope: [<configured exclusions>]
  baseline_run:
    exit_status: <integer>
    raw_output: <path>
    raw_output_sha256: <sha256>
    stderr: <path or empty>
  candidate_run:
    exit_status: <integer>
    raw_output: <path>
    raw_output_sha256: <sha256>
    stderr: <path or empty>
  hotspots:
    - path: <path>
      symbol: <function/method/analyzer unit>
      before: <analyzer value>
      after: <analyzer value>
      gate_class: <violation | at_ceiling | below_ceiling>
      owner_risk: <grounded risk statement>
      production_criticality: <grounded reachability/impact statement>
      change_pressure: <grounded source or unknown>
      structural_disposition: <disposition>
```

The human-readable report must be derivable from the raw output. Preserve the exact diagnostic when
the analyzer reports only violations rather than all symbols.

## 4. Baseline measurement procedure

1. Verify the exact repository identity and that the measurement is not reading generated,
   untracked, or unrelated working-tree bytes unless those bytes are explicitly in scope.
2. Locate the repository-owned command and canonical configuration. Do not silently replace the
   command with a direct analyzer invocation that changes plugins, parser mode, file selection, or
   warning/error treatment.
3. Run the command with its machine-readable formatter. Capture the complete output and exit
   status, including a valid empty result.
4. Extract each reported path, symbol or source span, analyzer value, rule identity, and threshold.
   If the analyzer reports source spans rather than symbols, resolve the owning symbol without
   changing the reported value.
5. For a ceiling rollout, run the configured full maintained-code scope. For an owner-local repair,
   measure the touched owner and then run the full configured lint scope before completion.
6. Record measurement failures as evidence. A crash, partial file set, parse failure, unsupported
   language, or missing configuration is blocked, not a zero-complexity result.

## 5. Hotspot prioritisation

Do not sort by cyclomatic score alone. Record all dimensions and use this order:

1. **Gate class.** Current ceiling violations precede non-violations because all must be repaired
   before enforcement or a ratchet.
2. **Owner risk.** Authority, security, trust-boundary, durable-state, concurrency, and recovery
   paths precede ordinary pure computation when both require work.
3. **Production criticality.** Prefer paths exercised by required live journeys, release
   validation, invocation, persistence, or other high-impact production flows over isolated
   utilities.
4. **Grounded change pressure.** Use an exact, declared evidence source such as VCS touches over a
   stated window, named incidents, active defects, or an approved delivery plan. Record `unknown`
   when this evidence is unavailable; never infer churn from code style or file size.
5. **Distance from the ceiling.** Within equivalent risk and criticality, repair the highest
   analyzer value first and use proximity to identify likely next ratchet blockers.
6. **Deterministic tie-break.** Use path and symbol name only after the substantive dimensions tie.

Do not multiply these fields into a numeric priority score. The report must preserve why a path was
ranked.

A below-ceiling function is not an automatic cleanup target. Touch it when it is already in scope,
has grounded high-risk or high-change evidence, or blocks a reviewed ratchet. File length by itself
does not establish function complexity or a lawful extraction seam.

## 6. Establish the repair boundary before changing code

For each selected hotspot, record:

- the canonical owner and every public or owner interface that exposes the behaviour;
- the relevant live Computer Use or UAL journey, or `not_applicable`;
- input trust crossings and the precise type evidence gained there;
- domain, authority, policy, idempotency, concurrency, and recovery guarantees;
- mutable state copies and every legal transition;
- async and effect ordering, retries, fallbacks, timeouts, cleanup, and terminal behaviour;
- all callers that currently orchestrate the decision;
- current tests and the distinct fault model each one owns; and
- compatibility or independently versioned representations that cannot be merged casually.

If the canonical owner or interface cannot be selected within the bounded scope, stop. Return the
ambiguity to `code-hygiene` for the exact AIHero architecture workflow. Complexity does not grant
permission to invent a dispatcher, move ownership, or redesign the repository from inside
`clean-code`.

## 7. Select a semantic repair

Choose the smallest option that removes the cause.

### Deletion

Use deletion when a branch, state path, compatibility route, fallback, or wrapper is dead, exactly
duplicated, or superseded by the canonical path. Prove reachability and risk ownership before
deleting it. Delete its configuration and private-mechanism tests in the same cutover.

### Simplification by invariant

Strengthen or expose an existing invariant so impossible branches disappear. The invariant must be
established at its legitimate owner and represented in types, state, or construction—not assumed in
a comment. Preserve distinct authority, concurrency, and recovery checks that remain necessary.

### Canonical normalization

Normalize or decode once at the real ingress or storage boundary, return the precise value, and
delete downstream representation branches. Do not turn an internal typed value back into a generic
payload to reuse a parser.

### Declarative data

Use declarative data only when the variation is stable domain data: for example, a finite mapping
from a typed key to a typed value. Keep policy precedence, authorization, state transitions, and
failure semantics explicit in code or a typed policy owner. Reject tables of closures, booleans, or
untyped records that merely hide a branch tree.

### Deeper owner

Move a cohesive decision, invariant, serialization policy, or recovery policy into the module that
owns the state or effect. Narrow the interface so callers provide intent and do not coordinate
internal steps. This is the preferred repair when many callers repeat owner knowledge.

### Explicit state model

Use an explicit state model when the branch structure represents real states and legal
transitions. Define the states, transition inputs, rejected transitions, persisted form,
serialization fence, concurrency rule, terminal states, and recovery behaviour in one owner.
Do not create one state machine for mutation and another for restart recovery.

### Legitimate strategy

Use a strategy only when at least two current variations exist or an independently changing
variation is already required by an approved boundary. The owner selects the strategy and retains
shared invariants, policy, state, and recovery. Reject an interface with one implementation,
hypothetical plugins, or strategies that expose orchestration back to callers.

### Semantically justified extraction

Extract only a cohesive operation with a nameable contract that hides a real decision or invariant.
The caller must know less after extraction. Report the new symbol's analyzer result and the branch
lineage. A helper that receives the same broad parameter bag, mutates shared locals, or returns
control flags is branch relocation, not simplification.

Guard clauses can reduce nesting and cognitive load, but they do not automatically reduce
cyclomatic complexity. Use them when the control flow becomes easier to verify, not to claim a
metric win.

## 8. Metric-gaming rejection checks

Fail the candidate when any of these is true:

- a high-scoring function is divided into helpers while the same branch tree and caller
  orchestration remain;
- a one-use wrapper, facade, `handle*`, `process*`, or generic coordinator merely forwards
  parameters and results;
- a lookup table hides authorization, precedence, transition, retry, or recovery policy;
- a polymorphic or strategy hierarchy has one implementation or no independent change axis;
- boolean algebra, nested ternaries, callbacks, exceptions, reflection, or dynamic dispatch obscure
  decisions from the analyzer or reviewer;
- an inline disable, file exclusion, per-symbol threshold, generated-code label, baseline file, or
  grandfather list exempts maintained code;
- a file is split by line count while modules retain bidirectional calls, shared mutable state, or
  duplicated recovery;
- the old owner path remains for compatibility without an independently versioned external
  obligation and an explicit removal owner;
- tests are deleted because the new layout is awkward rather than because their risk is duplicated
  or relocated; or
- the candidate lowers one symbol while creating equal or worse unowned interaction, state, or
  ownership complexity elsewhere.

A valid repair must improve at least one structural fact: delete decisions, make impossible states
unrepresentable, normalize one representation once, narrow an interface, remove an owner crossing,
remove a mutable state copy, collapse a retry or recovery path, or make a real state model explicit.
It must not weaken another guarantee to obtain that improvement.

## 9. Remeasurement and structural explanation

Run the identical measurement contract on the candidate. Then:

1. Compare every changed original symbol and every new extracted symbol.
2. Run the full configured lint scope to detect a new violation outside the local command.
3. Account for each original decision as deleted, made impossible, normalized, moved into the
   canonical owner, represented as a real state transition, represented by a legitimate strategy,
   or merely moved.
4. Compare interface surface, caller knowledge, owner crossings, mutable state copies, async
   interactions, retries, fallbacks, terminal states, and recovery paths.
5. Re-run the baseline owner-interface probe, fault-model tests, typecheck, configured lint, and the
   parent workflow's live journey when applicable.
6. Reconcile every behaviour difference before claiming equivalence.

Use this explanation shape:

```yaml
structural_explanation:
  root_cause: <owner-local cause>
  owner_before: <decision and state ownership>
  owner_after: <decision and state ownership>
  decisions:
    deleted: [<decisions>]
    made_impossible: [<decisions>]
    merely_moved: [<must be empty or justified>]
  representation_normalization: <before -> after>
  interface_delta: <caller knowledge removed or added>
  state_copy_delta: <before -> after>
  interaction_delta: <before -> after>
  retry_recovery_delta: <before -> after>
  policy_visibility: <where policy is now explicit>
  guarantees_preserved: [<risk keys and proof>]
```

A lower function maximum with an empty structural explanation fails. So does a persuasive
structural explanation without authoritative before/after analyzer evidence when the metric is in
scope.

## 10. Ceiling rollout and ratchet procedure

A ceiling rollout changes one canonical repository configuration and its existing CI path. It does
not create a cleanup baseline system.

### Stage 1: Inventory

1. Put the proposed threshold in the canonical configuration on the rollout candidate or apply the
   exact equivalent as an ephemeral diagnostic override.
2. Run the repository-pinned analyzer over the full maintained-code scope with machine-readable
   output.
3. Preserve all violations and parse failures. This inventory grants no exemptions.
4. Rank violations using Section 5 and split delivery into owner-local repairs where practical.
   Do not create a repository-wide mechanical refactor.

### Stage 2: Repair

1. Repair every current violation at its real owner seam.
2. Keep one canonical state and policy path.
3. Re-run the full inventory after each bounded group of owner repairs.
4. Do not lower scores by exclusions, suppressions, compatibility twins, helper scattering, or
   alternate analyzer configuration.

### Stage 3: Enforce

Enable the threshold in the existing lint CI only when the full configured scope has zero current
violations. The canonical configuration is the sole threshold source. Remove any temporary
diagnostic override used for inventory.

### Stage 4: Boundary probe

Run boundary probes when introducing the rule, changing its threshold, changing file selection or
CI forwarding, changing the analyzer version, or when threshold inclusivity is uncertain.

1. Use two temporary fixtures inside the configured analyzed scope.
2. Machine-certify one fixture at `T - 1` and one at `T + 1`.
3. If the analyzer emits all symbol scores, retain that raw output.
4. If it emits only violations, calibrate the fixtures with an ephemeral analyzer threshold or
   analyzer API so the same pinned analyzer reports their values. Preserve that calibration
   output. Do not rely on a handwritten count.
5. Run the canonical local command at threshold `T`: `T - 1` must pass and `T + 1` must fail with
   the expected complexity rule.
6. Run the CI-equivalent command and obtain the same result.
7. Add an exact-`T` probe only when the rule's inclusive/exclusive boundary remains ambiguous.
8. Delete the temporary fixtures and ephemeral calibration configuration after capturing evidence,
   unless the repository explicitly owns permanent configuration-contract fixtures.

If the probe values cannot be machine-certified, record `blocked`; do not claim the configuration
boundary is proven.

### Stage 5: Ratchet

1. Generate a fresh full-scope inventory at the proposed next threshold.
2. Ratchet only when no maintained symbol violates it and the candidate does not require mechanical
   splitting.
3. Update the one canonical threshold, rerun warranted boundary probes, and let existing CI enforce
   it.
4. Never retain a permanent old-code baseline, per-file threshold, suppression, or exempt-symbol
   list.

## 11. Conditional guidance for Enclavis Connect and Oxlint

For Enclavis Connect:

- Use the repository-pinned Oxlint version, existing lint script, canonical Oxlint configuration,
  and configured complexity variant. Do not add ESLint, another complexity analyzer, or another
  rule file.
- Preserve the ordinary CI lint command. For evidence capture, use the same command and scope with
  Oxlint's machine-readable JSON formatter, using the repository's actual argument-forwarding
  syntax. Record the exact invocation and retain the complete JSON output.
- The reviewed rollout target is a global maintained-code maximum of `80`, followed by explicit
  ratchets. `80` is a Connect repository decision, not a universal threshold.

Reproduce the supplied baseline with the pinned analyzer before editing:

| Path | Supplied value | Initial disposition |
|---|---:|---|
| `scripts/validate-live-proof.mjs` | 422 | Current violation; repair at the proof-validation owner seam |
| `packages/connect/src/packages/local-owner.ts` | 219 | Current violation; repair at the Packages owner seam |
| `packages/connect/src/internal/control/package-commands.ts` | 117 | Current violation; simplify transport-neutral package command decisions without hiding transport ownership |
| `packages/connect/src/internal/agents/mcp-resource.ts` | 83 | Current violation; repair the real MCP resource owner seam |
| `packages/connect/src/internal/agents/model-endpoint.ts` | 76 | Below 80; track by risk and change pressure, not an automatic split |
| `packages/connect/src/agent-access/local-owner.ts` | 70 | Below 80; track owner/state complexity independently, not an automatic split |

Repair every analyzer-confirmed value above `80` before enforcing the global ceiling. A score of
`76` or `70` does not require work merely because it is close.

When the `80` configuration boundary needs proof, machine-certify `79` and `81` fixtures, prove
`79` passes and `81` fails through the same local and CI-equivalent path, then delete the probes.

Ratchet below `80` only after a fresh global inventory, owner-seam repairs, and a reviewed canonical
configuration change. Do not retain a list of the original hotspots as exemptions.

## 12. Read-only package-review interpretation

In package-review mode, metric evidence can support only these outcomes:

- `pass`: the touched owner scope has no clean-code defect, no configured complexity violation, no
  metric gaming, and sufficient evidence for the diagnostic; acceptance remains unadjudicated.
- `fail`: an owner-local semantic defect, configured violation, branch relocation, suppression, or
  unowned state/recovery path requires repair.
- `blocked`: the exact identities, raw analyzer evidence, canonical configuration, owner boundary,
  baseline probe, or required source bytes are unavailable or inconsistent.

Do not edit the patch, configure a new tool, run a delivery loop, or convert the metric result into
QA, Audit, Browser QA, Acceptance Review, or merge authority.
