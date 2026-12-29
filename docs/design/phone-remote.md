# The phone remote

The phone page lives in `apps/phone`. The Mac and phone changes below require a paired rollout.

## Recovering a send

Check the conversation on the Mac before resending a message whose outcome is unclear. A lost connection can hide a successful send. The phone can automatically retry a screenshot once within 30 seconds using exactly the same message ID and bytes. The Mac can return a confirmed receipt once, including after restart. An unresolved admission, a different body or an exhausted recovery cannot start a second prompt. A confirmed busy refusal before dispatch allows another attempt.

The Mac uses the native OpenCode session ID for admission and checks previous records under both session names. Earlier releases recorded only the request hash. For old-format messages in a previously used session, a different hash cannot prove the message is new. If the Mac refuses that send, check the conversation first and update the phone page before writing a new message. New phone IDs end with `PhoneV2` and preserve OpenCode's time prefix.

## What it is

The owner pairs a phone with Connect on the Mac. The phone can then read and chat with OpenCode
sessions on the Mac, answer OpenCode permission asks and answer Connect approvals. Prompts run in
OpenCode on the Mac under OpenCode's own permission rules.

An OpenCode ask for a kind of call the owner's always allow setting allows (commands, changes,
deletes, the web, or reads under Never ask) is answered "once" on the Mac and never reaches the
phone. Activity says the setting allowed it. An ask for a folder outside the project, a repeated
call, or any ask type Connect does not know always goes to the person.

The Mac opens no port. The phone and the Mac meet at the relay, `wss://relay.enclavis.io/relay`.
The relay passes sealed frames and sees no content. Nothing on the Mac listens on a non loopback
address for this feature.

## The switch

The switch is off by default. It lives in table `phone_remote`, one row, migration v133.

- `enclavis-connect devices phone on` turns it on. It needs the window. On a headless install,
  `--confirm` stands in for the window press.
- `devices phone pair` shows a pairing link. It needs the window.
- `devices phone confirm <code>` pairs the waiting phone. It needs the window.
- `devices phone cancel` drops the waiting phone. Any local caller may do it.
- `devices phone off` turns it off. Any local caller may do it. It ends every phone link and stops
  Connect's OpenCode server.
- `devices remove <device>` removes a phone like any paired device.
- A paired device removes itself with `POST /device/forget` on its own link, no body
  (`forgetDevice` in `@enclavis/sealed-link-web`). The Mac does what `devices remove` does, with no
  yes, also while the remote is off. The answer is `200` `{"schema": "DeviceForgottenV1",
  "deviceId"}`, then a `Removed` frame and the link ends. A body gets `400` `forget_self_only`, so a
  device cannot name another. Activity shows the phone's own name with "Removed itself", and
  `phone_actions` gets the two rows, operation `forget`, target `itself`.
- `devices phone awake on|off` sets keep awake. Any local caller may do it.

Keep awake is on by default, in column `awake_flag` of the same row. While the remote is on, keep
awake is on and a phone is paired, Connect runs macOS's own `caffeinate -s -w <Connect's pid>`. The
Mac then does not sleep while it is on power, so the phone still reaches it. On battery it sleeps as
usual, and the hold ends with Connect. Connect checks this when a switch changes and every 10
seconds, so removing the last phone lets it go within 10 seconds.

The control action is `devices.phone`, operation `commit`, input `{ "op": "on" | "off" | "pair" |
"confirm" | "cancel" | "awake-on" | "awake-off", "code"?: "123456", "name"?: "..." }`. With no
`name` on `pair`, the phone's list name is the name it offers when it pairs, else "Phone".
`devices.read` shows the switch as `phone`, keep awake as `phoneAwake`, a waiting phone as
`phonePending` and each device with its `kind`, `device` or `phone`.

This change also closes an old gap. `devices.pair` and `devices.rotate` now need the window too,
with `--confirm` as the headless stand in. Before, any local caller could open a pairing code.

## Pairing

1. The window shows a QR code of this link:
   `https://relay.enclavis.io/pair#p=<code>.<route>.<macKey>`
   - `code` is the 20 symbol Crockford code (`link.ts` `newPairingCode`), with no spaces.
   - `route` is the Mac's relay route (`routeOf` of its listen key).
   - `macKey` is the Mac's X25519 link key, base64url, 43 letters.
   The host is the host of the relay address the Mac uses. Everything is after `#`, so no server
   sees it. The answer of `devices.phone pair` gives this link as `link`.
2. The phone makes its X25519 key (from its passkey PRF, see `apps/phone`).
3. The phone runs the existing pairing handshake: Noise `XXpsk3`, prologue
   `enclavis-connect-pair-v1`, psk and meeting route from `pairingKeys(code)` (`link.ts`). It dials
   the meeting route. Message three carries `{"name": "...", "passkey": {"id", "publicKey"}}`.
   `id` is the passkey credential id (`rawId`), base64url. `publicKey` is its COSE_Key, base64url:
   ES256 on P-256 only, the map `{1: 2, 3: -7, -1: 1, -2: x, -3: y}` with x and y of 32 bytes, as
   in the attested credential data of the registration. The passkey's rp id is
   `relay.enclavis.io`. The Mac keeps it with the phone when the owner confirms. A key of any other
   shape is not kept, and that phone cannot give the re-check in "The re-check for a yes". The
   phone checks that the Mac static key in the handshake equals `macKey` from the QR, and stops if
   not.
4. Both sides derive a six digit matching code from the handshake hash `h` (32 bytes, as
   `Handshake.finish().handshakeHash`):
   - `okm = HKDF-SHA256(ikm = h, salt = zero length, info = ASCII "enclavis phone pair v1", L = 32)`
   - `n = okm[0..4]` read as a big endian unsigned 32 bit integer
   - `code = String(n % 1000000)` padded on the left with `0` to six digits
   The first four bytes are the same for any `L` of four or more.
5. The phone shows the code and waits. It has no confirm button. It sends a `Ping` frame (8) every
   20 seconds and the Mac answers `Pong` (9).
6. The Mac holds the phone as waiting. The phone is not in `paired_devices` and gets no phone door.
   The owner reads the code on the phone and types it in the window (`devices.phone confirm`).
   - The right code stores the phone as a paired device of kind `phone`. The Mac then sends a
     `Hello` frame (10) with `{"deviceId", "route"}` and ends the pairing link.
   - A wrong code fails with `reach_refused`. Three wrong codes drop the waiting phone.
   - `cancel`, the end of the pairing code's five minutes, or a new pairing code drop the waiting
     phone. The Mac ends the link with no `Hello`.
   Only one phone waits at a time. The code is used once.
7. Later links use Noise `IK` with prologue `enclavis-connect-link-v1 <route>`, as every paired
   device does. The Mac checks the phone key against `paired_devices`.

### The Enclavis web link

A Link Enclavis press, in the window or in the companion, asks for the pairing with
`devices.phone pair` and `"enclavis": true`. When the owner confirms that phone's six digits, the Mac
writes a `trust_changes` row, scope `device`, key `enclavis_link`, with the device id. Activity does
not show it. `linkedToEnclavis` (`paired-device-store.ts`) is true only for a live phone with that
row written at or after its pairing. The name the phone offers never counts, and an ordinary pairing
never makes the mark.

The link is the owner's seat. A change any other phone asks the owner for (`phoneAsksChange`:
choose a model, turn a model on or off, a trust change, agent approvals, a looser Brain mode, a
source, and `devices.pair_computer` with a new key) runs at once as the window. So do a Brain import,
`sessions`, `backfill_start` and `backfill_resume`, and `tokens.change` `delegate` or `revoke` for the
agent `delegation` (`linkSeatChange`), which any other phone gets as `403` `connect_local_only`. A
delegation the link issues lasts at most an hour, and an hour when the web names no lifetime or a
longer one. Its answer carries the token once. The answer is `{"state":"approved","result":...}`, the same as an approved
`remote_change.read`. Activity writes the usual row, "<change>. Asked by <link name>, approved by you
over the Enclavis link <device id>", and the `phone_actions` row keeps the device id.

Every other action the link sends runs as the window would, with no press on the Mac: models,
agents, workspaces, connections, skills, packages, schedules, approvals that remember, Brain, logins,
updates, feedback and settings. `linkSeatAllows` (`phone-actions.ts`) keeps a short list on the Mac,
answered `403` `connect_local_only`: every `devices.*` action except `devices.read` (pairing, the
relay, reach, removal, the runner), `sets.*`, `team.*`, every `enclavis.*` action except
`enclavis.room_wake`, `presentation.*`, `tokens.change` `allow_sign_in` and `deny_sign_in`,
`product.network`, `product.api`, `product.lan`, `product.command_line`, `product.lifecycle`, the
actions that open something on the Mac's own screen (`workbench.open`, `agents.start_in_terminal`,
`browser.open_store`, `mcp_apps.open`) and `browser_access.change`. Any other phone keeps its own
list.

`logins.read` gives names and sites only, never a secret. `logins.change` over the link needs a fresh
passkey answer, as `invocations.resume` does, bound to the device and to the exact input: `428`
`phone_presence_required` with the challenge, or `403` `phone_passkey_missing` for a link paired
without a passkey.

A plan sign in over the link answers what the web needs and opens nothing on the Mac. The
`connections.add` commit gives `authorization_pending` with `authorizationUrl`, and for a device code
plan the `userCode` to type there. The web commits the same plan again to follow it until it is
applied or fails. A ChatGPT plan (`codex_subscription`) signs in through the agent's own login,
which Connect reads, so the link gets `409` `sign_in_through_agent` for an `oauth` add or a
reauthorize of one. A `harness_sign_in` add still runs. Connect never signs in to a Claude plan:
Sign in with Claude runs Claude Code's own sign in.

## The phone door

A phone link carries HTTP shaped requests in sealed frames, as every paired device link does:
`RequestHead` (1) with JSON `{"method", "path", "headers"}`, `RequestBody` (2), `RequestEnd` (3).
The Mac answers with `ResponseHead` (4) JSON `{"status", "headers"}`, `ResponseBody` (5) chunks of
at most 60 000 bytes, and `ResponseEnd` (6). `Reset` (7) on a stream stops it. A `Reset` from the Mac may carry the JSON error that says why, such as `too_large` for a runner answer that grew past 25 MB after its head went.

A phone link reaches only `/api/` paths and `POST /phone/control`. Every other path gets `403`
with code `connect_window_required`. A phone never reaches `/mcp`, `/v1/models` or any model path. A
device of kind `device` never reaches either. When the switch is off a phone path gets `409`
`phone_remote_off`. A request body may be at most 128 KB.

### The phone wire

The phone app is the OpenCode 2.x web app, so the Mac answers OpenCode's 2.x `/api` shapes. That
is the one wire for every harness. Each harness has a driver in Connect that reads and drives its
own sessions and turns them into 2.x shapes; the phone never talks to a harness. A session id names
its harness: `ses.opencode.<id>` for a session OpenCode made, or the `ses_` id the phone gave a
session it started, kept in that session's metadata; `ses.codex.<thread id>`, `ses.claude.<session
id>` and `ses.pi.<session id>` for the other harnesses. Every session carries `metadata.harness`,
which the app shows as a logo and label on its row. A project is one folder: when two harnesses
worked in the same folder, their sessions sit in one project.

| Harness | Reads from | Sends and stops |
|---|---|---|
| OpenCode 1.x | Connect's own OpenCode server (below) | that server |
| Codex | `codex app-server` over stdio: `thread/list`, `thread/read`, `thread/resume` | `turn/start`, `turn/interrupt` on the same app server. Its approval asks come to the phone as permission requests |
| Claude Code | the transcripts in `~/.claude/projects` (or `CLAUDE_CONFIG_DIR`) | one headless turn per message: `claude -p --resume <id> --output-format stream-json`. Stop sends it SIGINT. Its own asks reach the phone through the PermissionRequest hook, as held asks (below) |
| Pi | the session files in `~/.pi/agent/sessions` (or `PI_CODING_AGENT_DIR`) | `pi --mode rpc --session <file>`: `prompt`, `abort` |

New sessions, going back, and questions stay with OpenCode: the other drivers refuse them with
`403` and a plain message that names the harness. Claude Code renames with a `custom-title` row, as
its own rename does. Claude Code and Pi have no archive. The model, provider and agent lists are
OpenCode's only.

The Mac never passes a phone body through. It reads the fields below and builds the harness's own
request. A body field it does not know is dropped; a bad value gets `400` `phone_bad_request`.

| Phone request | What the Mac does |
|---|---|
| `GET /api/project`, `/api/location` | the harness projects, newest first; `/` is never one |
| `GET /api/session` | every harness's sessions, filtered by `parentID`, `directory`, `project`, `search`, `archived` and `limit` |
| `GET /api/session/S`, `/message`, `/message/M`, `/diff` | the session, its transcript newest first, one item, its file changes |
| `GET /api/session/active` | the sessions running now |
| `POST /api/session` | `{"id"?,"location"?:{"directory"},"agent"?,"model"?}`. The folder must be a project. New sessions go to OpenCode |
| `POST /api/session/S/prompt` | `{"id"?,"text","files"?:[{"uri","name"?}],"metadata"?:{"agent"?,"model"?:{"providerID","modelID"}}}`. Each file is a `file://` path inside a project; the harness reads it. A `data:` file gets `400` "The phone cannot send attachments yet." |
| `PATCH /api/session/S` | `{"title"?,"archived"?:true\|false}`. Renames, archives, or brings back a session, in the harness's own record |
| `GET /api/fs/find` | `location[directory]`, `query`, `type`, `limit`. The harness's file search in one project folder |
| `POST /api/session/S/interrupt` | stops the turn |
| `POST /api/session/S/revert/stage`, `/revert/commit`, `DELETE /revert` | takes back a prompt the model has not answered |
| `GET /api/session/S/permission`, `GET /api/permission/request` | the waiting permission requests, and what waits for the owner (below) |
| `POST /api/session/S/permission/P/reply` | `{"decision":"once"\|"always"\|"reject","message"?}`. A yes may need Face ID, below |
| `GET /api/session/S/form`, `GET /api/form`; `POST .../form/F/reply`, `DELETE .../form/F` | the harness's questions, answered or dismissed |
| `GET /api/model`, `/api/model/default`, `/api/provider`, `/api/agent` | the harness's models, providers and agents. Keys and provider settings never leave the Mac |
| `GET /api/event` | a server sent event stream of every harness's live events in 2.x shape, with a heartbeat every 10 seconds |
| `POST /phone/control` | a control envelope, checked below |

The app's other startup reads (`/api/info`, `vcs`, `config`, `command`, `skill`, `mcp`,
`integration`, `reference`, `shell`, `worktree`, `rpc` and the experimental lists) get an
empty answer. Any other `/api/` path gets `403` `phone_not_allowed`. Refusals carry
`{"error":{"code","message"},"message"}`.

- `POST /phone/control` takes `{"schema":"connect.control.v1","actionId","operation","input"}`.
  Allowed: `invocations.tool_calls`, `invocations.inspect`, `invocations.resume` without
  `remember`, `invocations.cancel`, `notices.read`. Anything else gets `403` `connect_local_only`.
  The action runs as a browser user, with its usual checks. One exception: `invocations.resume`
  with no `remember` and no `via` answers exactly one waiting call as the owner's press in the
  window. The owner paired the phone in the window with the code it showed, so that answer stands.
  A Connect approval from the phone is never remembered. The `phone_actions` target names the
  invocation.
- Anything else under `/phone/` gets `403` `phone_not_allowed`.

A folder or file outside every project gets `403` "That folder is not a project on this Mac." or
"That file is not in a project on this Mac." A harness whose driver cannot rename or archive gets
`403` "Rename and archive this session in the harness on your Mac." OpenCode 1.x has no unarchive,
so bringing a session back sets its archived time to 0.

The phone offers no "Move to background" for a running shell: the Mac does not stream a shell's
output to the phone, so the dock never offers the move.

### What waits for the owner

Each item of `listWaitingItems` (a Connect approval, or a harness's own ask that Connect holds
while the phone remote is on) shows in the phone's list as one session with one permission request.
The session id is `ses_wait` and the item's id; the request id is `per_wait` and the item's id. The
row carries `metadata.harness` (`claude`, `codex`, `opencode` or `pi`) for the logo, and sits in the
project whose folder name matches the folder the harness worked in, else the home folder. A Connect
approval shows its plain summary as title and message. A harness's own ask whose session that
harness's driver lists has no row of its own: its permission request carries that session's id
(`ses.claude.<id>`), so the session's one row shows OpenCode's waiting dot and opens to the ask in
its dock. The wire sends a reply to a `per_wait` request to the waiting driver whatever session it
names. An ask whose session no driver lists keeps its own `ses_wait` row, titled "<harness> in
<folder>". Its message says what the harness wants in words ("Claude Code wants to run a shell
command in work") and the command or file shows under it on its own mono line. The dock never offers "Allow always": the phone never
remembers an answer. When the item has `expiresAt`, the dock counts down to it
and says the harness asks on the Mac after that.

A reply to such a request is never a new path. The Mac turns it into the item's own
`invocations.resume` envelope (`replyToWaiting`) and sends it through the `/phone/control` path
above, so the same passkey check applies. A yes to a harness's own ask needs the passkey only when
the window would ask for Touch ID or the owner's press, as for a Connect call. An item that no longer waits gets `409`
`phone_not_waiting`. Once an item stops waiting, its request leaves, and a `ses_wait` session moves to
the archive.

### A program's ask

A program's ask the Connect window shows (`enclavis-connect delegate` and the set up plan, see
`control/browser-access.ts`) also goes to the phone while the remote is on and a phone with its
passkey is paired. The ask still needs the window seat: with the window closed, the program gets
`app_closed` and nothing reaches the phone. The program's `programAsk` answer then carries
`phone: true`, and the command says "Waiting for Approve in the Connect window or on your phone."

The ask is one session `ses_prog<askId>` titled "Delegate your models" or "Set up Connect", with one
request `per_prog<askId>.<planDigest>`, action `program`, and the lines Connect named in
`metadata.program`. The dock shows those lines in place of a command, and two buttons of one width,
Decline and Approve. Approve and Decline each need a fresh Face ID: the challenge is bound to the ask
id and the plan digest, as in the re-check below, and each challenge works once. A request whose ask
or digest does not match the waiting ask, or an ask already answered or ended, gets `409`
`phone_not_waiting`; "Always allow" gets `403`. A removed phone's passkey no longer checks.

The first answer wins, from the window or the phone; the other side clears within a second. An
Approve writes Activity rows under "Delegate your models" or the plan's own kind that end "approved
by you in the app" or "approved by you on your phone “<device name>”". Every phone reply is a
`phone_actions` row, operation `permission.reply with passkey`, with the device id.

### The re-check for a yes

A yes to a permission a harness asks in its own session on the phone, "Always allow" too, needs
a fresh Face ID for that one request only when "A yes needs your own click or key" is on, or "Touch
ID for approvals" is on (Connect cannot name such a call, so it counts as one that sends outside).
The challenge is bound to the session and the request id, and the phone sends the same reply again
with header `x-enclavis-presence`: the assertion below as base64url JSON. A reject never asks.

For a Connect call, when the Connect window would ask for Touch ID or the owner's own press before
a yes, the phone must give a fresh Face ID for that one call. That is when "A yes needs your own click or key" is
on, or when "Touch ID for approvals" is on and the call sends or changes something outside (a call
Connect cannot name counts as one). A deny never asks. With neither switch on, nothing changes.

1. The phone sends the resume as usual:
   `{"schema":"connect.control.v1","actionId":"invocations.resume","operation":"resume","input":{"invocationId","continuationId","decision":"approve"}}`.
2. The Mac answers `428` with a one time challenge, bound to the invocation, the continuation and
   this phone, good for 60 seconds:
   `{"error":{"code":"phone_presence_required","message"},"presence":{"challenge","rpId":"relay.enclavis.io","credentialId","expiresAt"}}`.
   `challenge` is 32 bytes, base64url. A phone with no passkey here gets `403`
   `phone_passkey_missing` and must pair again.
3. The phone runs `navigator.credentials.get({ publicKey: { challenge, rpId, allowCredentials:
   [{ type: "public-key", id: credentialId }], userVerification: "required" } })`, with the
   challenge and the id decoded from base64url.
4. The phone sends the same envelope again with one more top level field:
   `"presence":{"challenge","credentialId","clientDataJSON","authenticatorData","signature"}`.
   `challenge` is the string from step 2. The other four are the assertion's `rawId`,
   `response.clientDataJSON`, `response.authenticatorData` and `response.signature` (DER), each
   base64url.
5. The Mac uses each challenge once. It checks that the challenge is for this call and this phone
   and has not expired; that the credential id is the phone's; that `clientDataJSON` has type
   `webauthn.get`, this challenge and origin `https://relay.enclavis.io`; that the authenticator
   data starts with SHA-256 of `relay.enclavis.io` and has the user present (1) and user verified
   (4) flags; and that the ES256 signature over `authenticatorData || SHA-256(clientDataJSON)`
   checks with the stored key. Then it resumes the call once, with the envelope less `presence`.
   Anything else gets `403` `phone_presence_refused`, and the phone starts again at step 1.

The `phone_actions` rows of a resume with an assertion have operation
`control:invocations.resume with passkey`. The Mac keeps the passkeys in `phone_passkeys`
(`device_id`, `credential_id`, `public_key`, `added_at`) and the challenges in memory only, so a
restart of Connect drops open challenges.

Connect runs its own OpenCode server for this: `opencode serve --hostname 127.0.0.1 --port 0`,
with a fresh 32 byte password, the owner's HOME and the three value probe environment, plus
`npm_config_audit=false`. On first use OpenCode installs its plugin package into its config folder
with npm inside its own process, and on a cold npm cache npm's audit of that install holds the
server for minutes, so it answers nothing. OpenCode never reads the audit. The server
starts on the first phone request, checks `/global/health` on OpenCode 1.x or `/api/info` on 2.x,
and that the version is at least the OpenCode adapter's floor, with no upper bound. On 1.x Connect reads the server and gives the phone
2.x shapes; on 2.x the server already speaks them, so Connect passes them through with the session
ids and folders mapped, and provider settings left out. A 2.x server loads a folder's models in
stages and sends `provider.updated`, `model.updated` and `agent.updated` after each stage; Connect
passes these on, so the phone reads the catalog again. The server stops after ten idle minutes
or when the switch goes off. If OpenCode is missing or older than the floor, the phone gets `503` `agent_unavailable`.

Connect writes the server down in `opencode-serve.json` in its data folder: the pid, the start time
and command line the system shows, and the port. When Connect starts, and before it starts a
server, it stops the recorded process only if that pid still has the same start time and command
line, then deletes the file. So a server a crashed Connect left behind does not stay running. On
macOS and Linux the start time and command line come from `ps`. On Windows they come from Windows
PowerShell `Get-CimInstance Win32_Process` (`CreationDate` in UTC and `CommandLine`).

## The ledger

Table `phone_actions` is append only. Triggers refuse every update and delete. Each phone request,
a read too, writes two rows: one before the Mac acts and one after.

| Column | Meaning |
|---|---|
| `seq` | order |
| `at` | time |
| `device_id` | the phone |
| `stage` | `asked` before the Mac acts, `answered` after |
| `operation` | the route name, such as `session.prompt`, `control:invocations.resume` or `refused` |
| `target` | the session, permission, folder or path |
| `body_sha256`, `body_bytes` | digest and length of the body the phone sent |
| `status` | the HTTP status, on `answered` rows |

The rows never hold the body itself.

## The relay on the box

`packaging/nginx/relay.enclavis.io.conf`: nginx on `127.0.0.1:8002` behind the Cloudflare tunnel,
`server_name relay.enclavis.io`. `/relay` and `/health` go to the relay process on
`127.0.0.1:8795`, which runs as `enclavis-connect relay --host 127.0.0.1 --port 8795`. Port 8795 is
the deployed value. `/` serves the phone build. The orchestrator deploys it.
