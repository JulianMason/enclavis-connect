---
name: om
description: Always use at the start of Enclavis repo work to retrieve operational memory, and use again when the user gives good memory, corrections, repeated blockers, gate failures, or session closeout so one workflow can observe candidates and reflect/promote durable lessons.
---

# OM

Operational memory has one workflow:

1. Retrieve relevant memory before work.
2. Observe new memory candidates during work.
3. Reflect on candidates and promote only stable rules.

Do not split these into separate skills.

## Storage

Read durable workflow rules from:

```text
tasks/lessons.md
```

Append observation candidates and reflection decisions to:

```text
tasks/om/observations.jsonl
```

Use the trace system for session evidence:

```text
tasks/traces/<timestamp>-<scope>/
```

## Prompt-Level Contract

Run `$om` at every user prompt in this repo. Treat the retrieved memory as an
active instruction layer for the current response, not as optional background.

Before answering, planning, editing, verifying, or closing out:

1. Read this skill.
2. Search `tasks/lessons.md` for entries related to the request, touched domain, tools, and failure mode.
3. Read recent entries from `tasks/om/observations.jsonl`, plus any candidates matching the request keywords.
4. Build an internal OM context block with the relevant rules, candidates, and capture triggers.
5. Apply that OM context before all other task-specific work.
6. If retrieval changes the plan, state the relevant rule briefly in the working update or task plan.

Refresh the OM context for follow-up prompts, status prompts, review prompts,
and final responses. For broad tasks, use `rg` first and then open only
relevant sections. For tiny direct answers, at minimum inspect recent OM and
lesson entries before acting in this repo.

Internal block shape:

```text
OM Context
- retrieved_rules:
- active_candidates:
- capture_triggers:
- task_constraints:
```

Do not print this block unless the user asks to inspect OM. Use it to steer the
work.

## Observe Triggers

Capture a candidate when:

- the user says "good memory", "remember", "observe", "capture this", or similar
- the user corrects workflow, planning, verification, architecture, or product assumptions
- the same blocker or repair pattern repeats
- a gate failure reveals a process issue
- a recovery outcome reveals a stable repo constraint or substitution
- a preference would change future implementation, review, or planning behavior

Append one JSON object per candidate:

```json
{
  "type": "observation_candidate",
  "candidate_id": "om-YYYYMMDD-HHMMSS-short-slug",
  "created_at": "UTC ISO-8601 timestamp",
  "status": "candidate",
  "category": "preference | correction | constraint | workflow | risk | trigger",
  "scope": "repo | domain | task | user",
  "trigger": "What caused capture",
  "observation": "Smallest durable fact or preference",
  "evidence": ["file, trace, command, or conversation locator"],
  "promotion_hint": "Where this should live if promoted",
  "sensitivity": "internal"
}
```

## Reflect Triggers

Run reflection in the same `$om` pass when:

- the user asks to reflect or promote memory
- the user corrects a repeated behavior
- an observation candidate has explicit promotion instructions
- a session closes with lesson candidates in the trace
- a gate or browser proof failed because of workflow drift

Promote only when the candidate has evidence, is likely to matter again, is specific, does not duplicate an existing lesson, and does not store sensitive raw content.

Append one decision per reviewed candidate:

```json
{
  "type": "reflection_decision",
  "candidate_id": "om-YYYYMMDD-HHMMSS-short-slug",
  "decided_at": "UTC ISO-8601 timestamp",
  "decision": "promoted | rejected | deferred",
  "destination": "tasks/lessons.md#short-lesson-title",
  "reason": "Why this decision was made"
}
```

For promoted candidates, append to `tasks/lessons.md`:

```markdown
### YYYY-MM-DD - Short Lesson Title
**Trigger**: What happened.
**Pattern**: The repeated risk or behavior.
**Rule**: The future rule to follow.
```

## Good Memory Intake

When the user provides a memory bundle, normalize each item into:

```text
Trigger:
Observation:
Rule or future behavior:
Scope:
Evidence or source:
Sensitivity:
```

Then observe each stable item and immediately run reflection criteria. Defer vague, speculative, or one-off items instead of promoting them.

## Stop Conditions

Stop and report blocked when:

- the memory has no recoverable evidence locator
- promotion would preserve sensitive raw content
- source-of-truth docs contradict the proposed rule
- the rule would create a parallel process instead of strengthening trace, todo, audit, or lesson flow
