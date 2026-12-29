# Connect features and their journeys

Every feature a person can use, the journey that proves it, and whether that journey exists.
A feature is not done until its journey is listed here as covered and passes in `pnpm ual`.

Status: **covered** means a journey drives the feature through a real surface and checks what the
person sees. **missing** means no journey does yet. Setup steps do not count as coverage.

Totals: 146 covered, 56 missing, 7 pending live evidence.

Run `brain-live`, `shared-codex-multipart` and `live-handoffs` individually in fresh private directories with the approved packaged daemon digest, isolated credential namespace and delegated Astra. They are excluded from the default suite. Reset, service install and signed desktop install rows need `production-live.mjs`, run standalone on a disposable VM only. A skipped journey or unsupported native transcript shape leaves the feature pending.

## Owner terminal (enclavis-connect)

| Feature | Command | Journey | Status |
| --- | --- | --- | --- |
| Turn session reading on for a project | `brain sessions on` | session-import | covered |
| Import a past session into another harness | `brain import` | session-import | covered |
| Refuse a session from another project, or with reading off | `brain import` | session-import | covered |
| Pick the models Brain writes and shortens notes with, in Brain settings or the terminal, go back to the default, and a model Connect cannot serve is refused with a plain line | Brain settings, `control memory.change` | brain-sync | covered |
| Pair the Enclavis team cloud as a cloud device: it pulls Brain's changes by cursor (pages, resume, reset, forget, forget all), sends the PA's turns once each, moves a member's items in once with no duplicates, gets private agents' notes with mode private and Personal notes with no project, reaches nothing else, and stops on Remove. A phone reads Brain and forgets with no ask; a looser mode takes the window's yes. Brain says when it last synced | `devices pair --kind cloud`, Brain, `control memory.change` | brain-sync | covered |
| Brain keeps every turn it learns from and each item cites its turns (turnId, sessionId, locator turn://). The cloud gets every item and turn, Personal and private too, each with origin and mode, a turn before the item citing it, secrets as [secret]. Sync Brain with Enclavis, on by default, pauses brain.changes and refuses brain.apply when off, and resumes from the cursor. brain.apply takes the cloud's items and turns once, ignores this Connect's own and never sends them back. brain.import keeps the cloud's itemId and origin and never sends the item back. When the reflector merges away an item the cloud sent, the forget names the cloud's id. memory.read by turnId gives a kept turn with its project folder; memory.read gives each item its syncItemId and its sources with locators; turns carry projectFolder and projectLabel both ways; paused brain.changes says how many changes it holds; forget and forget all drop turns | `control memory.read` (turnId), `control memory.change` (op cloud_sync), brain.changes, brain.apply, brain.import | brain-cited-turns | covered |
| Brain learns from a Codex session started through the app, with its developer notes and app context between the folder and the prompt: the session gets its project, a git folder by its repository and a plain folder by its real path, and keeps its turns with items citing them | Codex app server on the loopback stand in | brain-codex-folder | covered |
| Brain learns from a Gmail and a Google Calendar the Enclavis team cloud offers: on by default, 7 days back, then only what changed, a page at a time until a run's time is spent, going on from the kept page token; each mail or event joins the queue once as Personal and syncs to the cloud as Personal; the cloud may send items itself with brain.observe service; turning a source off stops its reads at once | `control memory.change` (op source), `control memory.read`, brain.observe | brain-sources | covered |
| memory.sources shows each source's progress with counts only: reading, learning, following, paused or failed; found (ids that are or will be items), read, observed, waiting and notes, with the newest note, foundDone and firstReadDone. A provider 429 or 5xx keeps what was read, waits for Retry-After or a growing wait, then reads on; no model pauses each source; the fetch log holds no address; the linked web may read it | `control memory.sources`, the linked web | brain-source-progress | covered |
| Brain is split by workspace: a harness call with X-Enclavis-Workspace reads that workspace's notes and the own notes, never another workspace's, and its turns and the notes learned from them land in that workspace; a call with no workspace reads and learns as own. brain.apply takes scope on upserts and turns (a missing scope keeps the stored one, a bad one is refused as invalid), brain.changes sends each item and turn with its scope, and scope_revoked drops that workspace's items, kept turns and waiting turns without sending the deletions back | harness model call (X-Enclavis-Workspace), brain.apply, brain.changes | workspace-brain | covered |
| brain.changes says which connected service item an agent opened: a `source` op {connectionId, service, itemId, at, how: opened}, ids only, for each mail_read or drive_read Google answers with a 2xx; none for listing, searches or failed reads; Sync Brain with Enclavis holds it while off and sends it when on; a connected services turn carries source {connectionId, service, itemId} | brain.changes, Google tools in OpenCode, `control memory.change` (op cloud_sync), brain.observe | brain-source-ops | covered |
| Brain learns quiet harness sessions while its daily spend has room: each call is held at the price that can apply to its prompt, the reflector reads the notes only past 40,000 tokens in batches bounded by tokens not by a count, each call is shown up to 40,000 tokens of notes, a reflector answer with no notes is logged, later sessions are still learned and the observer is shown the topics already in use | `control memory.change` (op spend, op model), `control memory.read` | brain-spend-hold | covered |
| Brain's notes are read from the provider's prompt cache on the next call of a conversation in Chat, Responses and Messages, on the owner's own model; when a note is forgotten between the calls the cache stops before the notes | model door, `control memory.change` (op forget) | brain-prompt-cache | pending live evidence |
| Each use of a key or a leased token from Enclavis is kept with whose key, service, when, where, who ran it and the tool, never a value. The team cloud pages them by cursor; the member's web is refused. Activity says "Used Acme Books key from Enclavis" | `control activity.key_uses`, Activity | key-uses | covered |
| Serve the Enclavis assistant's eight Google tools (mail_search, mail_read, mail_send, mail_archive, calendar_events, calendar_add, drive_search, drive_read) on a Google account the team cloud offers, with the cloud's descriptions, input schemas and answers, each call with only the leased token. The team cloud asks connect.status for the Google tools Connect serves now; the member's web is refused | `control connect.status`, code mode, Activity | google-tools | covered |
| Read Activity | `log` | session-import, harness-asks-connect | covered |
| Open the window with a one time link | `link` | repair-progress, harness-asks-connect | covered |
| See what waits for approval | `status` | harness-asks-connect | covered |
| Allow a waiting call once | `control invocations.resume` | harness-asks-connect | covered |
| Repair a harness and read its progress as plain text, or as JSON with `--json` | `control agents.attach`, `control agents.progress` | repair-progress | covered |
| A failed Repair says what the owner's model proposes, and a fix that is not on the list is refused | `control agents.progress` | repair-doctor | covered |
| Read the problem report a failed Repair filed | `report list` | repair-doctor | covered |
| Deny a waiting call, also after the harness has waited two and a half minutes | `control invocations.resume` | harness-asks-connect | covered |
| Always allow a waiting call from the waiting list, so the same call runs with no card next time | `waiting reply always` | harness-asks-connect | covered |
| Add a model provider | `control connections.add` | none | missing |
| Add a tool source (OpenAPI, MCP, A2A card) | `control connections.add` | none | missing |
| Attach a harness for Connect's tools while Connect has no model | `control agents.attach` | attach-own-model | covered |
| Attach a harness with a Connect model | `control agents.attach` | pi-tool-call, kimi-tool-call | covered |
| Update a harness | `control agents.update` | none | missing |
| Import connections from a harness | `import` | none | missing |
| Model request log | `model-log` | none | missing |
| Guided setup | `setup` | none | missing |
| Sign in to Enclavis | `sign-in` | none | missing |
| Projects: add, list, use, rename, remove | `projects` | none | missing |
| Problem reports: list, show, send, settings | `report` | none | missing |
| Rules | `rules` | none | missing |
| Feedback | `feedback` | none | missing |
| Logins: find the logins browsers keep and import them | `logins find`, `logins import-from` | logins-browsers, logins-firefox | covered |
| Logins: keep imported browser logins in sync, with deletions shown first in Activity | `logins import-from`, `logins sync` | logins-browsers | covered |
| Logins: wait for the Passwords export, import it and delete it | `logins export passwords` | logins-export | covered |
| Logins: import a file, with passkeys from a Bitwarden export | `logins import` | logins-export | covered |
| Logins: let logins run without asking | `logins allow-all` | logins-browsers | covered |
| Logins: read Firefox profiles, with the primary password on standard input | `logins import-from --primary-password-stdin` | logins-firefox | covered |
| Logins vault: lock, always, ask, Chrome export | `logins` | none | missing |
| Skills: create, install, edit, check, roll back | `skills` | none | missing |
| Built tools: add from GitHub, check, edit | `tools` | none | missing |
| MCP server for a harness | `mcp` | none | missing |
| Docs | `docs` | none | missing |
| Credentials | `credentials` | none | missing |
| Doctor | `doctor` | none | missing |
| Run a harness with memory, correct and forget decisions, then restart and learn selected history | `run`, `brain learn` | brain-live | pending live evidence |
| Share public Codex turns and refuse a private multipart turn | `sessions link`, `sessions read` | shared-codex-multipart | pending live evidence |
| Claim work, exchange private group handoffs and revoke project access | `run`, `brain sessions` | live-handoffs | pending live evidence |
| Room wake: projects, levels, proposals, undo | `room-wake` | none | missing |
| Harness access token | `token` | none | missing |
| Delegate this Connect's models: issue, list, revoke, let it end; it reaches models only | `control tokens.change`, `control tokens.read` | model-delegation | covered |
| Delegate with one command: the window's Approve or a headless --confirm; the credential goes only into a 0600 file; Decline gives nothing | `delegate`, `delegate list`, `delegate revoke` | delegation-ask | covered |
| Delegate from the linked Enclavis web with no press: tokens.change delegate over the link answers approved with the credential once, capped to one hour; the credential lists the models; Activity names the link and who asked; an ordinary phone is refused and a program on the Mac still waits for the window; revoke over the link ends it | Enclavis web link, Connect window, `delegate` | linked-web-delegation | covered |
| The linked Enclavis web runs the window's actions: providers.read says which plan sign ins can finish from the web and names the plan profile of each agent way, matching found sign ins; the snapshot over the link names the computer as its owner named it; a model added with a key over the link applies with no press and reads back; a device code plan sign in answers the page and code to show, again on the next commit, and the Mac opens nothing; a ChatGPT or Claude plan sign in is refused, sign in through the agent; the relay stays on the Mac; logins.read has no secret; a login change asks for the passkey; an ordinary phone is refused each as before | Enclavis web link, `providers.read`, `connections.snapshot`, `connections.add`, `logins.read`, `logins.change` | linked-web-seat | covered |
| Delegate with no end: `delegate --no-end` lasts until the owner revokes it; it is refused with `--hours` and under a Trust token lifetime cap; the saved message, `delegate list`, the window's ask and Models say until you revoke it; revoke ends it; a null lifetime over the Enclavis link still lasts one hour | `delegate --no-end`, Connect window, Models, Enclavis web link | delegation-ask, linked-web-delegation | covered |
| Each model answer carries what Connect charged for it in usage.enclavis, the same number spend and the ledger record; a model with no price says null and why | model door, `control invocations.usage` | usage-cost | covered |
| A harness reads its plan limits from Connect with its own model key: GET /v1/limits answers ProviderLimitsV1 for the plans its models run on; no key is 401 | model door `/v1/limits` | codex-limits | covered |
| Harness port and proxy | `service get`, `service set` | none | missing |
| LAN dashboard: on, off, pair, remove | `lan` | none | missing |
| Remote access and relay | `remote`, `relay` | none | missing |
| A cloud guest pairs a second data folder as a device of the Mac, runs `remote run` on loopback only, and drives the Mac browser through /mcp with the 0600 token. At reach reads a browser call is refused, `devices reach full --confirm` lets it run with no ask and Activity says the setting allowed it, ask_changes turned back on for the device makes it wait for the owner until reach full again, and with the Mac stopped a call fails at once with `mac_unreachable` | `remote pair`, `remote token`, `remote run`, `devices reach`, `control trust.change` | mac-reach-guest | covered |
| Phone remote: point at the relay, turn on, pair a phone and confirm its six digits | `devices relay`, `devices phone on`, `devices phone pair`, `devices phone confirm` | phone-remote | covered |
| Phone keep awake: on by default, the Mac holds a power only sleep stop while a phone is paired and the remote is on, and `awake off`, `awake on` and the remote off change it at once | `devices phone awake on`, `devices phone awake off`, `devices phone off` | phone-files | covered |
| Devices and sets | `devices`, `sets` | none | missing |
| Team: invite, uninvite, roles | `team` | none | missing |
| Rotate the device key | `rotate-key` | none | missing |
| Reset | `reset` | `production-live.mjs` (unsafe database and backup path refusals, opt-in CLI reset after preserving removal) | pending live evidence |
| Install, start, stop, upgrade, roll back, uninstall the service | `install`, `start`, `stop`, `upgrade`, `uninstall`, `service` | `production-live.mjs` (standalone, disposable VM only) | pending live evidence |
| First start claims a new data folder, also when the local folder check is slow, and a failed check names its cause | connectd start | data-folder-check | covered |
| Signed desktop install and upgrade, Mac app recovery | `scripts/install.sh`, `product.update` | `production-live.mjs` (standalone, disposable VM only) | pending live evidence |

## Harnesses

| Feature | Surface | Journey | Status |
| --- | --- | --- | --- |
| A harness asks Connect in plain words and uses a connected tool | OpenCode on its own free model | harness-asks-connect | covered |
| A tool that changes things waits for the owner and runs once when allowed, also after two and a half minutes, with OpenCode on its one call the whole time | OpenCode, owner terminal | harness-asks-connect | covered |
| A harness with its own model uses Connect's tools while Connect has no model | OpenCode on its own free model | attach-own-model | covered |
| An imported session shows in the harness's own list and resumes | OpenCode, Pi | session-import | covered |
| A past Claude Code or OpenCode session imports into Codex as a rollout with the notice and no secret, the phone's session list shows it under Codex, and with session reading off the import is refused | Codex, `brain import`, phone web app | session-import-codex | covered |
| Connect sees a harness's own tools, and Activity lists each call with its result | OpenCode on its own free model | harness-own-tools | covered |
| Taking Connect's hook out of a harness shows in Activity and on its card | OpenCode | harness-own-tools | covered |
| With the phone remote on, a harness's own ask waits in Connect and its call runs once when allowed | Claude Code hook input, owner terminal | harness-own-asks | covered |
| With the phone remote off, a harness's own ask goes to its own prompt at once, with no card | Claude Code hook input, owner terminal | harness-own-asks | covered |
| Turning the phone remote off hands a waiting own ask back to the harness at once | Claude Code hook input, owner terminal | harness-own-asks | covered |
| The waiting list shows a held own ask with its harness, tool, plain words, start and hold end, and offers once, Always allow for that kind of call, or deny | Claude Code hook input, owner terminal | harness-own-asks | covered |
| A held own ask denied from the waiting list is refused and leaves the list | Claude Code hook input, owner terminal | harness-own-asks | covered |
| A harness's own ask nobody answers gives no decision in time | Claude Code hook input | harness-own-asks | covered |
| Codex's own tools seen with no setup in Codex: Connect trusts its own hook and nothing else | Codex on the loopback stand in | harness-own-tools-codex | covered |
| A Connect update that moves its helper writes its Codex hook anew in the same place, trusted again with no old trust left | Codex | harness-own-tools-codex | covered |
| Detaching Codex takes Connect's hook and its trust out of Codex, with no empty trust table left | Codex, owner terminal | harness-own-tools-codex | covered |
| In a teammate's held chat (the runner's scratch/held/<chat id>), Connect refuses every tool server call but the runner's own t3-code, enclavis-cloud and enclavis-swarm, Connect's own tools too, and a lookalike such as enclavis-swarmx, says why in plain words and lists the refusal in Activity. Shell calls and the same calls outside a held chat are not refused | Claude Code and Codex hook input, OpenCode plugin, owner terminal | held-folder-refusal | covered |
| In real OpenCode 2.5.1 and 1.18.30, a model's call in a teammate's held chat to Connect's own search, or to the owner's own tool server, fails with Connect's refusal and never runs, and so does a call with no tool name. The runner's cloud and swarm servers' calls run. On 2.x these servers are reached from OpenCode's execute program, which runs: OpenCode hands Connect's plugin each call inside it by its own name and folder. The same calls run outside a held chat | OpenCode 2.x and 1.x on the loopback stand in, owner terminal | held-folder-opencode | covered |
| A Codex or Claude Code attach made before Connect had its hook gets the hook on the next start, said once in Activity, and a restart says nothing again | Codex on the loopback stand in, Claude Code settings, owner terminal | codex-hook-stranded | covered |
| A hook the person took out after it was in place stays out, said once | Codex, Claude Code settings, owner terminal | codex-hook-stranded | covered |
| The Enclavis runner starts Codex's app server through Connect: the runner's own settings arrive, stdout holds only Codex's JSON-RPC, a stop reaches Codex and its exit comes back, and Connect's hooks see the session | Codex app server on the loopback stand in | codex-apps | covered |
| ChatGPT apps are off in a Codex session Connect starts | Codex app server | codex-apps | covered |
| A Codex call to Gmail through ChatGPT shows in Activity in plain words | Codex hook input | codex-apps | covered |
| Connect refuses a Codex setting or profile that would move the model route, and says why in plain words | Codex app server | codex-apps | covered |
| Always allow on a harness's own ask lets that harness make that kind of call with no card and no prompt of its own, while another harness is still asked | Claude Code hook input, Codex, owner terminal | harness-always-allow | covered |
| Never ask, allow everything lets every kind of call from every harness through with no card, and Activity says the setting allowed it | Claude Code hook input, Codex, owner terminal | harness-always-allow | covered |
| Turning Never ask off brings the asking back | Claude Code hook input, Codex, owner terminal | harness-always-allow | covered |
| Something edits Connect's own lines in a harness, and the next call still works: Connect puts them back with no restart, and Activity says so. When it cannot write them, the harness needs Repair | OpenCode, owner terminal | settings-restore | covered |
| OpenCode keeps working across a Connect restart: its plugin loads in a new project while Connect is down, and once Connect is back calls answer on the same OpenCode server, with no OpenCode restart | OpenCode 2.x server | opencode-connect-restart | covered |
| A Connect restart writes neither OpenCode file when its bytes already match, also after the owner edits beside Connect's lines | OpenCode 2.x | opencode-connect-restart | covered |
| With no pass to be had, an OpenCode call gets Connect's grant error. Once the pass helper works again, the same OpenCode server answers and connects Connect's tools | OpenCode 2.x server | opencode-connect-restart | covered |
| OpenCode's background service turns Connect's plugin off and keeps it off while the plugin file stays the same: chats get Connect's grant error, and Connect's status says OpenCode needs repair. With Connect's harness watch off, it does not say so | OpenCode 2.x service, owner terminal | opencode-fix | covered |
| Claude Code's own tools seen in a live Claude Code run | Claude Code | none | missing (needs the owner) |
| A harness chats through a Connect model | OpenCode, Pi | none | missing |
| Pi attached to Connect uses a tool, with Pi on its one call while the owner takes two and a half minutes to allow it | Pi 1.x | pi-tool-call | covered |
| Kimi Code attached to Connect uses a tool | Kimi Code 2.x | kimi-tool-call | covered |
| Hermes attached to Connect uses a tool, on the gateway its checks started and on one the person started | Hermes 1.x | hermes-tool-call | covered |
| Codex attached to Connect uses a tool, on a Mac user with no default keychain, with Codex on its one call while the owner takes two and a half minutes to allow it | Codex 0.177.x | codex-tool-call | covered |
| Droid attached to Connect uses a tool. Connect hosts Droid with no --auto flag, so Droid asks before each of its own commands and changes, and Connect answers; Connect still holds its own change calls for the owner. The attach logs no failed check, and a model that skips the tool check fails the attach | Droid 1.x | droid-tool-call | covered |
| A Droid command of a kind the owner's setting allows runs with no ask, and Activity says the setting allowed it | Droid 1.x | droid-asks | covered |
| With that kind set to ask, Droid's ask waits for the person in Connect, and Deny blocks it | Droid 1.x, owner terminal | droid-asks | covered |
| A Droid change to a file outside the project asks the person, even with every kind allowed. Its card offers only Allow once and Deny, of one width, in light and dark | Droid 1.x, owner terminal, Connect window | droid-asks | covered |
| A schedule wakes Droid in its folder. Connect hosts the wake too, so its ask to run a command waits for the person past the wake's two minutes, and Allow once lets it run | Droid 1.x, owner terminal | droid-asks | covered |
| Droid asks the person its own question. It waits in the Connect window, and the answer the person picks reaches Droid | Droid 1.x, Connect window | droid-asks | covered |
| Droid's own question waits on the phone as a form when the remote is on, and the answer typed there reaches Droid. With the remote off, it shows on the Mac's Home only | Droid 1.x, phone, Connect window | phone-droid-question | covered |
| A Skill added in Connect reaches an attached harness at a new version | Pi 1.x | pi-tool-call | covered |
| Claude Code, Codex and other harnesses attached to Connect | each harness | none | missing |
| A harness saves a new login straight into Logins | OpenCode on its own free model | logins-save | covered |
| A program saves a login, then waits on its use; after Allow it runs again and the save is not made twice. Nothing on disk keeps the password | OpenCode's side, connect command line | logins-save-direct | covered |
| A harness uses a login that a browser sync changed | connect command line as OpenCode | logins-browsers | covered |
| Cross harness session threads | harness lists | none | missing |
| Connect updates a harness by itself to the newest proved version, and shows it in Activity | OpenCode from npm, owner terminal, Activity | harness-update | covered |
| Connect keeps a folder of typed, read only files, one for each tool a harness may call, and the harness reads it with no setup step | OpenCode, tools folder | tools-folder | covered |
| A program imports tool files from the folder and each call runs through Connect, shown inside code in Activity | OpenCode, connect execute | tools-folder | covered |
| A tool file call that changes things waits for the owner, runs once when allowed, and ends plainly when denied | connect execute, connect resume, owner terminal | tools-folder | covered |
| A narrower scope removes a tool's file, and a program that still imports it is refused | owner terminal, connect execute | tools-folder | covered |
| Token cost of the folder view against every tool listed: the same task three times in each mode on each model, median steps and tokens compared, runs stopped by a provider limit counted as void | OpenCode 2.x on the owner's GPT 6.2 Sol and GPT 6 Luna through a delegation, or on two free models without one | tools-folder | covered |
| A harness with code mode off sees every tool listed and the tools folder named beside the list, not in its place | OpenCode, Connect's own address | tools-folder | covered |
| With no setting changed, a harness gets code mode with the tools folder named in its instructions | OpenCode 2.x, Connect's own address | tools-folder | covered |

Connect attaches OpenCode with its own code mode off for Connect's tools. With it off, the folder view is cheaper in total on the median for both models. So code mode with the folder stays the default. When the owner turns code mode off, every tool is listed and the folder is named beside the list.
Median total tokens over three runs, for the same task, in run e6 on 13 December 2026:

| Model | Folder view | Full list |
| --- | --- | --- |
| GPT 6.2 Sol | 15,172 | 24,862 |
| GPT 6 Luna | 12,716 | 21,111 |

Both models answered in every run, in two steps on the median in each mode.
Run e7 gave the same result: 15,166 against 24,861 on GPT 6.2 Sol, and 12,708 against 21,110 on GPT 6 Luna.
The earlier run e5 found the full list cheaper. That run was skewed. OpenCode 2.x put Connect's tools inside its own code mode, so they were wrapped twice. e5 does not count.

## Connect window

| Feature | Page | Journey | Status |
| --- | --- | --- | --- |
| Setup guide: skip | Home | repair-progress | covered |
| Discovery, same-process install return, keyboard, window sizes, provider cancellation, Skip and Resume | Home | m8-live.mjs discovery | missing (same-process discovery awaits packaged run) |
| Waiting, partial grants, failed check and recovery | Home, Account | m8-live.mjs hosted, failed | missing (needs isolated live account) |
| Guided single-app setup, first prompt, real reply and matching successful usage | Home, Usage | m8-live.mjs first | missing (needs isolated live provider and operator) |
| Connection without harness access, keyboard picker, cancellation and saved read-only access | Connections | m8-live.mjs pick | missing (needs isolated connection and operator) |
| Unticked plan, expired sign-in, model without apps, rescan, pause and disabled models | Home, Models | m8-live.mjs plan, expired, provider, models | missing (needs isolated live provider) |
| Rejected provider key, cleared form and successful retry | Home, Add OpenAI | m8-live.mjs retry | missing (needs disposable provider and operator) |
| See each model delegation, when it ends and its calls, and revoke it | Models | delegation-ask | covered |
| A waiting call shows on Home, and the browser tab says to answer in the app | Home, review sheet | harness-asks-connect | covered |
| Repair a harness, watch each step and the changed file | Harnesses | repair-progress | covered |
| Every sheet and confirm covers the whole window, centred with its title on top, wherever the page that opens it sits. Close and Keep it shut it and change nothing, and each safe confirm has its effect | Settings, Permissions, Models, Harnesses, Built tools, Activity, Brain | web-sheets | covered |
| A failed repair puts the file back | Harnesses | repair-progress | covered |
| A harness that stopped using Connect shows a Fix card on Home with the cause, and Needs attention on Harnesses. Fix runs Repair, which stops the harness's background service, and the next chat answers with no restart by hand | Home, Harnesses | opencode-fix | covered |
| A harness window that Connect keeps refusing shows the same Fix card. One refusal shows no card, and the card goes when the harness works again by itself | Home | harness-refusals | covered |
| A Repair whose own steps fail asks the owner's model for one fix from a short list, with keys, emails and home paths taken out. The window shows the proposal, Apply runs it and tests again. A repair that passes asks no model | Harnesses | repair-doctor | covered |
| Setup guide: set up all | Home | none | missing |
| Allow, always allow or deny in the Connect app | review sheet | none | missing (needs the desktop app window) |
| Install OpenCode or Codex with one press on a Mac that has neither: Connect fetches the pinned official npm packages, checks them against the pinned integrity, finds the pinned version and moves the row to this Mac as Not attached. A package npm sent changed is refused, Connect says it could not finish, and nothing is left in its folder | Harnesses | harness-install | covered |
| Attach a harness | Harnesses | none | missing |
| Start a harness in a terminal | Harnesses | none | missing |
| Add a provider, enable models, pick a model, route models | Models | none | missing |
| Add, edit, recheck, reauthorize and disconnect a connection | Connections | none | missing |
| Tool scope, hold sends, debug log | Connections | none | missing |
| Skills: add, enable, import | Skills | none | missing |
| Packages: add, install, copies | Packages | none | missing |
| Built tools: add, trial, run, restore, data, screens | Built tools | none | missing |
| Activity page and undo of calls | Activity | none | missing |
| A harness update shows in Activity | Activity | harness-update | covered |
| Turn harness updates off | Settings | harness-update | covered |
| Brain: memory and past sessions | Brain | none | missing |
| Permissions: preview and change trust | Permissions | none | missing |
| Usage, plan limits, export and share card | Usage | none | missing |
| Find my logins: each place with its logo, count and tick | Logins | logins-browsers, logins-firefox | covered |
| Saved logins follow a browser with no press | Logins | logins-browsers, logins-firefox | covered |
| Waiting for the Passwords export, and the note on Apple passkeys | Logins | logins-export | covered |
| Import press for ticked places, and the Firefox primary password sheet | Logins | none | missing (needs the desktop app window) |
| Settings: network, API, LAN, telemetry, command line, updates | Settings | none | missing |
| Account: Enclavis sign in and out | Account | none | missing |
| Diagnostics | Diagnostics | none | missing |
| Needs attention list | Needs attention | none | missing |
| Schedules | Activity | none | missing |
| Workbench and workspaces | Workbench | none | missing |
| MCP apps | in chat surfaces | none | missing |
| Shared presentation surfaces | Workbench | none | missing |
| Browser tool setup | Settings | none | missing |
| Community and feedback | Settings | none | missing |
| Pause Connect, hold and undo removals | Home, Settings | none | missing |

## Other surfaces

| Feature | Surface | Journey | Status |
| --- | --- | --- | --- |
| LAN dashboard in a phone browser | phone web app | none | missing |
| Phone remote: pair with a passkey, see sessions with their harness logo, open a thread, send a follow-up that streams with its tool rows, Stop, and allow a shell command with the passkey | phone web app | phone-remote | covered |
| Phone remote: a harness's own ask held for the phone shows as the waiting dot on its session's one row, opens with that session, says what the harness wants with the command on its own line, has a countdown and two buttons of one width, Allow once with the passkey runs it, Deny blocks it, and the remote off hands the ask back at once | phone web app, Claude Code hook input | phone-held-asks | covered |
| Phone remote: a program's delegation ask reaches the phone with Connect's own line and Decline and Approve of one width, Approve with the passkey saves the 0600 file and Activity names the phone, a wrong digest and a replayed passkey answer are refused, Decline with the passkey writes nothing, a window Approve first clears the phone, and with the remote off the ask stays in the window | phone web app, `delegate` | phone-approve | covered |
| Phone remote: pair your phone from the Connect window. The quiet Home line opens one sheet with a QR code the phone reads off the screen, a countdown and a box for the six digits, with no link shown as text. Wrong digits and an expired code are refused, the right ones pair and the phone lists sessions, Settings, Phone lists it and Remove unpairs it, Activity shows both, and `devices phone pair` with no --confirm points at the window | Connect window, phone web app, `devices phone pair` | phone-pairing | covered |
| Phone remote: rename a session with a long press, find project files and folders with @ and send them, archive and bring back a session with Command Shift S, and plain refusals for a search or file outside any project and for attachments | phone web app | phone-files | covered |
| Phone remote: an OpenCode prompt for a kind of call the owner's setting allows is answered by Connect and never reaches the phone, Activity says the setting allowed it and names the session's project folder, the prompt reaches the phone again with that kind turned off and a call denied there shows in Activity as denied, and a file outside the project still asks with everything allowed | phone web app, OpenCode | phone-ask-categories | covered |
| Phone remote, Codex: a past Codex thread shows under the Codex logo, opens, takes a message, asks to run a command outside its sandbox and runs it after Allow once with the passkey, and a long answer stops with Stop | phone web app | phone-codex | covered |
| Phone remote, Pi: a past Pi session shows under the Pi logo, opens, takes a message that runs a shell command, and a long answer stops with Stop | phone web app | phone-pi | covered |
| Phone remote, Claude Code: a past Claude Code session shows under the Claude logo, opens, takes a message run as a headless turn, and a long answer stops with Stop | phone web app, stand in claude | phone-claude | covered |
| Sealed WebSocket: a web app paired over the relay opens a WebSocket with createSealedWebSocket to a loopback service Connect was told of, text and binary over 60,000 bytes come back whole, it closes cleanly both ways with code and reason, a path or service Connect was not told of is refused with 403 and never reached, a dropped link ends the service's connection, with no setting every WebSocket is refused, a web app paired with no owner name is listed under the name it offers while an owner's name wins, a web app removes itself with forgetDevice (even with the phone remote off) and leaves a second paired web app untouched, and a web app cannot remove another device | web app, `devices phone confirm`, `devices phone pair --name`, `devices phone off` | sealed-websocket | covered |
| Web settings: the Enclavis web, paired as a phone with no passkey, reads trust, connections, models, approvals and notices with controlAction; a change of model, model on or off, trust setting or agent approvals only asks the owner, named for Enclavis web in Connect's words in the window and its notice; Approve runs it, Decline changes nothing, Activity names the device and who answered; the outcome reads once; credential changes are refused; with no seat a change is declined at once; an unanswered ask expires after five minutes; phone remote off refuses; removal in the window ends the link; the web reads usage for a day range with invocations.usage, with the reported cost per day, per agent and per model and unpriced answers counted as no_price or no_usage | web app, Connect window, `devices phone off`, `devices phone on` | web-settings | covered |
| Cloud pairing: the Enclavis web, paired as a phone, pairs the team cloud with devices.pair_cloud and only the cloud's public key; the cloud, a Node 24 server with sealed-link-web, links with its own private key and reads brain.changes; a second pairing replaces the first, which is refused as removed; the cloud cannot pair a cloud or read usage, a malformed key, an extra field and a key already paired are refused with a plain line, and the terminal does not know the action; Settings, Phone lists Enclavis team cloud and Remove stops its sync; Activity names the web that paired it | web app, Connect window, Node 24 server | cloud-pair | covered |
| Cloud source: before the Mac trusts the team (devices.team trust from the web) a pass is refused; then the linked team cloud sends sources.pass, on the origin of the pinned member list address, over its sealed link and Connect adds the cloud's own tools as an MCP source with the pass as its bearer; a code mode program's calls carry one clientRequestId with ordinals 1, 2; a call that waits for a person's yes gets EnclavisApprovalRequiredV1 whole, asks.settled approve sends it again with the same run and ordinal (at once, or later by itself), deny gives the decline; with Ask before changes on, Connect holds each call for its owner and the cloud gets nothing until Allow, then the same run and ordinal, and nothing after a decline; a newer pass replaces the held one; the web, a local program, another team, an other origin url, a wrong path, an expired pass and a missing workspace are refused; ending the link removes the source and its pass, and no file of the run holds a pass | Node 24 server (stand in cloud), Other MCP app | cloud-source-link | covered |
| Link Enclavis: one press on the first run, Home or Settings, Phone makes a one time pairing link, turns the phone remote on, and opens https://app.enclavis.io/#connect-link= with the link encoded whole; the web reads it, pairs as Enclavis web with the six digits typed in the window, links and reads Connect, a window only change is refused, the same link cannot pair twice, Home stops offering it, and Activity shows the remote going on and the pairing | Connect window, web app | link-enclavis | covered |
| Companion mode: a Connect not linked to Enclavis first offers Link Enclavis, with Use Connect on its own opening the first run as before and remembered; linked, the window is the companion with what it is linked to, whether this computer is ready, Open Enclavis, Unlink and Show full Connect; the Anthropic card offers Sign in with Claude, which runs Claude Code's own claude auth login (a stand in claude here), opens its sign in page and takes the code back; the linked web's connections.snapshot lists Claude Code and its models only once Claude Code is signed in | Connect window, web app, stand in claude | companion-mode | covered |
| Companion link state: linked over the relay, the companion shows the Updates row from Settings with Go back to a kept version and Check for updates, every press whole inside its card at each window size Connect uses; Last reached keeps up with the clock while the window stays open; full Settings says Linked to Enclavis with Open Enclavis and Unlink, never Link Enclavis; a hard stop keeps the last contact at most 90 seconds old; Unlink in Settings drops the link and the row offers Link Enclavis again | Connect window, web app, relay | companion-link-state | covered |
| Pair the Enclavis web again with the same key: a web removed in Connect pairs again under its old device id with reads only, none of its old passkey or role, and Activity shows the pairing; a second tab pairs while the first is live with no second row, and both tabs read Connect; removal still ends both; a phone with a key paired as the team cloud is refused with a plain line and stops waiting | `devices phone confirm`, web app | pair-same-key | covered |
| Stale Enclavis link: Connect keeps when each paired device last held its link, counts a live link as now, and reports each device stale once it has not reached Connect for a day; Home shows the Link Enclavis line again only when every Enclavis web is stale, naming the last day one reached it, with the same button; a live link is never stale whatever its record says; a second browser that links keeps the first; a relink retires only the stale webs, so a browser that still links keeps its link and reads Connect, the retired key is refused as removed, and Activity shows Removed a phone | Connect window, web app | stale-enclavis-link | covered |
| Relay listen heartbeat: when the path between Connect and its relay dies with no close, as a dropped NAT mapping does, the relay drops the silent listener and a paired web's dial is told the Mac is offline; Connect notices on its own within 75 seconds, dials the relay again on the same route, and the web dials, links and reads Connect again with no action on the Mac | web app, `devices relay` | relay-listen-heartbeat | covered |
| Relay wake: after Connect sleeps with its timers stopped and its relay flows black holed, as a cloud computer restored from its snapshot does, Connect listens on its main route on the public relay again within 2 seconds of the wake, a paired web's dial connects and the web reads Connect | web app, `devices relay` | relay-wake | covered |
| Relay slow accept: a paired web's dial that a slow Connect accepts after 17 s still links, since the relay waits 20 s for the accept and the dialer waits longer; a dial accepted too late is closed after about 20 s with 4408 and the relay logs dial_timeout with the route and the wait; the late accept is logged as accept_late with the route and how long the call waited; Connect logs reach_answer_failed at stage open for that accept and at stage handshake for a device whose first handshake message is not one, and the next dial still links | web app, `devices relay` | relay-slow-accept | covered |
| Runner bridge: a web app paired over the relay opens /ws on the local Enclavis runner and gets a real answer, Connect holds one runner session with exactly nine scopes and a fresh ticket per WebSocket, a pass, cookie or ticket the web app slips in never reaches the runner, every other path gets 403 and never reaches it, a revoked session is made again on the next WebSocket, Pause, removing the device and the device removing itself with forgetDevice revoke the session and end its WebSockets at once, a stopped runner gets a plain refusal with no session made, and no runner pass is written anywhere | web app, `control product.pause`, `devices remove` | runner-bridge | covered |
| Runner bytes: a web app paired over the relay uploads a file to the runner's attachment route and reads an asset from its asset route with link.request, the file is stored whole and the asset comes back whole, Range gives 206 and a matching If-None-Match 304, only the listed headers pass either way so Authorization and Cookie never reach the runner, a body or answer over 25 MB is refused (the upload with 413 before the runner sees it, a chunked answer stopped at 25 MB with too_large), a paired device that is not a phone gets 403 on the byte routes, the description and /ws, every path near the routes but off the list gets 403 and never reaches the runner, the phone remote off gives 409, and no token is written anywhere | web app, `devices pair`, `devices phone off`, `devices phone on` | runner-bytes | covered |
| Runner browser stream: a phone opens the runner's live browser stream on /api/preview-stream/ws and uses its download and upload routes, each with Connect's own ticket in place of the phone's, under the same 25 MB cap, and a paired device that is not a phone gets 403 on all three | web app, `devices pair` | runner-bytes | covered |
| Activity: `control activity` prints busy, open, lastActivityAt and nextDueAt with no confirm; a tab's open runner WebSocket counts in open but is not busy and never moves lastActivityAt; a harness tool call in flight is busy | `control activity` | runner-idle-tab | covered |
| Runner install: Set up this computer on a Mac with no enclavis command downloads the pinned runner once, checks its SHA-256 before it unpacks, unpacks it in Connect's data folder, links ~/.local/bin/enclavis to it and runs service install --allow-downgrade (a runner Connect put follows the pin, a member's own runner gets a plain service install), then the runner is ready with no restart; an older install's t3 of the same version is set aside, never deleted; a wrong SHA-256, a ../ entry or a link out of the folder is refused with nothing kept, a second press after a failure does not download again, an enclavis of the member's own is left alone, and with no pin the press gives a plain notice and downloads nothing; when the pin moves, Connect's own runner moves to it at Connect's start with no press (one download, new link, service install from the new version, old folder and the runner's data kept) while a member's own link stays put; a pin moved back to an older runner first runs service uninstall with the newer runner Connect linked before, since on macOS 15 an older runner cannot stop a newer one's service, then the older runner's service install, and a move up runs no extra uninstall; the companion's computer row shows the notice and then Computer ready | Connect menu `Set up this computer`, `devices.runner_repair` | runner-install | covered |
| Linked runner setup: a Mac linked to Enclavis gets the pinned runner with no press, right after the link is made and at Connect's start while linked; connections.snapshot over the link says computer.runner missing, then installing during the download, then ready, and devices.runner says installing too; an unlinked Connect never sets the runner up by itself | Link Enclavis, the linked web, `devices.runner` | runner-linked-setup | covered |
| Runner model door: Connect keeps one models only delegation for its runner with no press, until revoked unless Trust caps token lifetimes; it writes the pass, with no newline, to model-door/pass (0600, folder 0700) in its data folder and the origin to model-door/origin; the runner's service install gets ENCLAVIS_CONNECT_MODEL_ORIGIN and ENCLAVIS_CONNECT_DELEGATION_FILE, never the pass; the pass reaches the models and is refused at MCP; a revoked pass is made again within a minute with no service command; a moved origin makes a new pass and reinstalls Connect's own ready runner once; a Connect that names its runner, as the cloud computer does, writes both files and never reinstalls; a real OpenCode reads the pass with {file:} | `devices.runner_repair`, `enclavis-connect delegate list`, the model door | runner-model-door | covered |
| Runner pin: Set up this computer puts the shipped Mac runner pin (downloaded from its own url, or the same bytes from a local copy with UAL_RUNNER_TARBALL) in Connect's data folder with VERSION holding the pin, the floor under the runner's own updates; the runner's service install runs and its launch agent starts the service launcher, which parents serve on loopback; the service pin runtime/versions/<version>/t3 runs <runner>/bin/enclavis, so serve has ENCLAVIS_RUNNER_UPDATES and service status reads current; a restart of Connect keeps the runner's .updates folder and the same serve, with no new launchctl calls; the pin moved back to an older runner (a rollback release) and then up again moves Connect's runner each way at Connect's start with no press, so service status reads each pin's version from a new serve; a bootout, timed, ends the runner's node and OpenCode inside launchd's 90 s with nothing left. Runs under a sandbox that refuses /bin/launchctl; a stand in plays launchd, with launchd's 90 s before SIGKILL | Connect menu `Set up this computer`, `devices.runner_repair` | runner-pin-wrapper | covered |
| Runner state by answer: the runner reads ready when its recorded port answers as a runner, even when the pid it recorded is one Connect cannot see (another pid namespace); a dead port reads not_ready at once, and a port that answers but not as a runner reads not_ready | Connect window `devices.runner` | runner-pid-hidden | covered |
| Problem report to fix loop | hosted service | none | missing |
| Local HTTP API | HTTP | none | missing |
| A Send press in Enclavis approves one call | Enclavis socket | today-press | covered |
| Enclavis ends the socket: a handshake refused for room-wake.binding.v1 is not asked again on later connects, each close after ready leaves the ready status at once and writes one remote_channel_closed line with its code, who closed and the protocol.error code, and the channel reconnects to ready | Enclavis socket | enclavis-channel-recovery | covered |
| A signed webhook wakes Enclavis chat's Built tool with no model | public webhook | today-webhook | covered |
| Gmail pushes new mail to a Built tool trigger, and the watch is made again | public webhook | today-gmail | covered |
| Microsoft Graph tells a Built tool trigger about new mail, and the subscription is made again | public webhook | today-microsoft | covered |
