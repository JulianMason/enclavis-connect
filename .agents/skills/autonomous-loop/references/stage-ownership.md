# Autonomous delivery stage ownership

The autonomous loop is the only delivery state-transition owner. Repository `AGENTS.md`, aliases
and child skills route into it; they do not create another plan, phase, acceptance or closeout
state machine. `tasks/todo.md` is a human projection and the trace is append-only evidence.

| Stage | Sole owner | Produces | Cannot own |
|---|---|---|---|
| reproducible-baseline admission, execution graph and progression | autonomous-loop | tracked baseline evidence, traced graph and transitions | Git commits, owner implementation |
| architecture/plan conformance | audit | content-addressed AuditReport | fixes, live driving, verdict |
| Git/worktree mechanics | worktree | lane/checkpoint/apply/merge facts | eligibility, candidate identity, phase, closeout |
| worker selection | model-router | RoutingDecision | scope, verdict |
| owner implementation | build or repair-loop | OwnerPatch | checkpoint, integration, acceptance |
| correctness/security diagnostics | qa | content-addressed QAReport | patching, architecture verdict, acceptance |
| type-lineage and deletion hygiene | clean-code | content-addressed CleanCodeReport | patching, package verdict, acceptance |
| configured anti-slop diagnostic | autonomous-loop | content-addressed AntiSlopReport | installation, patching, acceptance |
| package/live adjudication | acceptance-review | PackageVerdict or LiveVerdict | journey driving, candidate edits |
| artifact identity and composition | patch-harvest | PackageCandidate, CandidateManifest, IntegrationBundle | unowned fixes, product verdict |
| runtime launch/binding | environment-bootstrap or production launcher | RuntimeBinding | product verdict |
| live journey driving | browser-qa | LiveEvidence | acceptance verdict |
| merge mechanics | worktree | MergeResult inputs | merge authorization, delivery closeout |
| outcome and trace close | autonomous-loop | DeliveryOutcome | canonical product CompletionProof |

## Canonical graph

```text
ExecutionGraph -> RoutingDecision -> WriterPacket -> OwnerPatch -> PackageVerdict -> PackageCandidate
PackageCandidate[] -> CandidateManifest -> IntegrationBundle -> RuntimeBinding
IntegrationBundle + RuntimeBinding -> LiveEvidence -> LiveVerdict
IntegrationBundle + LiveVerdict -> MergeResult -> DeliveryOutcome
```

An early or external block emits DeliveryOutcome at the reached stage with only resolved
predecessors and immutable blocker evidence. It never fabricates a later artifact.

## Review separation

- QA diagnoses bounded correctness and security risks.
- Audit diagnoses plan, ownership and architecture conformance.
- Clean Code diagnoses lost type evidence, shallow/dead code and unsafe test deletion on the exact
  OwnerPatch; configured anti-slop is the parallel mechanical diagnostic.
- Browser QA drives the two public live adapters and records observations.
- Acceptance Review is read-only adjudication of an exact OwnerPatch or LiveEvidence.
- Only the supervisor advances state after consuming those facts.

## Deletion test

- Removing the supervisor would scatter dependency/candidate progression and closeout.
- Removing graph validation would scatter lineage and digest comparison into every child.
- Removing Worktree would remove real Git isolation mechanics; removing Patch Harvest would remove
  deterministic candidate identity. They do not share policy.
- Removing either Computer Use or ProductControl/UAL removes a real live driver. Removing live
  driving from Audit or Acceptance Review loses nothing, so it must remain deleted there.
