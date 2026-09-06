---
decision_key: herdr-opencode-compatibility
owner_module: Herdr OpenCode compatibility provenance
status: implemented
category: architecture
related_plan: docs/PLAN.md
related_work_packages: P6.2
related_live_journey_spec: C3H-LIVE
---

# Herdr OpenCode compatibility provenance

## Problem

Connect needs a truthful, content-bound compatibility claim for Herdr's existing
OpenCode start, session identity, and native resume behavior. The claim must be
about one clean pinned Herdr revision and its artifact, without changing Herdr
source, mutating a user's profile, or carrying forward the earlier Codex-only
runtime-binding patch.

## Decision

The clean Herdr revision `7b675f42af35508eab66ac42fe1598628597a893` (Herdr
0.8.2) is the certified source for this leaf. The immutable Connect provenance
record in `docs/source/herdr-opencode/provenance.json` binds the exact source
revision, Apache-2.0 license, control protocol, integration bytes, and built
executable digest. The compatibility intersection is deliberately narrow:
OpenCode is detected as `opencode`, the Herdr integration reports the native
session identity with source `herdr:opencode`, initial launch uses `opencode`,
and native resume uses `opencode --session <session-id>`.

No Herdr source, user profile, wrapper, dispatcher, profile owner, credential
path, persisted Connect session truth, or installed-binary replacement is part
of this change. The earlier dirty Codex-only source patch is excluded from this
lineage.

## Alternatives considered

- Carry the earlier Codex-only Herdr patch forward: rejected because it changes
  the source lineage and does not certify the clean OpenCode leaf.
- Add a Connect compatibility wrapper or dispatcher: rejected because it would
  create a second launch/resume authority and alter native argv semantics.
- Claim OpenCode compatibility from names or PATH detection alone: rejected
  because executable identity, protocol, source revision, and artifact bytes
  must be content-bound.

## Risks

This record binds one clean build and exact source bytes, but it does not claim
live product acceptance. C3H-LIVE must independently exercise packaged
start/session/resume behavior and verify the certified intersection. A future
Herdr revision or artifact requires a new content-bound certification.

## Verification

Committed source at the pinned revision was inspected for OpenCode detection,
`herdr:opencode` session reporting, initial `opencode` argv, and native resume
argv `opencode --session <session-id>`. A clean archive was built with
`cargo build --release --locked`; its executable digest and the source,
protocol, license, and integration digests are recorded in
`docs/source/herdr-opencode/provenance.json`. The v3 baseline and plan digest
are recorded there too. `git diff --check` and the Decision Note validator
passed. No live acceptance, credential custody, or C3H completion is claimed.

## Related plan, work packages and live journey spec

This Decision Note implements P6.2 in `docs/PLAN.md` and its C3H-LIVE journey.
It covers only Herdr OpenCode compatibility provenance and is intentionally
independent of P6.3 integration and P6.6 acceptance.

## Model Experience

This note is intentionally optimized for precise retrieval of the implemented
compatibility boundary and its non-claims.

### What the model sees

One small architecture note with a stable decision key, explicit owner,
implemented status, bounded compatibility intersection, and clear separation
between source evidence and live acceptance.

### Token effect

The note adds a concise retrieval surface for the compatibility contract and
its non-claims; it does not add runtime prompt or tool tokens.

### KV-cache effect

Stable headings and fixed terminology make repeated retrieval cache-friendly;
there is no runtime cache or model-state change.
