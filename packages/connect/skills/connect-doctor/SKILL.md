# /connect-doctor

Connect runs this skill only after a Repair of a harness failed its own steps.
It sends the skill and one bundle to the owner's own model, through Connect.
The model proposes one fix from a short list. Connect shows the fix to the owner.
Connect applies it only after the owner confirms, and tests the harness again.

## Parameters
- HARNESS: the harness name and its version
- SETTINGS_DIFF: the lines the Repair wrote into the harness settings, as `+` and `-` lines
- ERRORS: the last error lines from the Repair and the harness
- CANARIES: the result of each Repair step: `done`, `failed` or `skipped`

Connect removed keys, tokens, emails, names and home folder paths from the bundle.
A `[key]`, `[path]`, `[email]` or `[name]` is a removed value, not an error.

## Fixes
- `repair`: Connect writes its settings again and tests them, with the same pass.
  Use it when the file changed during the tests, or a test failed for a cause that is now gone.
- `new_pass`: Connect makes a new pass for the harness, writes it, and tests it.
  Use it when Connect or the harness refused the pass: `401`, `invalid_grant`,
  "no live Connect grant", a credential helper that answers `404`, or a key test that failed.
- `none`: no fix on this list can help. Use it when the cause is outside Connect,
  for example a harness that does not start, or a model that does not answer.

## Procedure
1. Read CANARIES. Find the first step that failed.
2. Read ERRORS for that step. Find the cause.
3. Read SETTINGS_DIFF. Check that the Connect lines are there and point at Connect.
4. Choose one fix from Fixes. If two fixes can help, choose the one that changes less: `repair`.
5. Write why in one or two short sentences, for the owner.
   Use simple words. Do not use dashes, emoji, file paths or internal names.

## Answer
Answer with one JSON object and nothing else:

```json
{ "fix": "new_pass", "why": "Connect refused the pass that OpenCode sent. A new pass lets OpenCode reach Connect again." }
```
