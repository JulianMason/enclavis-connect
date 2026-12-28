# Brain sync v1

Brain sync moves Brain's items, and the turns they were learned from, between one Connect and the Enclavis team cloud. The cloud is a paired device of kind cloud. It sends `connect.control.v1` envelopes to the Mac over the sealed link. It may send only `brain.changes` (query), `brain.apply`, `brain.observe` and `brain.import` (commit). Any other action answers 403 `connect_local_only`.

Everything syncs: items with no project (Personal), items and turns of a private agent or session, and every observed turn, cited or not. Each item and turn carries its `mode`, so the cloud can keep private ones out of shared reads. Secrets in text are replaced with `[secret]` before the text is kept on the Mac and again on the copy the cloud gets.

## The switch

Trust setting `brain_cloud_sync`, shown in Brain settings as "Sync Brain with Enclavis". It is on by default. Set it with `memory.change` `{op: "cloud_sync", enabled: true | false}`. `memory.read` says the current value as `cloudSync`.

While it is off:

* `brain.changes` answers 200 with `paused: true`, no changes and the cursor it was sent (or `"0"`). `held` is the number of changes after that cursor that it would send when on: changes made on this Connect, as the live answer filters them.
* `brain.apply` answers 409 `{error: "brain_sync_paused"}` and keeps nothing.

Nothing is deleted while it is off. Turned on again, the cloud resumes from its own cursor and gets every change made while it was off.

## Identity

* `origin`: who made a change. This Connect is `connect:<deviceId>`, where `deviceId` is 16 hex characters, the same id that this Mac's item ids carry. A change the cloud sends keeps the origin it was sent with, `cloud` when it sent none.
* `itemId`: `mac-<deviceId>:<n>` for an item made on this Mac. An item the cloud sent keeps the cloud's own `itemId` here, so a later change on the Mac goes back under that id, a `forget` too, even when the reflector merged the item away.
* `turnId`: an opaque stable id for one exchange (a person's turn and the answer to it). It is not a row id. The same exchange in the same session always gets the same id.
* `sessionId`: the session the turn came from, 64 hex characters.
* Locator of a turn: `turn://<sessionId>/<turnId>`.

## brain.changes

Input `{after: string | null, limit?: 1..500}` (default 200). Changes come oldest first. An unknown cursor starts again from the beginning with `reset: true`.

```
BrainChangesV1 {
  schema: "BrainChangesV1"
  origin: "connect:<deviceId>"
  paused: boolean
  held: number
  cursor: string
  reset: boolean
  more: boolean
  modes: [{agentId, mode}]
  learning: {observer, reflector}
  changes: Change[]
}
```

`held` is 0 when `paused` is false. Every change has `seq`, `op` and `origin`. Only changes made on this Connect are sent: a change that came in by `brain.apply` is never sent back, but the cursor still moves past it.

| op | Fields |
| --- | --- |
| `turn` | `mode`, `scope`, `turnId`, `sessionId`, `agentId`, `at`, `project`, `projectFolder`, `projectLabel`, `user`, `assistant` |
| `turn_forget` | `turnId` |
| `upsert` | `mode`, `scope`, `item` |
| `forget` | `itemId` |
| `forget_all` | none |
| `source` | `connectionId`, `service`, `itemId`, `at`, `how` |

`item` is `{itemId, text, topic, priority, project, projectFolder, projectLabel, happenedAt, learnedAt, agents, origin, sources}`. `item.origin` is how Brain made the item, `observer` or `reflector`. `sources` is `[{turnId, sessionId}]`, the turns the item was learned from. `project` is null for Personal. A turn carries `projectFolder` and `projectLabel` as an item does: project keys differ between computers, so the folder is what maps a turn or an item to a project on another one.

`mode` is `on`, `learn_only` or `private`: the strictest mode of the item's agents, or of the turn's agent and session, at the time of sending.

`scope` is the brain the item or turn lives in: `own`, the member's own brain, or a workspace id. A turn takes the workspace its harness call named with the header `X-Enclavis-Workspace`, else `own`; an item takes the scope of the turns it was learned from. A session in a workspace reads that workspace's items and the own items, never another workspace's.

A `turn` always comes before the first `upsert` that cites it. Every observed turn is sent, cited or not. A turn goes away only when the owner forgets: forgetting an item sends `turn_forget` for each turn no other item still cites, and `forget_all` covers every turn.

A `turn` whose `agentId` is `connected-services` may also carry `source: {connectionId, service, itemId}`, the connected service item the turn was kept from. Only items kept on this Connect carry it.

`source` says an agent opened one connected service item through Connect. Connect records it only when `mail_read` or `drive_read` gets a 2xx answer upstream, never for a search, a list, a write or a failed read. `itemId` is the Gmail thread id or the Drive file id. It carries ids only, never a title or text. `how` is `opened`, `attached` or `kept`; Connect sends only `opened` today. It uses the same cursor as every other change, and Sync Brain with Enclavis holds it as it holds the others.

## brain.apply

Input `{changes: Change[]}`, 1 to 500, in the shapes `brain.changes` gives. Each change is applied in order and is idempotent by `itemId` or `turnId`.

* A change whose `origin` is this Connect's is ignored.
* `upsert` makes or updates the item as an active Brain item. Mac agents get it as any other item. `agents` defaults to `["enclavis-pa"]`. `project` is a project key this Mac knows, or `projectFolder` a folder inside a registered project, or both null for Personal.
* `turn` keeps the turn. Its project is found the same way as an item's: `project` a key this Mac knows, or `projectFolder` a folder inside a registered project, or both null for Personal. `turn_forget` deletes it. `forget` forgets the item by `itemId`. `forget_all` forgets everything.
* `scope` on an `upsert` or `turn` is `own` or a workspace id (1 to 100 of `A-Z a-z 0-9 _ -`), else the change is refused with `invalid`. A missing `scope` keeps the stored one, and a new item or turn with none goes to `own`.
* `scope_revoked` `{op, origin, scope}` says the member left the workspace `scope`: every item, kept turn and waiting turn in that scope is deleted, and the deletions are not sent back. `scope` `own` or missing is refused with `invalid`.
* `source` is refused with `unknown_op`.
* A `mode` sent in is accepted and not stored. The Mac uses its own modes.

Answer:

```
BrainAppliedV1 {
  schema: "BrainAppliedV1"
  applied: number
  ignored: number
  refused: [{index, code}]
}
```

`code` is `invalid`, `unknown_project` or `unknown_op`. An input that is not 1 to 500 changes answers 400 `invalid_input`.

## brain.import

Input `{items: Item[]}`, 1 to 500, each `{itemId?, origin?, text, topic?, priority, projectFolder, happenedAt, learnedAt?}`. It moves a member's items in once when the member links this Mac, as the Enclavis PA's items. An item whose text is already here in that project, or whose `itemId` is already here, counts as a duplicate. Each item keeps its `itemId` and its `origin` (`cloud` when none is sent), so `brain.changes` never sends it back, and a later change on the Mac goes back under that `itemId`. When the Enclavis PA is private, every item is refused with `private`.

## memory.read by turn

`memory.read` (query) with input `{turnId}` answers:

```
MemoryTurnV1 {
  schema: "MemoryTurnV1"
  turnId, sessionId, agentId, at, project, projectFolder, user, assistant
  locator: "turn://<sessionId>/<turnId>"
}
```

or 404 `{error: "not_found"}` when Brain keeps no turn with that id. The text is as kept on the Mac. Every other `memory.read` input works as before.

## memory.read items

Each item in `memory.read` `items` also carries:

* `syncItemId`: the exact `itemId` `brain.changes` sends for it. The cloud's own id for an item the cloud sent, else `mac-<deviceId>:<id>`.
* `sources`: `[{turnId, sessionId, locator}]`, the turns it was learned from, with `locator` `turn://<sessionId>/<turnId>`. Empty when there are none.

With these, a note made on another computer opens its source with `memory.read {turnId}`.
