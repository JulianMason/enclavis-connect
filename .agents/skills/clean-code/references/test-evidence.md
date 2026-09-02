# Behaviour and Test Evidence

## Before/after evidence gate

Before editing, record the exact baseline identity (commit/worktree and relevant dirty state) and a
small behaviour/risk matrix:

| Key | Production interface | Given / when | Observable outcome | Why it matters | Proof |
| --- | --- | --- | --- | --- | --- |
| `B-*` | public or owner interface | representative valid state/input | return, error, durable effect/event, or user-visible result | behaviour to preserve | exact command/scenario |
| `R-*` | owner of the guarantee | malformed input, invalid transition, deny, conflict, replay, or regression | safe failure or recovery | distinct practical fault model | exact focused test |

Run the smallest stable probes on the baseline before modifying production code or deleting tests.
The same probe set must run on the candidate. If the internal interface changes, compare through the
nearest unchanged caller-visible interface. Reconcile every difference as an approved behaviour
change or a regression; a cleanup must not silently redefine the contract.

A baseline test is characterization evidence, not product authority. Do not preserve a known bug,
undocumented quirk, nondeterministic ordering, timestamp, generated identifier, or private shape
merely because the old output contained it. A red or flaky baseline cannot establish equivalence;
stabilize the probe or replace it while retaining its risk.

When no meaningful probe exists, add a focused public/owner-interface characterization test before
cleanup. A new or replacement test must demonstrate sensitivity by failing against the reproduced
fault, the pre-fix state, or one bounded temporary fault injection before it is trusted.

## Redundant versus retained tests

A test is redundant only when at least one of these is true:

1. another retained test covers the same precondition/equivalence class, observable outcome, and
   fault model through an equally or more representative production interface;
2. it asserts only a removed private helper, parser invocation, wrapper call count, mock
   interaction, intermediate dictionary/DTO, or other mechanism with no independent contract; or
3. it is relocated to the actual ingress/domain/effect owner and the replacement preserves its
   risk key and error/outcome assertion.

Tests are not redundant merely because they execute the same lines, have similar inputs, are
lower-level, are slow/flaky, or pass today. The same payload at two real trust crossings can require
two wiring/error-mapping tests. A decoder's focused malformed-input equivalence classes and one
integration test proving the adapter invokes that decoder protect different risks; keep both
without repeating the whole malformed matrix at integration level. Checks that independently block
different failure trajectories are not redundant merely because both produce the same denial or
recovery outcome.

Retain the smallest focused coverage needed for each affected practical risk:

- every real untrusted ingress: representative valid decoding plus malformed/limit/version cases
  appropriate to that interface;
- domain state transitions and impossible-state prevention;
- current authorization/policy denial and effect-time checks;
- idempotency, concurrency, replay, atomicity, recovery, persistence, migration, and external
  protocol compatibility when affected;
- the smallest credible combined/degraded failure involving state or interaction edges changed by
  the cleanup; do not attempt the full combinatorial state space;
- a reproduced regression;
- one representative caller-to-observable-outcome path proving the owner is wired; and
- a compile-time/type test when refusal of raw input is an intentional public or owner contract.

Line/branch coverage percentage and a green happy path do not prove that these risks remain owned.
Likewise, a live product journey does not replace deterministic decoder, authorization, parser
limit, migration, replay, or concurrency checks that it cannot exhaustively exercise.

## Mandatory disposition ledger

Before deleting any test, assign its risk keys and one disposition:

| Disposition | Required evidence |
| --- | --- |
| `kept` | distinct risk key and passing candidate receipt |
| `moved` | old test, new owner-interface test, same risk key, and replacement sensitivity evidence |
| `consolidated` | retained test id plus proof that precondition, outcome, and fault model are equivalent |
| `removed` | explicit statement that it asserted only a deleted private mechanism and owned no distinct risk |

Every `B-*` and `R-*` key must map to at least one final test/probe. Never delete an inconvenient
failure to make the suite green, delete a compatibility/version test without an approved support
decision, or let broad mock suites keep a shallow module alive after real behaviour is proved at its
owner interface.

## Performance claims

When performance motivated cleanup, run baseline and candidate against the same representative
corpus, environment, warm-up, and sampling method. Report parse/serialization invocations and the
relevant timing/allocation statistic. Treat noisy results as inconclusive; code deletion alone is
not proof of a speedup.

## Sources

- Tests should exercise public interfaces, state, and behaviours rather than methods and private
  interactions; tests that must change during a pure refactor are often at the wrong abstraction
  level. [Software Engineering at Google: Unit Testing](https://abseil.io/resources/swe-book/html/ch12.html)
- Larger/public-interface and differential tests add fidelity that narrow mocked tests cannot, but
  their scenarios still have coverage and noise limits.
  [Software Engineering at Google: Larger Testing](https://abseil.io/resources/swe-book/html/ch14.html)
- When a deep module replaces shallow modules, test through the new interface and remove tests of
  displaced internals rather than layering both suites.
  [Codebase-design deepening guidance](https://github.com/mattpocock/skills/blob/main/skills/engineering/codebase-design/DEEPENING.md)
