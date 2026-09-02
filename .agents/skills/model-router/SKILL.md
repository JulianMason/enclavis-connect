---
name: model-router
description: Deterministically select current available models and agent engines for Enclavis owner-lane implementation, research, repair, critique, and fresh acceptance review based on capability, context, risk, tool access, independence, cost, and live-proof requirements. Use before delegation or when a worker must be escalated; never rely on a stale hard-coded model catalogue.
---

# Model Router

Use this under `$autonomous-loop` before delegating work. The supervisor remains accountable for
scope, authority ownership, evidence, live acceptance, and merge readiness.

## Discover Current Candidates

When invoked by `$autonomous-loop`, first consume its resolved `ModelAllocationProfileV1` evidence
and requested slot. The slot is a user preference input, not routing policy. Validate its digest,
model, reasoning posture, latency preference, execution surface, context policy and unavailable
posture before candidate selection.

Resolve the models and engines actually callable in the active environment. Use configured model
catalogues or tool discovery rather than remembered names, benchmark headlines, or documentation
that may have changed.

For every candidate, record only facts needed for routing:

- availability and authentication state
- context and output limits when known
- tool, shell, filesystem, browser, image, and structured-output capabilities
- reasoning/coding strengths demonstrated in this repository
- latency and cost class
- privacy/egress posture
- writable or read-only role eligibility
- whether it is independent from the implementer being reviewed

If availability cannot be proven, omit the candidate. Honour an explicit user model choice unless
it cannot perform the required role or would violate policy.

## Role Requirements

| Role | Required profile |
|---|---|
| Supervisor | Highest suitable reasoning, long context, reliable tool use, architecture judgment |
| Architecture owner | Strong systems reasoning and ability to trace current code/contracts |
| Failure investigator | Strongest eligible senior reasoning, long-context tracing, web/source research, and read-only access |
| Owner-lane implementer | Sustained coding, exact file control, diagnostics, and bounded tool use |
| Focused repairer | Fast reproduction, narrow patch discipline, relevant stack capability |
| Read-only researcher | Broad context/search with writes disabled |
| Advisory verifier | Logprob-compatible backend when using LLM-as-a-Verifier; otherwise critique only |
| Package reviewer | Fresh context and strong code/contract review; preferably independent model family |
| Live-slice reviewer | Fresh context, Computer Use and UAL access, highest available risk competence |

Do not assign one model simultaneously as implementer and fresh acceptance reviewer. When no
independent family is available, use a fresh isolated context and record the degraded independence.

## Deterministic Selection

Build the eligible set with hard filters first:

1. model/engine is callable now
2. required tools and context are available
3. privacy and egress posture permits the task data
4. write permission matches the role
5. risk tier permits the candidate
6. acceptance reviewer is independent where possible

Then select deterministically by this precedence:

1. exact capability and risk fit
2. eligible explicit per-run override
3. eligible named-profile preference
4. evidence from comparable Enclavis work
5. context adequacy
6. reliability/tool discipline
7. latency and cost
8. stable candidate id as the final tie-breaker

`latency_preference=fast` means prefer the fastest eligible execution posture actually supported by
the selected environment. It is not permission to invent a service-tier parameter. If the selected
profile candidate is ineligible, `on_unavailable=block` returns the exact blocker;
`on_unavailable=dynamic` selects the strongest eligible fallback and records the deviation.

For a failure investigator, prioritize maximum reasoning and trace quality ahead of latency and
cost. Select the strongest eligible candidate demonstrated by the frozen capability/risk facts;
never encode a preferred vendor or model id in routing policy. Keep this role read-only and
separate from the implementer and acceptance reviewer.

Freeze the eligible candidates and decisive facts into one content-addressed candidate-snapshot
evidence record. Emit the validated `routing_decision` from
`../autonomous-loop/references/delivery-contracts.md`, including every rejected candidate and
reason. Do not ask a model to choose itself and do not return a lossy prose-only decision.

## Risk Tiers

- **Standard:** bounded leaf implementation, presentation, or low-blast-radius repair. One
  implementer and package review are sufficient before integration.
- **Elevated:** shared contract, migration, provider, persistence, streaming, or cross-owner
  integration. Use the strongest suitable implementer and an independent package reviewer.
- **Critical:** Account Identity, authorization, credentials, verified human intent, DLP, Audit,
  destructive cutover, restore, billing, or execution containment. Require the strongest suitable
  implementation capability, independent adversarial review, and frozen live negative journeys.

Risk changes the reviewer and proof burden, never the owner boundary.

## Routing Decision

Return the content-addressed artifact plus this human rendering:

```text
Role:
Allocation profile evidence ref:
Requested slot:
Selected model/engine:
Reasoning effort/mode:
Latency preference:
Execution surface/context policy:
Unavailable posture:
Candidate snapshot evidence ref:
Rejected candidates and reasons:
Required capabilities:
Risk tier:
Evidence for selection:
Independence requirement:
Privacy/egress posture:
Fallback:
Escalation trigger:
```

The supervisor references this artifact from WriterPacket; it never re-decides or hand-copies the
selection.

For `execution_surface=chatgpt_browser`, select only a read-only major-review role with a fresh
conversation and the exact redacted packet described by Autonomous Loop. Browser login, model
visibility and complete response capture are eligibility facts. The consumer chat never becomes a
worker, product-journey driver or unattended API.

## Retry And Escalation

- Return one exact `revise` finding to the same implementer once when the approach remains sound.
- After a second failure caused by capability/tool weakness, select a stronger eligible candidate.
- After a second failure caused by the same design assumption, stop model escalation and return to
  architecture planning.
- Escalate any unexpected authority crossing, hidden parallel system, unsafe destructive action,
  or evidence mismatch immediately.

## Boundaries

- One writer per authority; never route parallel writers to the same owner lane.
- Read-only researchers cannot edit.
- Do not pass full session history when a bounded packet is sufficient.
- Do not expose credentials, protected payloads, or unrelated customer data.
- Do not generate Best-of-N implementations routinely; reserve them for high-uncertainty choices
  in isolated disposable worktrees.
- Do not let a model score, reviewer report, or benchmark replace live Computer Use plus UAL
  acceptance.
- Do not allow workers to commit to integration, merge, push, delete branches, or clean unrelated
  files.

For the complete delivery process, use `$autonomous-loop`; use `$repair-loop` only as its
specialized reproduced-failure mode.
