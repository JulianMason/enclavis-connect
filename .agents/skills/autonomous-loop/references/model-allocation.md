# Model Allocation

Use one `ModelAllocationProfileV1` to express the user's preferred model posture for a delivery
run. Autonomous Loop resolves it, while any other workflow may consume the same resolved profile
through `$model-router`. The profile never replaces capability discovery, risk checks,
independence checks or the validated `routing_decision`.

## Invocation Variables

- `MODEL_PROFILE`: named profile from `model-allocation-profiles.json`.
- `MODEL_OVERRIDES`: optional JSON object containing partial per-slot overrides.

Resolve them before creating WriterPackets:

```bash
python .agents/skills/autonomous-loop/scripts/resolve_model_profile.py \
  --profile "$MODEL_PROFILE" \
  --overrides "$MODEL_OVERRIDES"
```

The resolver reads the same names from environment variables when the flags are omitted, so another
workflow can reuse the profile without importing Autonomous Loop internals. Omitting both variables
resolves the file's `default_profile`. Store the canonical resolved output
as a content-addressed `model_allocation_profile` evidence attachment in the active trace. Every
`routing_decision` cites that evidence and names the slot it consumed.

## Slots

| Slot | Used for |
|---|---|
| `supervisor` | Autonomous Loop supervisor and architecture coordination |
| `implementer` | Build and Repair owner-lane writers |
| `package_reviewer` | Routine read-only package review |
| `major_reviewer` | Critical package review, live-slice adjudication and final release review |

Roles not listed here, including a senior failure investigator, remain dynamically selected by
Model Router unless the caller explicitly maps or overrides them.

Each slot contains:

```text
model
reasoning_effort = none | low | medium | high | xhigh | max
reasoning_mode = standard | pro
latency_preference = fast | balanced | quality
execution_surface = native | chatgpt_browser
context_policy = retained | fresh
on_unavailable = dynamic | block
```

`latency_preference=fast` is a routing preference, not an API or service-tier parameter. Model
Router may use a supported runtime acceleration option when one exists, but must never invent one.

## Profile Data, Not Workflow Policy

The default profile name and every slot value live only in
`model-allocation-profiles.json`. `MODEL_PROFILE` selects a named profile and `MODEL_OVERRIDES`
may replace any slot field for one run. Changing a supervisor, implementer or reviewer therefore
changes configuration data or invocation variables, not Autonomous Loop or a child skill.

Do not repeat concrete model identifiers in procedural skills, review prompts, routing policy or
stage logic. The content-addressed resolved profile and `$model-router` decision are the only model
identity accepted by a delivery stage.

## Precedence And Failure

1. Explicit `MODEL_OVERRIDES` field.
2. Selected named profile field.
3. Model Router's capability-based dynamic selection only when `on_unavailable=dynamic`.

Hard eligibility filters always run before preference selection. An unavailable, unauthenticated,
privacy-incompatible, under-capable or non-independent candidate is never selected merely because
the profile names it. `on_unavailable=block` returns the exact blocker; it never silently changes
the model, reasoning posture or execution surface. Every deviation is visible in
`rejected_candidates`, `fallback` and `escalation_trigger`.

## Browser Pro Review

`execution_surface=chatgpt_browser` is review-only and requires `reasoning_mode=pro` plus
`context_policy=fresh`. It also requires:

- a connected browser with a user-held signed-in session;
- the requested Pro option visibly available;
- one new chat with no project, memory or earlier conversation context;
- a frozen, redacted review packet containing exact candidate/evidence identities and only the
  bytes the reviewer may inspect;
- a captured prompt, attachment digest set, visible model/mode, complete response and timestamp.

The browser reviewer never edits, drives Browser QA, calls UAL or resolves undeclared repository
paths. Browser QA first produces the exact live evidence. The fresh browser reviewer adjudicates
that evidence. Its response is captured as review evidence and must still validate as the normal
`package_verdict` or `live_verdict`; prose in a chat is not acceptance.

Opening the external chat and consuming subscription allowance requires the run's explicit profile
authorization and a user-held signed-in session. Do not automate bulk chats, reuse a review chat or
treat the consumer UI as an unattended API.
