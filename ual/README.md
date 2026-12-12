# UAL journeys

UAL journeys test Connect the way a person uses it. Each journey drives a running Connect only
through real surfaces: the owner terminal, a real harness asked in plain words, the Connect window
in a real browser, and real HTTP. A call into Connect's own code is never a journey.

The rule: a feature is not done until its journey is in `FEATURES.md` as covered and passes.
When a feature grows, its journey grows with it.

## Run

```sh
pnpm ual                      # every journey
pnpm ual repair-progress      # one journey, or name several
pnpm ual --dir <folder>       # keep the run in this folder
```

Use the pinned Node from `sources/runtime-pins.json`. The runner stops if another Node runs it.

The runner builds the packaged daemon once if `artifacts/` lacks it. Each journey gets its own
scratch Connect: its own HOME, data folder, ports and PATH, under
`~/.cache/enclavis-work/ual-runs/<time>/<journey>`. It never uses your HOME, your Connect, your
harness settings or your browser profile. When the run ends, it stops everything it started and
writes `report.md` and `report.json` in the run folder. Each step in the report names its
evidence: terminal transcripts, screenshots and page text.

A journey skips when a harness it needs is not installed. You can point at programs:

| Variable | Use |
| --- | --- |
| `UAL_OPENCODE` | the `opencode` program |
| `UAL_PI` | the `pi` program |
| `UAL_CODEX` | the `codex` program |
| `UAL_CHROME` | a Chrome or Chromium program for window journeys |
| `UAL_ZEN_MODEL` | the OpenCode free model a harness journey asks (default `opencode/big-pickle`) |
| `UAL_NSS` | the folder with NSS's `certutil` and `sdrtest`, which write the Firefox profiles (default `/opt/homebrew/opt/nss/bin`) |
| `UAL_DELEGATION_FILE` | a file holding a model delegation from your installed Connect, and nothing else, mode 0600 |
| `UAL_DELEGATION_URL` | your installed Connect's model address, `http://127.0.0.1:<port>/v1` |
| `UAL_DELEGATION_MODEL` | the delegated model the phone journeys use (default `gpt-6.2-sol`) |

Logins journeys use a second scratch Chrome and scratch Firefox profiles in the scratch HOME. A
scratch Connect reads their logins with the mock keychain password, never a real keychain item.

With `UAL_DELEGATION_FILE` set, each scratch HOME gets a `connect-delegation` provider for OpenCode,
Pi and Codex, pointed at `UAL_DELEGATION_URL`. A journey then names a model as
`connect-delegation/<model id>`. The harnesses read the credential from the file when they call; it
is never printed, kept as evidence or copied. The phone journeys for OpenCode, Codex and Pi then talk
to `UAL_DELEGATION_MODEL` in place of the loopback echo. Phone Claude Code keeps its stand in.

A scratch Connect is headless, so it never reaches a keychain. A journey that needs the Connect
window's Approve (delegation-ask) points `ENCLAVIS_CONNECT_WINDOW_PATH` at a stand in that passes
Connect's peer check, holds the window seat on the socket, and answers with the seat's key, as the
window does.

Harness journeys use the harness's own free models, a loopback stand in, or your own models through a
delegation. They never use local models and never copy your keys.

## Add a journey

1. Add a row for the feature to `FEATURES.md`.
2. Add `ual/journeys/<feature>.mjs`. Export `title`, `needs` (harness programs it drives) and
   `steps`.
3. Each step is one of two kinds:
   - `{ setup, run }`: a precondition, such as a past session on disk or a stand in tool service.
     Set it up directly. It is not a user action and does not count as coverage.
   - `{ user, see, run }`: what the person does, and what they should see. `run` does exactly that
     through a real surface and fails unless the person would see it.
4. `run(ctx, state)` returns the evidence paths. Use:
   - `ctx.check(name, line, wants)` to type a line in the scratch shell and require what it shows.
   - `ctx.change(name, action, input)` for the owner's prepare and commit of one change.
   - `openWindow(ctx, state)` from `lib/browser.mjs` to open the Connect window from
     `enclavis-connect link`, then `state.browser.click(words)`, `see(text)` and `shot(name)`.
   - `startFixtures()` from `lib/fixtures.mjs` for the loopback model and Team notes service.
   - `fail(message, ...evidence)` to end the step with its reason.
5. Run it with `pnpm ual <feature>` until it passes, then mark it covered in `FEATURES.md`.

If a journey fails because Connect does the wrong thing, keep the failing journey and report the
bug with its evidence. Do not change the journey to fit the bug.
