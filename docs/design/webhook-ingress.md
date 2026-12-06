# Webhook ingress from providers

Status: Live for generic Standard Webhooks since 2026-12-03. A signed call to the trigger's
address at api.enclavis.io ran the built tool on the owner's Mac, and a call signed with a wrong key
was refused on the Mac and ran nothing. Connect also checks GitHub, Linear, Stripe, Slack and Google
calls and sets up, removes and reconciles provider registrations; those paths are not yet proven
live. Slack and Google set up waits for first party sign in clients. Parity rows 76 and 77 are done.

## What Executor has

Executor (reference commit e557a218) lets an app declare webhooks for each
linked account. Turning one on makes a subscription with its own callback
address, `/api/webhooks/:appId/:subscriptionId`, and its own secret. The app's
`register` step calls the provider's API to point the provider at that address.
A reconcile pass registers again with backoff when a registration drifts or
fails. The callback handler loads the subscription and hands the raw request to
the app, which checks the provider's signature. Answers: 404 for an unknown
subscription, 410 for a stopped one, 413 for a body that is too large, 503 when
the app fails. There is no replay guard of its own.

The addresses use `EXECUTOR_WEBHOOK_ORIGIN`. It must be a public https origin
for a provider to reach it. When it is not set, Executor falls back to its
local address, which no provider can reach. Executor ships no tunnel. Its self
host guide points to Tailscale Funnel to publish the address.

So the feature is two things: provider webhooks per account (row 76) and a
public origin for them (row 77). Both depend on an address the internet can
reach.

## What Connect has

1. Webhook triggers on schedules. A signed call to
   `<agent origin>/webhooks/<scheduleId>` starts a built tool on this Mac
   (`packages/connect/src/catalogue/webhook-trigger.ts`). It uses the Standard
   Webhooks scheme, keeps each secret in the keychain, refuses a timestamp more
   than five minutes off, guards replays with the `webhook_calls` table, caps
   the body at 64 KiB and caps the queue at 100 calls.
2. Signed outbound event hooks.
3. An outbound socket to Enclavis, `wss://<deployment>/v1/connect/remote-authority`,
   with optional capabilities agreed at the handshake and frames Enclavis pushes
   (room wake uses this).

The agent origin listens on 127.0.0.1 only. No provider can reach it.

## Why it is not built

A provider needs a public https address. Connect may not open a listener
beyond loopback, and a tunnel is a hosted service by another name. Both choices
belong to the owner. A local slice alone gives the person nothing new: the
signed trigger on this Mac already exists.

## Proposed design

Enclavis receives the call in public and passes it to Connect over the socket
Connect already holds open. Connect checks it and runs it as it runs a trigger
today. No port opens on the Mac.

### What the hosted side provides

1. A public https ingress, for example `https://hooks.<domain>/w/<token>`. The
   token is random, at least 128 bits, and names one route. It says nothing
   about the account.
2. A route table: token to account, Connect pool and route id. Connect asks for
   a route and removes it over the socket.
3. A frame Enclavis pushes, `webhook.deliver`, under a new optional capability
   `webhook-delivery.v1`. It carries the route id, the method, the headers the
   provider signs with, the raw body as base64, its SHA-256 digest and the time
   Enclavis received it.
4. A short buffer for when the Mac is asleep, with a size cap per route and a
   time limit. Past either, Enclavis answers the provider 503 so the provider
   retries on its own schedule.
5. Answers to the provider: 202 once the frame is queued, 404 for an unknown
   token, 410 for a removed route, 413 past the body cap, 429 past the rate cap.
6. No reading of bodies beyond the size and digest. No secret is held by
   Enclavis: the signature is checked on the Mac. One exception: Connect names
   the provider when it asks for a route, and on a Slack route Enclavis answers
   Slack's `url_verification` call with its challenge, as Slack requires before
   it sends any event. That call is not held or sent to the Mac. Slack's signing
   secret still has to be pasted by hand: it belongs to the Slack app, and no
   token Connect holds can read it.

### What Connect adds

1. A route owner in Connections: `connections.webhook_route` prepare and commit,
   which asks Enclavis for a route and keeps its id and public address in the
   database. Needs a signed in Enclavis account.
2. Delivery: on `webhook.deliver`, recompute the digest, look up the route,
   check the provider's signature with the secret in the keychain, then insert
   into `webhook_calls` exactly as `receiveWebhook` does today. The existing
   replay guard, queue cap, scope, approval and hold rules apply unchanged.
   A signed time is read against the time Enclavis received the call, which
   must itself fall within the week Enclavis holds calls, so a held call still
   passes. Replay keys are kept 8 days to outlast that hold.
   The local door keeps its 64 KiB body cap; a forwarded call may carry 1 MiB,
   and a run the schedule runner starts may carry 1 MiB of input, the cap of the
   stored request it resumes from. A harness's own tool call keeps 64 KiB.
   Answer the frame with the same status codes.
   Provider registration calls go to each provider's fixed host. A direct call
   is checked as public; behind the owner's proxy the proxy resolves it.
3. Provider registration per account (row 76): a package declares its webhook
   kinds, and its connector registers and removes them with the provider's API
   using the route address. A reconcile pass with backoff, run by the
   scheduler, registers again when the provider reports the hook gone.
4. Settings and the schedule sheet show the public address beside the local
   one, in plain words, with who can reach each.
5. Trust page: a switch for webhooks from the internet, off until the person
   turns it on, and the existing secret lifetime applies.

### What the owner must decide

1. Whether Enclavis hosts the ingress at all, and on which domain.
2. Whether Connect without an Enclavis account gets public webhooks. If yes,
   the only path is a tunnel the person runs, such as Tailscale Funnel, and
   Connect would need a webhook only listener so a tunnel never exposes the
   harness or control routes. That listener is a second port on loopback.
3. How long Enclavis may buffer a delivery while the Mac sleeps, and how much.
4. Rate and size caps per route and per account, and whether they differ by
   plan.
5. Whether Enclavis may log anything about a delivery beyond its route, time,
   size and status.
6. Which providers to support first, since each needs its own registration
   and signature check.
