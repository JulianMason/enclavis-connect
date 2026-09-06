---
name: acceptance-review
description: "Read-only Enclavis adjudication with two explicit levels: static owner-package eligibility and fresh live-slice acceptance over Browser QA evidence. Use after an exact OwnerPatch or LiveEvidence exists; never drive journeys, edit the candidate, or create package/runtime identity."
---

# Acceptance Review

Adjudicate one exact artifact under `$autonomous-loop`. This skill does not run the browser, UAL,
patch, Git checkpoint, integration, or merge. It returns `package_verdict` or `live_verdict` from
the process contract in `../autonomous-loop/references/delivery-contracts.md`.

## Package Review

Consume the resolved WriterPacket and OwnerPatch plus content-addressed QA, Audit, Clean Code and
configured anti-slop reports, and the minimum contract-safety diagnostics frozen for the touched
risk. For non-trivial runtime, chat,
mission, tool, provider, artifact or sandbox work, also require the frozen slice contract and the
content-addressed report from the canonical aggregate `pnpm run guard` (the repository-configured
architecture guard command from `package.json`: `node scripts/architecture-guard.mjs &&
node scripts/lightweight-guard.mjs && node scripts/source-scan.mjs`), using each command's tracked
repository scope. Preserve the exact
command, scope, exit status and output. Because the tracked `&&` expansion short-circuits, run each
configured constituent skipped by the aggregate separately with its tracked scope as diagnostic
evidence so all findings remain visible. Separate constituent success is diagnostic only and never
aggregate success. A proved inability to run the configured command is a package block, never a silent
omission. Adjudicate only findings attributable to the exact OwnerPatch; retain unrelated global
findings for their existing owners and final integration gates, and never label a non-zero global scan
as green. Review only:

1. authority and changed/deleted path containment
2. root cause and adjacent cases
3. frozen contract and architecture conformance
4. same-cutover deletion of the losing path
5. Decision Note and reconstruction assurance required by the packet
6. trusted type lineage, interface depth, same-cutover dead-code deletion and risk-owned test
   disposition
7. passing clean-code report; configured passing anti-slop report, or a typed `not_applicable`
   report plus exact non-applicability reason
8. simplicity, replayability and integration readiness

Do not require Browser QA, runtime binding or live evidence here. Those cannot exist before an
accepted package is assembled into an IntegrationBundle. Package `accept` means only eligible for
the Worktree checkpoint and Patch Harvest; it never accepts product behaviour.

Emit a content-addressed `package_verdict` referencing the exact OwnerPatch and the QA, Audit,
Clean Code and anti-slop report refs used to adjudicate it. OwnerPatch never cites reports that can
only be produced after it.
Missing internal
evidence yields `revise | reject | escalate`; `block` is reserved for a proved external dependency
and carries immutable blocker evidence.

## Live-Slice Review

Use a fresh, context-minimized reviewer after Browser QA returns LiveEvidence for one exact
IntegrationBundle and RuntimeBinding. Give it only:

- frozen journey and equivalence assertions
- resolved bundle, runtime binding and LiveEvidence
- permitted evidence locators and test identities
- exact external blockers, if any

Do not provide implementer reasoning or a completion claim. The reviewer reads Browser QA's raw
Computer Use, ProductControl/UAL, negative/recovery and runtime observations; it does not rerun
those journeys. Check that:

1. every evidence ref resolves and belongs to the same bundle/runtime/spec lineage
2. Computer Use and UAL used the public surfaces on isolated subjects
3. authority, transition, terminal class, visible outcome, settlement and evidence satisfy the
   pre-authored equivalence assertions
4. applicable denial, revocation, recovery, concurrency, privacy and cleanup outcomes are present
5. no mock, direct database write, private route or replacement server substituted for the product

Only `live_verdict.verdict=accept` over `live_evidence.result=pass` accepts product behaviour.
Preserve partial evidence on failure/block. An executable change invalidates bundle preflight,
runtime binding and LiveEvidence. An acceptance-spec change invalidates LiveEvidence. An
evidence-only change reruns evidence validation without changing the observed product result.

When the validated routing decision selects the `major_reviewer` slot on `chatgpt_browser`, the
supervisor carries this exact bounded review packet into one fresh Pro conversation and captures
the complete response as evidence. Apply the same criteria and output contract. The browser chat
cannot inspect undeclared paths, drive Browser QA, call UAL or patch the candidate; an unbound prose
answer is not a verdict.

## Review Matrix

For a changed conditional, record the minimum matrix needed to adjudicate it:

| Case | Expected result | Evidence |
|---|---|---|
| reproduced original | fixed at owner seam | diagnostic/live ref |
| explicit valid state | preserved | diagnostic/live ref |
| missing/malformed state | safe denial or recovery | diagnostic/live ref |
| adjacent authority/path | no regression | diagnostic/live ref |

## Verdicts

Return exactly one:

- `accept`: exact package is integration-eligible, or exact live evidence accepts the product.
- `revise`: approach is viable but bounded corrections remain.
- `reject`: wrong, broad, unsafe, or unverifiable.
- `escalate`: risk or repeated assumption failure needs stronger investigation.
- `block`: a named external dependency prevents the review.

Every non-accept verdict names tight findings, required correction, evidence and routing action.
The reviewer never edits the candidate.

## Output

Emit the validated artifact, plus a concise human rendering:

```text
Verdict: accept|revise|reject|escalate|block
Level: package|live_slice
Artifact reviewed:
Identity/digests:
Findings and matrix:
Evidence refs:
Required next action:
Residual risk:
Trace event:
```

Append a review fact to the trace. Never advance delivery state, `.phase`, or close the trace.
