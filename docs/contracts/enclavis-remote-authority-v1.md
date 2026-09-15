# Enclavis Remote Authority v1

The canonical TypeScript contract and codecs are published from `@enclavis/connect-sdk/contracts`. The JSON Schema in this directory is the language-neutral frame envelope consumed by Enclavis.

Connect opens `wss://<deployment>/v1/connect/remote-authority` with a fresh short-lived bearer for every socket generation. The server derives the stable account principal from that bearer. A handshake succeeds only when protocol version, contract digest, required capabilities, account-session generation, frame size, heartbeat and in-flight limits agree.

The client registers response waiters before enqueueing frames. Ordinary, control and per-stream queues are bounded; ping and cancellation use a separate priority queue. Reconnect creates a new socket generation, negotiates again, replays only the current reference-counted registration set, and resumes active streams from their last contiguous sequence.

Each stream event carries a monotonic sequence and the lowercase SHA-256 digest of the UTF-8 bytes of insertion-ordered `JSON.stringify(payload)`. Connect recomputes that digest before admitting the event. An identical duplicate is ignored, a differing duplicate closes the channel as a protocol violation, and a gap requests replay. Remote Enclavis owns invocation attempts, events, evidence and immutable terminal results. Connect retains only bounded in-memory correlations and never mirrors those facts to SQLite.

Hosted model delivery uses `RemoteAuthorityModelInvocationV1`. Its identity binds the authority-qualified resource address, remote catalogue revision, attachment generation, client request ID and SHA-256 input digest. The request carries the caller dialect path, query and exact JSON body. Stream event payloads carry `{ contentBase64 }`; the terminal payload carries `{ status, contentType?, bodyBase64? }`. Connect relays these bytes to the grant-bound loopback response under the ordinary response-size and authority bounds.

Native account sign-in begins at `/v1/connect/native/authorize` and returns a one-use authorization code to a loopback callback. Connect exchanges it with PKCE at `/v1/connect/native/token`, stores the refresh grant in macOS Keychain, and holds access tokens only in memory. Sign-out calls `/v1/connect/native/logout`, removes the Keychain grant and closes the pooled channel; the authority owns the next account-session generation.
