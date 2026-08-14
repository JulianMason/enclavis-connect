# Security boundary

C0 exposes the daemon control contract only over a Unix-domain socket with owner-only permissions. The socket and database live below the per-user application-data directory. The CLI and Desktop receive redacted empty snapshots only.

No upstream credential, bearer token, private registry URL, Clavis import, or durable Connect token is accepted or persisted by C0. The credential adapter reports platform capability without reading or writing secret material.

The product does not claim hostile same-user process isolation. A later milestone must implement the OS credential namespace, attachment grants and agent-facing authentication before real connections are enabled.
