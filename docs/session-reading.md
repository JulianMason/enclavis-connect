# Read past sessions

| ID | Dependency | Work |
| --- | --- | --- |
| P1.1 | None | Read live Claude Code, Codex and OpenCode history through the backfill parsers. Exclude private sessions and redact before returning data. |
| P1.2 | None | Add project switches and the brain learn command through owner control. |
| P1.3 | P1.1, P1.2 | Offer list_sessions and read_session to attached agents. Check project access on each call and record Activity. |

Verify with a separate home and headless daemon. OpenCode must receive a refusal before opt in, then list two sessions, read masked Codex turns and continue the task. Check Activity, private and unrelated project exclusions and the owner import. Require build, install and live checks before publication.
