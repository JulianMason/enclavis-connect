# Enclavis Connect for agents

This page is for an AI agent with a shell, such as Codex, Claude Code or OpenCode. The person asked you to install Connect and set it up. Follow these steps in order. Run each command yourself. Stop and tell the person only what the report says needs them.

## Install

On a Mac or on Linux, run:

```sh
curl -fsSL https://raw.githubusercontent.com/JulianMason/enclavis-connect/main/scripts/install.sh | sh
```

It downloads the release, checks it against the release checksums, installs the app and opens it. It asks for no password and changes no security setting. The last line names the folder it used. Exit 0 means it worked. On exit 1, the error line says what to do.

On Windows, this script does not run. Tell the person to use the Windows download on the Connect download page.

## Find the command

The install does not put `enclavis-connect` on the `PATH`. Set `CONNECT` to the first of these that exists:

| Install | Command |
|---|---|
| Mac | `/Applications/Enclavis Connect.app/Contents/Resources/bin/enclavis-connect` |
| Mac, when the script used `~/Applications` | `~/Applications/Enclavis Connect.app/Contents/Resources/bin/enclavis-connect` |
| Linux deb, npm or Homebrew | `enclavis-connect` |
| Linux AppImage, after the app opened once | `~/.local/share/enclavis-connect/runtime/connectd owner` (`$XDG_DATA_HOME/enclavis-connect/...` when that is set) |

```sh
CONNECT="/Applications/Enclavis Connect.app/Contents/Resources/bin/enclavis-connect"
"$CONNECT" status
```

`status` prints JSON. Connect is running when `product.daemon.status` is `"healthy"`. If `status` exits 1, the app is not running yet: on a Mac run `open "/Applications/Enclavis Connect.app"`, wait a few seconds and try again.

## Set up

1. See what Connect would do. This changes nothing:

   ```sh
   "$CONNECT" setup --dry-run --json
   ```

2. Do it:

   ```sh
   "$CONNECT" setup --json
   ```

   On a Mac with the Connect app open, the window shows the person one prompt that names each change. Standard error says "Waiting for Approve in the Connect window." While the phone remote is on, it says "Waiting for Approve in the Connect window or on your phone.", and the person may answer on their paired phone. Tell the person "Press Approve in Connect". The command returns when they answer, or after 5 minutes with nothing changed.

3. If a `needsPerson` item has a `run` field, run that command once, with `"$CONNECT"` in place of `enclavis-connect`. It adds `--confirm`, which stands in for the person's yes on a Connect with no window. The person asked you to set up Connect, so this is that yes. If the next report still asks for the window, tell the person.

4. After the person acts, run your last setup command again. A repeat run changes only what is still left. It is safe.

Other flags: `--use-env-keys` uses an API key Connect found in its own environment. Use it only after the person says yes (see below).

## Read the report

`setup --json` prints one `SetUpReportV1` object on standard output.

| Field | Meaning |
|---|---|
| `dryRun` | `true` for `--dry-run`. Then nothing changed. |
| `changed` | How many items this run set up. `0` on a dry run and on a repeat run. |
| `setUp[]` | Each `{kind, label, said}` set up now, or on a dry run what would be. |
| `skipped[]` | Each `{kind, label, why}` left alone: already in Connect, not supported, or a key left off. |
| `needsPerson[]` | Each `{said, fix, for[], run?}` only the person can do. `for` names the items it blocks. |
| `failed[]` | Each `{kind, label, said}` that went wrong. |

`kind` is `model`, `harness`, `server` (a tool server), `skill` or `plugin`.

| Exit code | Meaning |
|---|---|
| 0 | The run finished. `failed` is empty. `needsPerson` may still have items. |
| 1 | Something failed. With JSON, read `failed`. With no JSON, Connect did not answer: the one line on standard error says why. |
| 2 | A flag was wrong. The usage line is on standard error. |

A real report from a computer with Ollama, Claude Code, one tool server, one skill and an `OPENAI_API_KEY`, on a Connect with no window:

```json
{
  "schema": "SetUpReportV1", "dryRun": false, "changed": 0, "setUp": [],
  "skipped": [
    {"kind": "model", "label": "OpenAI", "why": "Key found: OPENAI_API_KEY. Left off. Add --use-env-keys to use it."}
  ],
  "needsPerson": [
    {"said": "Connect has no model yet, so a harness has nothing to run.", "fix": "Open Connect, then Models, then Add provider. Or run enclavis-connect setup --use-env-keys to use the key Connect found.", "for": ["Claude Code"]},
    {"said": "Connect asks for your yes in its window before it adds or attaches anything.", "fix": "Run enclavis-connect setup --json --confirm", "for": ["localfs", "tidy-notes"], "run": "enclavis-connect setup --json --confirm"},
    {"said": "Whatever answers at 127.0.0.1:11434 on this computer gets your prompts, so you choose it yourself.", "fix": "Open Connect, then Harnesses, then Import from harnesses, and pick it there.", "for": ["Ollama"]}
  ],
  "failed": []
}
```

## What needs the person

Tell the person each `needsPerson` item in one sentence: its `said`, then its `fix`, then the `for` names. If the person declined, for example: "You declined, so Connect changed nothing. Run enclavis-connect setup to ask once more (localfs, tidy-notes)."

- A key in `skipped` with "Left off": ask "Connect found `OPENAI_API_KEY`. May it use that key?" On yes, run `"$CONNECT" setup --json --use-env-keys`.
- A tool server from one project's settings, or a model source on this computer such as Ollama: Connect never sets it up from a command, so it is not in the plan. Tell the person its `said` and `fix`. They pick it in the app if they trust it.
- No model: the person adds one in Connect under Models, Add provider. Do not pick a paid plan for them.
- Each `failed` item: tell the person its `label` and `said`.

## Check it works

```sh
"$CONNECT" status
"$CONNECT" run claude-code -p "Say which Connect tools you can use."
```

In `status`, `product.daemon.diagnostics.inventory` counts `attachedAgents`, `models` and `connections`. `run <harness> [arguments]` starts an attached harness through Connect in the current folder and passes the arguments to it. Harness names: `codex`, `claude-code`, `opencode`, `pi`, `hermes`, `openclaw`, `grok-build`, `kimi-code`, `kilo-code`, `droid`, `cursor-cli`, `deepseek-harness`. If it says the harness is not attached, run setup again and read the report. A harness that was already open picks up Connect in its next new session.

## What not to do

- Do not run `enclavis-connect` with no arguments. It opens the Connect page in the person's browser.
- Do not read, print or copy any key or token. Do not run `enclavis-connect token`.
- Do not turn off macOS security settings, and do not remove the quarantine mark from the app.
- Do not use `sudo`. Nothing here needs it.
- Do not add `--confirm` unless a report gave it to you in `run`.
