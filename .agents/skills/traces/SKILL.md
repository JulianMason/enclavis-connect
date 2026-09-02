---
name: traces
description: Maintain a redacted, observable session trace for Enclavis V2 work. Use to record prompts, plans, decisions, commands, outputs, edits, validation, cleanup, blockers, and lessons for later skill improvement.
---

# Traces

Use this skill for non-trivial work, merge readiness, incident cleanup, or any session the team may later analyze.

The trace is not a diary. It is an evidence ledger for work performed in this repo.

## Scope

Record observable facts:

- user request, scope, assumptions, and acceptance criteria
- plan changes and why they changed
- context read, files inspected, and branch/worktree state
- commands run and meaningful output summaries
- files edited, deleted, moved, generated, or intentionally left untouched
- design decisions, tradeoffs, and simpler alternatives considered
- tests, gates, browser checks, and runtime observations
- independent review findings and whether they were accepted
- cleanup decisions, dead-code removal, and compatibility bridges
- blockers, failed attempts, and final state

Do not record:

- secrets, raw tokens, credentials, cookies, or private keys
- hidden internal reasoning
- giant logs, screenshots, or generated artifacts inline
- attribution text or ownership claims

## Storage

Default trace location:

```bash
tasks/traces/<timestamp>-<scope>/
```

Each trace directory contains:

- `trace.jsonl`: append-only event stream
- `summary.md`: human-readable session summary

Use the helper script for consistent timestamps and redaction. Under `$autonomous-loop`, child
skills may append facts to a supervisor-created autonomous trace. Only the supervisor may invoke
`close`, and even the supervisor cannot select a free-form closeout verdict: `close` first validates
the complete delivery graph, locates its single content-addressed `DeliveryOutcome`, and copies that
outcome into the trace. This keeps `$autonomous-loop` as the only delivery state owner.

```bash
python3 .agents/skills/traces/scripts/trace_event.py init --scope "<scope>" --mode autonomous
python3 .agents/skills/traces/scripts/trace_event.py event --trace-dir "<trace-dir>" --type plan --summary "Plan audited and accepted"
python3 .agents/skills/traces/scripts/trace_event.py close --trace-dir "<trace-dir>" --delivery-graph "<delivery-graph.json>" --repo-root "<repo-root>"
```

For work outside autonomous delivery, initialize the default `manual` mode and use the visibly
separate `close-manual` command. `close-manual` is rejected for an autonomous trace and conveys no
delivery, acceptance, merge, or `.phase` authority.

```bash
python3 .agents/skills/traces/scripts/trace_event.py init --scope "<scope>"
python3 .agents/skills/traces/scripts/trace_event.py close-manual --trace-dir "<trace-dir>" --verdict pass --summary "Manual investigation complete"
```

Read [event-schema.md](references/event-schema.md) before changing the event shape.

## Procedure

### 1. Start

Create a trace before implementation when any of these are true:

- the task touches more than one domain
- a worktree or branch will be created
- a plan, audit, build, browser verification, or merge is requested
- the user is correcting a previous drift or incomplete implementation

Record:

- scope name
- requested outcome
- current branch and base SHA
- active plan docs
- exclusions and ownership boundaries

### 2. Append During Work

Append an event at every boundary:

- `prompt`: user request or material correction
- `plan`: plan, audit, or ownership boundary
- `context`: source docs, files, worktrees, or runtime state inspected
- `command`: command run, status, and relevant output summary
- `edit`: file changes and intent
- `decision`: tradeoff and final call
- `test`: test or live check result
- `gate`: phase gate or repo-wide check result
- `review`: independent reviewer finding
- `cleanup`: dead code, stale path, or branch cleanup
- `blocker`: exact unresolved constraint
- `merge`: rebase, merge, conflict, or cleanup state
- `final`: reserved for `close` or `close-manual`; never append it through `event`

Use summaries, not raw dumps. If raw output matters, store it as a separate artifact and point to the path.

### 3. Close

For autonomous delivery, close only from the validated graph. The trace records the exact
`DeliveryOutcome` result:

- `completed`: the validated outcome proves the completed terminal state
- `ready_for_authorized_merge`: validated delivery awaits the separately governed merge authority
- `blocked`: the validated outcome carries the exact immutable blocker evidence

For a non-autonomous manual trace only, `close-manual` may record `pass`, `fail`, or `blocked` as an
investigation verdict. That verdict is descriptive and is never product acceptance.

Closeout must include:

- files changed
- validation commands and results
- cleanup performed
- unmerged worktrees or unrelated dirt intentionally left alone
- lessons candidates for future skill changes

Never add a hand-authored autonomous verdict event, use `close-manual` as an autonomous escape
hatch, or close an autonomous trace from an unvalidated/partial artifact set.

## Integration Rules

`$audit`:

- reuse the supervisor trace and append conformance findings/source checks
- record every `FAIL` or `BLOCKED` finding as a trace event

`$build`:

- reuse the supervisor trace before the first code edit
- record each vertical slice, test-first proof, cleanup decision, and verification result
- record dead-code deletion when a new approach replaces an old one

`$worktree`:

- record worktree creation, base SHA, branch, owner, and exclusions
- record rebase, merge, conflict, cleanup, and stale-lane decisions
- record unrelated dirt left in the root repo

## Quality Bar

A useful trace lets a reviewer answer these without rereading the whole session:

- What was requested?
- What changed?
- Why was this design chosen?
- What was deliberately not touched?
- Which evidence proves it works?
- What stale code was removed?
- What should be improved in the skills next time?
