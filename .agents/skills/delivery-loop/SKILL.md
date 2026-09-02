---
name: delivery-loop
description: Human-directed Enclavis product-delivery wrapper for ambiguous intent, visual taste, and final human approval. Use when a person wants agents to execute autonomously between explicit product or design decision gates. Delegate every implementation, repair, review, integration, and live-proof mechanic to autonomous-loop.
---

# Delivery Loop

Use this only as the human-intent wrapper around `$autonomous-loop`. It owns no worker routing,
worktree policy, patch lifecycle, acceptance logic, task ledger, or merge process.

## Human Gates

Stop for the person's decision only when:

- the requested product or UX shape is genuinely ambiguous
- an architecture/tooling choice has material product tradeoffs
- replace versus augment, scope expansion, or destructive deletion is undecided
- a rendered visual result needs a taste judgment
- publication, release, protected-branch merge, or another outward action lacks durable approval

Do not stop for decomposition, worker choice, implementation details, diagnostics, repair, or
live-proof mechanics when the approved scope already determines them.

## Procedure

1. Normalize the person's intent, success rule, non-goals, and taste constraints.
2. Resolve genuine ambiguity with concrete options or visual previews.
3. Invoke `$autonomous-loop` with the approved objective and decision constraints.
4. Let `$autonomous-loop` own decomposition, owner lanes, worktrees, implementation,
   IntegrationBundles, review, Computer Use and UAL proof, repair, and merge readiness.
5. Present the frozen live result and proof at the next required human gate.
6. Feed approved feedback back into the same plan/live-slice authority; do not create a parallel
   frontend/backend delivery process.

Never place multiple writers in one working tree. Never assign fixed products or model brands to
frontend, backend, orchestration, or review roles; route by current capability and risk.
