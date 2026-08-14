# C0 architecture

The only public product modules are `Connections`, `Catalogue`, and `AgentAccess`. C0 supplies their empty read snapshots and rejects mutation/invocation operations with a typed C0 boundary error.

`composeProductionHost` is the sole construction path. It creates one SQLite owner, the three empty owners, one read-only projection, and one Unix-domain control server. The daemon entrypoint calls that composition root. Desktop and CLI are control clients; neither constructs a product graph.

The local authority is deliberately empty. No connection, credential, catalogue, attachment, invocation, event, audit, shadow or metadata table is created in C0. SQLite `user_version` and `application_id` pragmas prove the schema version and owner contract; the per-user atomic owner lock proves the singular daemon process.
