# Security boundary

C0 exposes the daemon control contract only over a Unix-domain socket with owner-only permissions. The socket and database live below the per-user application-data directory. The CLI and Desktop receive redacted empty snapshots only.

No upstream credential, bearer token, private registry URL, Clavis import, or durable Connect token is accepted or persisted by C0. The credential adapter reports platform capability without reading or writing secret material.

The browser server binds only to `127.0.0.1`, requires the exact Host and same-origin Origin, applies bounded Node HTTP limits and a restrictive CSP, and serves product status/lifecycle only after a one-use short-lived capability issued over the owner-only Unix socket. Missing, wrong, expired and replayed capabilities are rejected; no permissive CORS or unauthenticated localhost admin route exists. The product does not claim hostile same-user process isolation. A later milestone must implement the OS credential namespace, attachment grants and agent-facing authentication before real connections are enabled.
