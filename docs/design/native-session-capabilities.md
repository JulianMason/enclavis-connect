# External authors in native sessions

Can Connect show **Mira: The review is ready** in an already open, idle session without sending it to the model or starting work? **OpenCode v2 supports this through a UI plugin.** For Claude Code and Codex, the documented hook warnings need a lifecycle event. None of the reviewed APIs promises a live transcript row with a distinct external author and no model input.

| Native client | Display to a person | Context for the model | Execution |
| --- | --- | --- | --- |
| Claude Code | Hook warning at an event; live channel summary if execution is intended | Hook reminder or channel event | Channel can wake Claude |
| Codex | Hook warning at an event; custom app-server clients can render their own feed | `thread/inject_items` appends history without starting a turn | `turn/start` or `turn/steer` |
| OpenCode v2 | TUI slot or toast; Desktop slot | `session.synthetic` with `resume: false` queues input without requesting a wake | `session.prompt` and `session.synthetic` normally start work |

Keep the authenticated author, destination and message ID in Connect. Render the author separately from untrusted text where possible. A text prefix conveys attribution, not a native identity. Treat transport acceptance, visible display and model delivery as separate outcomes. Never retry a failed display as a prompt.

## Claude Code

- **Display at a hook:** On a supported event such as `UserPromptSubmit`, return `{"systemMessage":"Mira: The review is ready"}` for a user warning. `hookSpecificOutput.additionalContext` instead supplies a model reminder. Neither supplies an unsolicited idle event. `MessageDisplay` can replace an existing response delta on screen; it cannot append another speaker.
- **Live display with execution:** An enabled MCP channel advertises `capabilities.experimental["claude/channel"] = {}` and emits `notifications/claude/channel` with `params: {content: "Mira: The review is ready", meta: {sender: "Mira"}}`. The terminal summarizes the server and content, so put the visible name in `content`. Claude receives a `<channel>` event and can act. The target session must have loaded the channel at launch under the applicable channel policy. Transport writes have no processing acknowledgement.
- **Connect today:** [The Claude driver](../../packages/connect/src/internal/reach/phone-claude.ts#L204) spawns `claude -p --resume …` for a headless turn. Resuming the same history does not address the open terminal's renderer.

Sources: [hook output](https://code.claude.com/docs/en/hooks#json-output), [MessageDisplay](https://code.claude.com/docs/en/hooks#messagedisplay), [channel protocol and terminal example](https://code.claude.com/docs/en/channels-reference).

## Codex

- **Display at a hook:** Return top-level `systemMessage` on a supported hook for a warning in the UI or event stream. On `UserPromptSubmit`, `hookSpecificOutput.additionalContext` supplies model input. Neither is an idle push API. For immediate display without model input, render the Connect feed in a client you control.
- **Context without a new turn:** Send `thread/inject_items` with `{threadId, items}` to the app-server hosting the loaded thread. `items` are raw Responses API items. The contract promises model-visible history, not a live TUI repaint or a new author role. No new turn does not mean an active model cannot use the text.
- **Execution:** [The Codex driver](../../packages/connect/src/internal/reach/phone-codex.ts#L195) launches Connect's own app-server. Its [prompt path](../../packages/connect/src/internal/reach/phone-codex.ts#L271) uses `turn/start` when idle or `turn/steer` with `expectedTurnId` when running. A shared thread ID alone does not establish that another open client subscribes to this server.

Sources: [Codex hooks](https://developers.openai.com/codex/hooks/), [app-server requests](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/common.rs), [injection parameters](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/ThreadInjectItemsParams.ts).

## OpenCode v2

- **Live TUI:** Subscribe to a server plugin's declared RPC event with `context.client.rpc(Contract).events.on("updated", handler)`. Filter by target session. Update a reactive `context.ui.slot` at `session.composer.top` or `sidebar.content`, or use `context.ui.toast.show({message, variant: "info"})` for a transient notice. RPC events are live only; reload missed messages from Connect on reconnect and unsubscribe on disposal.
- **Live Desktop:** Register `ctx.add(Slot, {at: "session.header", render})` in a GUI plugin. Match `input.session.id` and check `input.active` because hidden timelines can stay mounted. Render the session's Connect messages there. These UI contributions do not create transcript rows or submit prompts.
- **Context without requesting execution:** `POST /api/session/{sessionID}/synthetic` with `{"text":"Mira: The review is ready","resume":false}` queues non-typed input the model reads as user input. `/prompt` with `resume: false` queues a regular user message instead. Neither guarantees immediate display or prevents an existing run from consuming input. `GET /api/session/{sessionID}/context` only reads context.
- **Execution:** [The v2 driver](../../packages/connect/src/internal/reach/phone-opencode2.ts#L160) posts to `/prompt` without `resume: false`. Success means queued, not rendered or finished. Use the v2 `/api` contract, not v1 `noReply`.

Sources: [TUI plugins](https://opencode.ai/docs/build/plugins/cli/), [GUI slots](https://opencode.ai/docs/build/plugins/gui/#slots), [plugin RPC](https://opencode.ai/docs/build/plugins/rpc/), [server session methods](https://opencode.ai/docs/build/plugins/server/), [v2 HTTP API](https://opencode.ai/docs/build/api/).
