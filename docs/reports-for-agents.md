# Connect reports for fixing agents

This page is for an agent that fixes Connect from its GitHub issues. Each report has all Connect will ever send. Asking for more in a comment is not supported. Nobody on the reporting Mac reads the issue, and Connect never reads a comment.

## Finding reports

Every report issue has the label `connect-report`. It also has `component:<name>` and `platform:<os>`. GitHub drops labels when the reporting key has no push access, so also search for the title prefix `[connect-report]`.

The title is `[connect-report] <component>: <error class> (<trigger>)`.

## The body

The body starts with one plain summary line and the error. Then it has the marker line:

```text
Fingerprint: `connect-fp-<64 hex>`
```

The marker is unique to one fault on one version line. Connect searches open issues for it, so do not edit it out of the body.

Then the body has one fenced `json` block. Read that block. Its `schema` is `connect-report/v1`.

| Field | What it holds |
| --- | --- |
| `schema` | Always `connect-report/v1`. |
| `fingerprint` | 64 hex. The same value as the marker. |
| `trigger` | `crash`, `startup`, `health`, `migration`, `update`, `harness`, `route_shape`, `feedback` or `by_hand`. |
| `component` | Where the fault was: `daemon`, `database`, `updater`, `installer`, `harness:<agent>`, `model_route:<provider>`, `feedback:<kind>` or `owner`. |
| `error.class` | The error's name, such as `SqliteError` or `UpdateRefusal`. |
| `error.message` | The message after redaction. Quoted text shows as `"[N chars]"`, addresses as `[address]`, paths outside the app as `[path]`, keys as `[key]`, and this Mac's names as `[name]`. |
| `error.frames` | Up to 12 stack frames: `at <function> (<path>:<line>:<column>)`. The path is relative to the app, such as `packages/connect/src/internal/...` or `dist/...`. A frame outside the app shows `[outside the app]`. |
| `connect.version` | The release that saw it. |
| `connect.commit` | The source commit of the build, or `unknown` for a build from source. |
| `connect.schema` | The database schema version, or `unknown` if the database did not open. |
| `connect.install` | `desktop`, `headless`, `npm`, `tarball` or `docker`. |
| `system.os`, `system.osVersion`, `system.cpu` | The platform, the kernel release and the CPU type. |
| `ledger` | The last 20 call ledger events in the last day, newest first: `{ "type": "<state>[:<reason>]", "at": "<time>" }`. No tool, address, input or result. |
| `settings` | On and off flags: `headless`, `telemetry`, `outboundProxy`, `controlApi`, `paused`, `touchId`. |
| `reproduce` | Steps to make the fault again, where Connect knows them. |
| `route` | Only for `route_shape`: `provider`, `askedIn`, `upstream`, `answeredIn` (dialects: `chat`, `messages`, `responses`, `gemini`), and `shape`. In `shape` every string is its length, a key that is not a plain name is `[key N]`, and a body that is not JSON is `{ "notJson": <length> }`. |
| `feedback` | Only for `feedback`: `agent`, `aboutKind` and `about`, redacted. The note itself is in `error.message`. |
| `at` | When Connect saw the fault first. |

A report never holds keys, prompts, model answers, tool inputs or outputs, file contents, host names of private connections, emails or names. Do not ask for them.

## Repeats

Connect never files the same fingerprint twice. When the fault happens again, Connect adds at most one comment each day:

```text
Seen again. Count: <n>. Versions: <v1>, <v2>.
```

## Closing the loop

When a fix ships, post one comment whose whole first line is:

```text
Fixed in <version>.
```

Use the release version that has the fix, such as `Fixed in 0.2.0.` Then close the issue. The fingerprint holds the version line (major and minor). A repeat on a later version line files a new issue, which shows the fix did not hold. A repeat on the same version line comments on this issue with its versions, so check the versions against the fixed version before you reopen it.
