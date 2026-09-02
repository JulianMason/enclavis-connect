---
name: qa
description: Run a read-only, bounded Enclavis correctness and security diagnostic over an exact owner patch. Use under autonomous-loop after a meaningful change; report findings to the owner and never patch, adjudicate architecture, drive live journeys, or accept the product.
---

# QA

Diagnose one exact OwnerPatch under `$autonomous-loop`. The owner lane fixes findings through
`$build` or `$repair-loop`; QA never edits the candidate or advances delivery state.

## Inputs

- validated WriterPacket and exact OwnerPatch/diff
- touched-risk contract-safety checks
- canonical toolchain and relevant entrypoints
- explicit exclusions and known external blockers

## Bounded Scan

Check only touched and reachable behaviour for:

- correctness: async/resource/transaction/retry/idempotency/error-state defects
- security: auth/policy/approval gaps, secret/PII exposure, unsafe interpolation, DLP/egress gaps
- wiring: wrong owner calls, stale route/import, hidden fallback, untracked/runtime dependency
- evidence/recovery: missing owner event, unrecoverable intent, unsafe replay, false success
- cleanup: reachable losing path, duplicated writer, compatibility bridge without owner/removal gate

Do not repeat Audit's plan/deep-module review, Browser QA's live journey, or Acceptance Review's
verdict. A diagnostic can block unsafe integration; it cannot prove working software.

## Severity

- `CRITICAL`: exploitable authority bypass, secret exposure, data loss or invalid evidence.
- `HIGH`: broken wiring, replay, persistence, auth or runtime behaviour.
- `MEDIUM`: real bounded risk.
- `LOW`: local maintainability issue.

## Output

Write a content-addressed QAReport and return its evidence ref:

```text
OwnerPatch:
Files and reachable paths scanned:
Commands/read-only probes:
Findings: severity, category, file/line, evidence, required owner fix
Counts:
Verdict: pass|fail|blocked
```

`pass` requires no open `HIGH` or `CRITICAL`. Append the report ref to the trace; do not close it.
