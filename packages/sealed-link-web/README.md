# @enclavis/sealed-link-web

The browser end of the Enclavis Connect sealed link. A web page uses it to reach Connect on a Mac
through the relay. Every message is sealed with Noise, so the relay sees only bytes it cannot read.
The Connect phone app uses this package, and other web apps can use it the same way.

## What it gives you

- `createLink(target, onState)`: one sealed link to the Mac. It comes back by itself while the page is in view. The link gives `connect`, `open`, `request`, `events`, `fetch`, `state` and `close`. `close(reason)` ends the link for good; requests still in flight then answer 409 with that code, as the phone door does when the remote is off.
- A fresh link opens on its first request, a POST as well as a GET, so `link.connect()` first is optional. After that a write goes only on the open link and fails if it dropped, so a write never moves to a new link.
- `SealedLink`: the type of what `createLink` returns.
- `createSealedWebSocket(link, path, protocols)` and `SealedWebSocket`: a WebSocket to a service on the Mac, carried over the link. It acts as the browser's own WebSocket.
- `KeyPair`, `newKeyPair()` and `keyPairFrom(privateKey)`: X25519 static keys.
- `LinkTarget`, `LinkState`, `Answer`, `Open` and `Stream`: the types around a link.
- `relayOf(host)`, `RelayRefused`, `dial`, `sealed` and `Pipe`: the relay socket under a link.
- `Handshake`, `CipherState`, `Finished` and `NoiseFailure`: the Noise IK and XXpsk3 handshakes.
- `Frame`, `CHUNK` and `LINK_PROLOGUE`: the frames Connect reads.
- `Json`, `JsonRecord`, `isRecord`, `isText`, `parseJson`, `toBase64url` and `fromBase64url`: small helpers.
- `readInvite(hash)`, `Invite` and `pairDevice(relay, invite, own, name, showCode, passkey?)`: pairing from the QR code link. `pairDevice` shows the six digits to type on the Mac through `showCode`, and gives `{ deviceId }` once the owner confirms them. The passkey is optional. Without one, Connect lists the device as a phone and keeps no passkey, so it refuses a yes that needs the passkey re-check from that device. Connect lists the device under `name` unless the owner typed another name when they made the code.
- `controlAction(link, { actionId, operation, input })`: runs one Connect control action over the link and gives `{ status, body }`, with the body read as JSON (`undefined` when it is not JSON). It throws only when the link fails. When the Mac ends the link and says why, the error is a `LinkEnded` with that `code`: `phone_remote_off` when the owner turns the phone remote off. The link comes back by itself, and from then on every action answers 409 `phone_remote_off` until the remote is on again. Connect allows a paired device only the reads and changes on its phone list. A settings change does not run at once: it answers `{ state: "waiting", askId }`, and the owner says yes or no on the Mac, or on a phone with a passkey. Read the outcome with `remote_change.read` and `{ askId }`: `waiting`, `approved` with `result`, `declined` (with `reason` `no_local_seat` when no one can answer now) or `expired` after five minutes. A settled outcome is read once.
- `link.request(method, path, body?, { contentType?, headers? })`: one request, answered whole as `{ status, headers, body }`, the body as bytes. A JSON body goes as JSON, as before. A `Uint8Array` body goes as bytes with `contentType` and its Content-Length. `headers` adds request headers such as Range or If-None-Match. A phone kind device reaches the runner's byte routes this way while the phone remote is on: `POST /api/attachments/upload/<token>` and `GET` or `HEAD /api/assets/<token>/<name>`. Connect passes on Content-Type, Content-Length, Range, If-Range, If-None-Match and If-Modified-Since, and gives back the status with Content-Type, Content-Length, Content-Range, ETag, Cache-Control, Last-Modified and Accept-Ranges. With the remote off the answer is 409 `phone_remote_off`.
- `RUNNER_BYTES_CAP`: 25 MB, the largest body and answer on a runner byte route. A bigger upload gets 413 `too_large` with `limit` before any byte reaches the runner, so check a file against it before you upload. An answer over it that the runner sends with no Content-Length stops at 25 MB at most: `link.request` then fails with an `AnswerStopped` error whose `code` is `too_large`.
- `LinkEnded`: what a request on the link fails with when the Mac ended it for a reason, with `code`. `link.fetch` answers it as the phone door would: 409 with that code.
- `forgetDevice(link)`: this device removes itself from the Mac, and only itself, since the link's own key names it. The Mac does what the owner's removal does: it drops the device from its list, ends its links and revokes Connect's runner session. No one on the Mac has to say yes, because removing itself only lowers access. It works while the phone remote is off too. Afterwards the link's state is `removed`. Use it when the person signs out of this device or replaces it, so no old entry stays on the Mac.
- `pairingKeys`, `PairingKeys`, `matchingCode`, `PairingDeclined`, `PairingPasskey`, `PAIR_PROLOGUE`, `derive`, `fingerprint` and `routeOf`: the parts pairing is made of.
- `memberKeyChallenge(teamId, memberId, publicKey, addedAt)`: the 32 bytes a new member key is vouched over, `SHA-256(UTF-8("enclavis-member-key-v1\n" + teamId + "\n" + memberId + "\n" + publicKey + "\n" + addedAt))`. A key vouch is an Ed25519 signature over them by a key of the same member that Connect already accepts. A passkey vouch is a WebAuthn assertion with them as its challenge. This is the one copy; the web and Connect both use it.
- `memberLinkKey(seed)`: the X25519 key pair a member's Ed25519 seed opens links with. Give it to `createLink` as `own`. Connect matches the link to the member key by it.
- `teamFingerprint(cloudPublicKey)`: the team cloud key as 4 groups of 4 hex, the first 8 bytes of its SHA-256. The Connect window shows it before the owner presses Trust.
- `presentTrust(link, bundle)` and `TrustBundle`: after the six digit first link, offers the team to Connect: `{ trust: { teamId, teamName, origin, cloudPublicKey, listUrl, listToken }, signedList, memberId, keyId, passkey: { credentialId, coseKey, rpId } }`. Connect checks the signed list and that the link's own key is that member key, then answers `{ state: "waiting", fingerprint }` until the owner presses Trust in the Connect window. Once trusted, a member key opens a link if Connect accepted it, or if its vouch checks. Otherwise the link ends with `LinkEnded` and code `key_unknown` (not on the team list), `key_unvouched` (the owner can allow it from the menu bar) or `key_revoked` (taken off the list while linked).

```ts
import { createLink, forgetDevice, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";

// The QR code link's part after #. Keep own, invite.route and invite.macKey to link again later.
const invite = readInvite(location.hash);
const own = newKeyPair();
const relay = relayOf(location.host);
await pairDevice(relay, invite, own, "Web app", (code) => showDigits(code));
const link = createLink({ relay, route: invite.route, macKey: invite.macKey, own });
await link.connect();

// Later, when this device should no longer reach the Mac:
await forgetDevice(link);
```

## Use it from another repository

Pin one commit of this repository with pnpm:

```json
{
  "dependencies": {
    "@enclavis/sealed-link-web": "github:<owner>/<repo>#<commit>&path:packages/sealed-link-web"
  },
  "pnpm": { "onlyBuiltDependencies": ["@enclavis/sealed-link-web"] }
}
```

pnpm builds the JavaScript and type files with the package's `prepare` script when it installs
from git. pnpm 10 runs that script only for a package you allow, so list it in
`onlyBuiltDependencies` as above, or in your `pnpm-workspace.yaml`. To build, pnpm installs this
whole repository's workspace in a temporary folder once per commit, so the first install is slow.
Change the commit to take a newer version.

## The key rule

The web app makes its own static key in the browser with `newKeyPair()`, or with `keyPairFrom()`
from a seed it keeps itself. The private key stays in that browser. Only the public key goes to
anyone else: the Mac learns it at pairing, and the relay never sees it in the clear.
Give the key pair to `createLink` as `own`.
