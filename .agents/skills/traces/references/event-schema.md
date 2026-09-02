# Trace Event Schema

## Description

Reference for `$traces` event records, event types, redaction rules, and commit policy.

Use when creating or changing trace events.

Trace events are JSON Lines records. Each event must be useful without the surrounding conversation.

## Event Fields

Required:

- `timestamp`: UTC ISO-8601 timestamp
- `type`: event type
- `summary`: one-line summary

Optional:

- `status`: `pass`, `fail`, `blocked`, `info`, an autonomous `DeliveryOutcome` result
  (`completed` or `ready_for_authorized_merge`), or command exit status
- `detail`: short supporting details
- `command`: command run, with secrets redacted
- `paths`: repo paths relevant to the event
- `metadata`: small structured object for branch, SHA, test count, URL, or similar facts

## Event Types

- `prompt`: user request or material correction
- `plan`: plan, audit, ownership boundary, or acceptance criteria
- `context`: files, docs, worktrees, runtime state, or repo state inspected
- `command`: shell command or deterministic helper invocation
- `edit`: files changed and intent
- `decision`: tradeoff and chosen path
- `test`: test, browser check, or live invocation result
- `gate`: phase gate, lint, drift check, or repo-wide validation
- `review`: independent reviewer findings
- `cleanup`: dead-code removal, stale path deletion, or branch cleanup
- `blocker`: exact unresolved blocker and next valid action
- `merge`: rebase, merge, conflict, or post-merge validation
- `final`: closeout record emitted only by `close` or `close-manual`, never the generic event path

## Redaction Rules

Trace writers must redact:

- access tokens
- API keys
- cookies
- private keys
- passwords
- signed URLs
- bearer tokens

Keep enough context to debug the event without preserving usable secrets.

## Commit Policy

Commit trace summaries when they document meaningful implementation or audit evidence.

Do not commit trace artifacts that contain sensitive customer data, raw transcripts, large logs, or temporary smoke-test output.

## Closeout Authority

An autonomous trace is initialized with `--mode autonomous`. Its final event must be emitted by
the supervisor through `trace_event.py close` from a graph that passes the canonical autonomous
delivery validator. The final status and referenced artifact identity are derived from the graph's
single `DeliveryOutcome`; they are not caller-supplied.

`close-manual` is reserved for non-autonomous traces and is rejected when the trace is autonomous.
Its verdict is descriptive only and cannot establish delivery or acceptance state.
