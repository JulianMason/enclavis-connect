# Follow Codex or Claude Code in OpenCode 2

Use a trusted local OpenCode server with the Connect provider and `enclavis-connect/gpt-6.3-astra` enabled. Choose one source (`codex` or `claude-code`) and one OpenCode root session. The optional sidebar can display native messages without authorizing model reads.

## Install from the Mac app as the owner

Quit OpenCode first. Start with a release verified by the Connect installer. Set `app` to its actual absolute path, for example `app="$HOME/Applications/Enclavis Connect.app"` for a user install. Use a trusted location without symlinks. Keep the plugin and owner files outside the project. Other server plugins run with the same privileges.

```sh
app='/Applications/Enclavis Connect.app'
cli="$app/Contents/Resources/bin/enclavis-connect"
src="$app/Contents/Resources/integrations/opencode"
dest="$HOME/.config/opencode/plugins/enclavis-shared-read"
```

Run this once in the same shell. Stop on any failure. The private checksum file selects this app and pins both the CLI and the daemon it runs. The copy requires a new plugin directory under trusted, unlinked parents. It grants no access.

```sh
(
  set -euC
  umask 077
  /usr/bin/codesign --verify --deep --strict "$app"
  [ "$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist")" = com.enclavis.connect ]
  pins="$HOME/.enclavis-opencode-app.sha256"
  [ ! -e "$pins" ] && [ ! -L "$pins" ] || exit 1
  /bin/mkdir -p "${dest%/*}"
  [ "$(/usr/bin/realpath "${dest%/*}")" = "${dest%/*}" ]
  /bin/mkdir "$dest"
  for file in server.ts shared-source.ts shared-read.ts; do
    /bin/cp "$src/$file" "$dest/$file"
    /usr/bin/cmp "$src/$file" "$dest/$file"
  done
  /usr/bin/shasum -a 256 "$cli" "$app/Contents/MacOS/connectd" > "$pins"
)
```

For the optional sidebar, also copy the packaged `tui.tsx` from `"$src"` into `"$dest"`. Compare the SHA256 of each installed file with its entry in `"$src/manifest.json"` before starting OpenCode. Do not edit the plugin to set a path. After moving or updating the app, quit OpenCode, review and set aside the old plugin directory and `~/.enclavis-opencode-app.sha256` outside the plugins folder, then repeat with the verified app. Missing or mismatched pins disable reads. Review any existing mapping before restarting.

## Link a session separately

1. In the same canonical project directory, confirm project reading and both memberships with the owner CLI. Replace the variables with the actual IDs, and use the conversation ID returned by the first link. For Claude Code, substitute `claude-code` and its session ID for the Codex source below.

   ```sh
   "$cli" brain sessions on --project "$PWD" --confirm
   "$cli" sessions link --project "$PWD" --agent codex --session "$CODEX_ID" --confirm
   "$cli" sessions link --project "$PWD" --agent opencode --session "$OPEN_ID" --conversation "$CONVERSATION" --confirm
   ```

2. As the owner, create `~/.enclavis-opencode.json` as a private regular file (mode `0600`). Replace the example path, IDs, revision and port. Use the exact loopback `/v1` address of the installed Connect provider. Never put credentials in this file.

   ```json
   {
     "project": "/absolute/project",
     "sessionID": "ses_<OpenCode session>",
     "conversationId": "<32 hex digits>",
     "read": {
       "agent": "codex",
       "after": 4,
       "model": "enclavis-connect/gpt-6.3-astra",
       "baseURL": "http://127.0.0.1:12345/v1"
     }
   }
   ```

   Choose exactly one mode below. Omit both `read` and `auto` for sidebar access only. Use the revision from the second link to start with future turns, or `0` to include history. Use a complete turn boundary for `after`.

## On request (`read`)

The example above authorizes replies only. Allow OpenCode permission `enclavis_shared_read` for the exact OpenCode session ID. Ask “Use `enclavis_shared_read` to show me new Codex replies.” The tool takes no arguments. It returns up to four replies in order. Ask again when `more` is true. An empty list means the reader has caught up. Each additional read in the same execution starts where the last page ended.

## Automatic continuation (`auto`)

Preview the mapping for future turns with `"$cli" sessions preview-auto --project "$PWD" --conversation "$CONVERSATION" --agent codex --session "$OPEN_ID"`. Use `--agent claude-code` for Claude Code. Add `--after 0` to include existing history. Review the source, destination and start revision before saving the JSON as the private file in step 2. The preview does not install or replace a grant.

**This sends both the person's questions and the assistant's answers to the selected model.** To opt in, replace the `read` key with `auto`, keeping its four fields. Allow the separate OpenCode permission `enclavis_shared_continue` for the exact OpenCode session ID. An existing reply permission, sidebar mapping or link alone does not enable this mode. A mapping with both modes is refused.

Ask an ordinary plain-text question in the linked OpenCode session, such as “Continue from the last decision.” No tool call is needed. The plugin inserts one page of new pairs from the selected source immediately before that question in the primary Chat Completions POST. The page is labeled quoted data. It is never appended to the native transcript. The answer itself can quote the page and is retained normally. Auxiliary requests, tool steps and prompts with attachments do not start a read.

Each page has at most four complete pairs, 4096 characters per message and 16 KiB of formatted history. Remaining pairs wait for another prompt. A split starting pair, an oversized first pair or a CLI page over 1 MiB fails the read without skipping it. Correct the mapping or remove `auto` to continue without shared history.

## Continue in Claude Code or Codex

For a managed resume in a registered project, preview the reverse direction from the same linked folder. Use the destination's exact native session UUID, not the OpenCode ID. For Claude Code, replace `codex` with `claude-code`.

```sh
"$cli" sessions preview-resume --project "$PWD" --conversation "$CONVERSATION" --agent codex --session "$DESTINATION_UUID"
```

The preview checks both memberships and prints one JSON line. It grants nothing. By default only new OpenCode turns are eligible. Add `--after 0` to include existing history. Review the project, folder, conversation and destination before saving that exact line in a private, owner-only `~/.enclavis-resume.json` file (mode `0600`). This allows Connect to send both OpenCode questions and answers to `gpt-6.3-astra`. Only one destination is selected at a time. Remove the file to stop new forwarding.

Resume that exact session through Connect. A direct primary text request must match a pending prompt already recorded by the native harness. A WebSocket continuation, implicit latest session or unverified prompt cannot start a read. If those checks fail, the answer may lack linked history. The next eligible prompt checks the previous native completion before advancing. Restarting Connect or replacing the mapping can repeat a page.

## Consumption and revocation in OpenCode

Use one active reader for that session. Both modes check the owner mapping and Connect membership before sending shared text. OpenCode 2.5.1 runs `experimental.idle` before final settlement. The plugin saves a provisional receipt there. On the next read it requires a successful native idle immediately after the matching assistant and checks membership before advancing. Failed, interrupted or unverifiable work can repeat a page.

Each mode has its own cursor for the project, OpenCode session, conversation, source agent and model. Raising `after` skips earlier revisions. Lowering it cannot rewind a saved cursor. A new conversation requires a new mapping and starts at its own `after` revision. The sidebar checks the mapping and feed independently every five seconds. It clears previews on a refusal or changed conversation.

To stop model reads, remove `auto` or `read`. To revoke the conversation, use `"$cli" sessions unlink --project "$PWD" --conversation "$CONVERSATION" --confirm`. Turning off project session reading also removes links. Restoring that setting requires fresh links and a new mapping. Revocation blocks new reads but cannot retract text already sent or erase native history.
