---
name: create-tool
description: Use when adding a new Enclavis chat, mission, artifact, connector, or runtime tool capability so the implementation stays model-led, policy-governed, evidence-backed, and free of hardcoded semantic routes.
---

# Create Tool

Use this skill before implementing any new Enclavis tool or capability.

## Workflow

1. Read `docs/architecture/tool-authoring-checklist.md`.
2. Identify the single existing tool surface to extend. Do not create a second registry,
   ledger, artifact store, or response protocol.
3. Define the manifest: name, schema, risk, scopes, owner domain, evidence behavior, and
   examples for the model.
4. Expose the tool only through allowed session policy, grants, feature flags, and user
   context.
5. Keep product semantics in the model/tool loop. Deterministic code may validate args,
   enforce policy, execute, persist, sanitize, and project evidence.
6. Write tests first:
   - manifest selection and policy denial
   - malformed args
   - successful execution
   - evidence/ledger/projection
   - live browser proof for visible UI
7. Check OpenClaw/Hermes or current reference repos before fixing repeated failures.
8. Run a fresh reviewer against the model-led tool-loop rubric before claiming the slice.

## Hard Stops

- Request flags must not execute tools behind the model loop.
- Do not add regex intent routers for product semantics.
- Do not use canned streams as end-to-end proof.
- Do not fabricate fallback artifacts, agents, goals, reports, slides, or widgets.
- Do not add compatibility bridges without a removal condition.
