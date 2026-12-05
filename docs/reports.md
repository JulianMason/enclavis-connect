# Connect reports

Connect can report its own problems as GitHub issues, or post them to an https intake address. A fixing agent can act on a report with no questions asked. This page is the transport and intake contract. For the fields a fixing agent reads, see `docs/reports-for-agents.md`.

## What makes a report

Each of these makes one report through the `reports/` seam:

* An unhandled daemon error. It is written to `runtime/reports-spool.jsonl` before the process ends, and becomes a report at the next start.
* A failed start after the database opened.
* A failed health or integrity check. Connect runs it every hour: the database file is still the one it opened, and `PRAGMA quick_check` says `ok`.
* A failed migration.
* A failed update or install check. A server that does not answer is an outage, so it makes no report.
* A failed harness attach, attach model, repair, update or acquire: a rollback, or a rejection for `verification_failed`, `apply_failed` or `source_refused`.
* An upstream 2xx answer Connect could not carry between two dialects, when it happens twice on the same route within an hour. Outages, 401 and 429 make no report.
* An agent feedback note, when the owner chooses to send it: `enclavis-connect report from-feedback <note>`.
* The owner, by hand: `enclavis-connect report "<what happened>"`.

## What a report holds

A report holds the version and commit, the schema version, the OS, its version and the CPU type, and the install kind. It holds the error class and message, the stack with paths made relative to the app, and the component. It holds the last ledger event types with their times, and the settings as on and off flags. It holds reproduce steps where Connect knows them. For a route failure it holds the dialect pair and the answer's shape, with each string replaced by its length.

A report never holds keys, tokens, passes or cookies. It never holds prompts, model answers, tool inputs or outputs, file contents or history. It never holds home folder paths outside the app, private connection host names, emails, device names or person names.

One redaction pass removes addresses, host names, paths outside the app, quoted text, emails, this Mac's name and user name, and common key patterns. Then Connect looks for every sealed value it keeps for a model or tool connection. If one is in the text, the report is refused: its text is replaced with a plain note, and it is never sent. If Connect cannot read its sealed values when it sends, it does not send, and tries again later.

## The owner decides

There is one setting:

* `ask`, the default. A report waits. The owner reads the exact text with `enclavis-connect report show <id>`, then sends it or drops it.
* `auto`. A report goes as soon as it is made. Choosing `auto` takes the Connect window, or `--confirm` on a headless Connect.
* `off`. Nothing is sent, not even by hand. Reports are still kept on this Mac.

Sending, `auto`, and where reports go take the Connect window, or `--confirm` on a headless Connect. Only the person on this Mac reaches these actions. A paired device, a model, an agent approval or a harness can never send a report or change the mode.

Every report, hold, send, comment, drop, refusal, failed try, mode change and settings change is one row in the `report_events` ledger.

```text
enclavis-connect report "<what happened>"
enclavis-connect report list
enclavis-connect report show <id>
enclavis-connect report send <id> [--confirm]
enclavis-connect report drop <id>
enclavis-connect report mode ask|auto|off [--confirm]
enclavis-connect report from-feedback <note>
enclavis-connect report settings [--repository <owner/name>|none] [--connection <id>|none] [--intake <https address>|none] [--confirm]
```

The control actions are `reports.read` (query) and `reports.change` (commit, with `op` set to `make`, `from_feedback`, `send`, `drop`, `mode` or `settings`).

## One report for one fault

The fingerprint is the SHA-256 of the component, the error class, the top three stack frames without line and column, and the version line (major and minor). A report with no stack adds its own key: the owner's words, a feedback note, or a route's dialect pair.

Connect keeps one row for each fingerprint. A repeat counts up and adds its version. It never files a second issue. Before it files, Connect searches open issues for the fingerprint marker. Once a report is filed, a repeat adds at most one comment each day, with the count and the versions.

Reports are kept for 90 days. Then the oldest go first until the kept text is under 2 MB. A report that waits to be sent is not removed by age.

## GitHub

The owner names a repository and an existing GitHub connection: `enclavis-connect report settings --repository owner/name --connection <id> --confirm`. The repository is empty by default. The connection's key needs only the issues permission on that repository.

Connect calls the GitHub REST API one request at a time, through its own outbound path with the public address check. It sends `Accept: application/vnd.github+json` and `X-GitHub-Api-Version: 2026-03-10`.

1. Search for an open issue that holds the marker: `GET /search/issues?q="connect-fp-<fingerprint>" repo:<owner/name> is:issue is:open in:body`. See [Search issues and pull requests](https://docs.github.com/en/rest/search/search#search-issues-and-pull-requests).
2. If none is found, create one: `POST /repos/<owner>/<name>/issues` with `title`, `body` and `labels`. GitHub answers 201. See [Create an issue](https://docs.github.com/en/rest/issues/issues#create-an-issue). GitHub drops labels without an error when the key has no push access.
3. If one is found, or a repeat is owed, comment: `POST /repos/<owner>/<name>/issues/<number>/comments` with `body`. GitHub answers 201. See [Create an issue comment](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment).

Connect waits one second after each write, as GitHub's [best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) ask.

The labels are `connect-report`, `component:<name>` and `platform:<os>`.

### Rate limits

On a 403 or 429, Connect follows [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api):

* If `retry-after` is present, it waits that many seconds.
* Else, if `x-ratelimit-remaining` is `0`, it waits until `x-ratelimit-reset` (UTC epoch seconds).
* Else, for a 429 or a rate limit message, it waits one minute, doubled for each failed try.

Any other failure waits one minute, doubled for each failed try, up to one day. A report that cannot go waits in the local queue and goes later.

## Intake address

An owner who does not use GitHub names an https address: `enclavis-connect report settings --intake https://reports.example/connect --confirm`. Connect posts the same report there, through its outbound path with the public address check.

```http
POST <intake address>
Content-Type: application/json; charset=utf-8
User-Agent: Enclavis-Connect

{
  "schema": "connect-report/v1",
  "kind": "report",
  "fingerprint": "<64 hex>",
  "title": "[connect-report] <component>: <error class> (<trigger>)",
  "markdown": "<the issue body>",
  "report": { "...": "the connect-report/v1 object" },
  "seenCount": 1,
  "versions": ["0.1.0"]
}
```

`kind` is `report` for the first send and `repeat` for a later count. Any 2xx answer means the intake has it. Any other answer, or no answer, keeps it in the queue and tries again later. The intake must keep one record for each fingerprint.
