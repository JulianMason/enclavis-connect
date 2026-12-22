# Cloud source v1

The Enclavis team cloud gives this Connect its own tools (members, rooms, settings and the rest of the cloud's actions) as an MCP source. The cloud is a paired device of kind cloud. It sends `connect.control.v1` envelopes to the Mac over the sealed link, as for Brain sync. Only the cloud may send `sources.pass` and `asks.settled`. A paired phone gets 403 `connect_local_only`. The control API, the LAN dashboard and a local program get 404 `unknown_action`: neither action is in the published descriptors.

Every answer is HTTP 200 `{}` or a refusal. The cloud reads the status only.

## sources.pass

Commit. Input:

```
{
  url: "https://<cloud origin>/cloud/v1/source/mcp"
  workspaceId: string     1 to 100 of A-Z a-z 0-9 _ -
  workspaceName: string   up to 200 characters
  pass: string            32 to 256 base64url characters
  expiresAt: string       ISO 8601, in the future
}
```

* `workspaceId` must be the `teamId` of the team this Mac trusts (`devices.team` trust, from the member's offer), and `url` must be on the origin of that team's pinned member list address, with the path exactly `/cloud/v1/source/mcp` and no user, query or fragment. The cloud builds both from the same public URL. With no trusted team, another team, or another origin, the pass is refused. The pinned list address is https, or http on loopback for a scratch cloud, so the same holds for the source.
* One source per workspace, labelled `<workspaceName>, from Enclavis`. The first pass for a workspace reads the source's tools with that pass and adds the source. A later pass replaces the one held, and the newest pass is the only bearer Connect sends. The cloud keeps an older pass working until its own expiry.
* The pass is kept in the credential store, as every source key is. It is never in an answer, Activity, a projection, a log or error text.
* A fault answers 400 `invalid_input` with a message that names it, for example "The pass has expired." or "This Mac trusts no team with this workspaceId.". A source Connect cannot read answers 502 `source_unreachable`.

The source's tools follow the same governance as any MCP source: which agents see them and what asks first. The cloud's own asks come on top of Connect's.

## Calls

Each `tools/call` to this source carries `_meta`:

```
{
  clientRequestId: string   one code mode program run, or one direct call
  ordinal: number           1, 2, 3 within that run
  doer: string              "<agent> in Connect", at most 200 characters, a label only
}
```

A code mode program is one run: `clientRequestId` is the program's own invocation id, the same when the program is resumed after an ask, and `ordinal` counts the tools it calls, by path or address. A direct call is a run of its own with ordinal 1. A call Connect holds for its own ask goes to the cloud only after the yes, with the run and ordinal it would have had. A Connect decline sends nothing.

A call the cloud holds for a person's yes answers `structuredContent: {schema: "EnclavisApprovalRequiredV1", askId, summary}`. Connect does not check it against the tool's output schema. The call waits up to 45 seconds for `asks.settled`, then sends the same call again with the same `_meta` and returns what the cloud answers then: the real result, or its decline as a refusal with the cloud's own text. A call whose wait ran out returns the approval answer to the agent and stays listed; on a yes, Connect sends it again in the background with the newest pass.

## asks.settled

Commit. Input `{askId: string up to 200 characters, decision: "approve" | "deny"}`. A wake up only: Connect answers 200 even for an ask it does not know. Calls listed under an ask are held in memory, so a restart forgets them: such a call is not sent again after a later yes. The program already has the `EnclavisApprovalRequiredV1` answer, and running it again after the yes gives the real result.

## The link ends

When the cloud device is removed, every cloud source ends with its tools, each pass is deleted from the credential store, and no call waits for the cloud's yes.
