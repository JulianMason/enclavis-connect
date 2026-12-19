# Enclavis Connect architecture

Enclavis Connect is a local, single-user conduit. A user connects providers and integrations once; Connect gives their coding agents stable local model and MCP endpoints, without becoming a hosted credential proxy or a second agent runtime.

## Product ownership

`connectd` is the single per-user composition host and sole writer process, not the owner of every product fact. It constructs the product graph and holds the one SQLite handle plus selected local credential-provider handles. The deep modules below remain the authoritative lifecycle owners of their records, approvals, continuations and results; `connectd` only hosts and dispatches them.

The product-owner modules are deliberately small. Their interfaces are in-process composition contracts; external clients reach them only through Product Control:

- **Connections** owns provider authorization, credentials and connection lifecycle.
- **Catalogue** owns the current addressable model and tool operations.
- **Agent Access** owns reviewed agent configuration, verified agent acquisition and attached local endpoints.
- **Packages** owns immutable portable Skills, inert recipes and certified agent extensions.
- **Toolkits** owns named tool-selection and approval policy generations.

Packages cross into Agent Access only through its sealed private projection command. Toolkits influence discovery and invocation policy but do not own connections, credentials or agent configuration.

`connect.control.v1` is the one Product Control contract for Desktop, browser, CLI, SDK, automated tests and authenticated agents. Its owner-contributed registry fixes each meaningful Connect interaction as `owner.query`, `owner.command` or `presentation.intent`: authoritative reads and side-effect-free validation query the existing deep owner; effectful commands prepare an exact content-bound ticket and settle through that owner's policy, approval, replay and result path; presentation intents target an explicitly authorized live Connect surface and never mutate durable state. UAL implements the non-durable choreography and owns no domain facts, policy database, approval/replay store, invocation ledger, credentials or result bytes. The separate internal `ProductState` owner persists only restart-safe semantic drafts and view context under a default-deny field-persistence schema that excludes secrets and raw bytes.

## Hosts and transports

`composeProductionHost` is the sole composition root. The daemon exposes an owner-only Unix control socket and an authenticated loopback browser surface. Tauri, CLI and browser are adapters: they call the daemon and keep no parallel product state.

Both control transports retain their own authentication, request-size limits and lifecycle handling. A single internal post-authentication dispatcher resolves the same registered descriptor and deep owner for every query, validation, command, continuation and presentation request, so behavior cannot drift by host.

The same dispatcher exposes `connect.control.v1` envelopes to every eligible client. No direct owner facets are exported. Product projection, shared UI, CLI, SDK, tests and agents do not maintain parallel query/mutation routes, copied action schemas or private durable drafts/views. `AgentAccess` binds an explicit Product Control action/effect/resource grant into the attachment generation; Toolkit policy remains separate and governs Catalogue tools. Headless presentation additionally requires a local-user-consented ephemeral grant from the in-host surface-session authority, names one exact user-shareable surface id/generation and never inherits an ambient current window or root operator authority. Surface close/replacement, expiry, revocation, caller disconnect, attachment change or daemon restart invalidates that grant.

The native and browser hosts use one shared UI asset set. Desktop panels may hold only fields classified memory-only by the action descriptor. Plans, generations, approval, recovery and durable ProductState remain with their deep owner inside `connectd`.

## Safety boundaries

Every user-initiated or externally callable durable change is Product Control owner-command prepare → exact effect digest → owner decision or continuation → commit. Approval or continuation resume can issue a newly bound ready ticket but cannot dispatch; only commit invokes the existing owner apply path. The relevant owner serializes changes, rechecks authorization and generations immediately before effect, atomically owns replay and recovers staged work before the next mutation. Private owner maintenance/recovery transitions remain internal implementation details and are never an alternate public control API. Owner queries and dynamic validation return authoritative diagnostics without mutation receipts. Presentation uses stable Connect identifiers only and cannot change ProductState; selectors, coordinates, raw events, scripts, arbitrary URLs/paths and unrestricted clipboard control are excluded. OAuth, vendor sign-in and OS permission dialogs are owner-owned continuations; materially changed facts require reprepare/reconfirmation and cannot be faked by a client.

Connect uses local persistence and credential custody. It does not adopt Executor's database or policy authority, Vercel-hosted custody, CLIProxyAPI's proxy/account pool, or a copied reference runtime.

## Supported delivery shape

The current developer-preview target is macOS 14+ on Apple Silicon. The packaged Node 24.24 sidecar is the single daemon implementation shared by npm and the Tauri app. The preview is ad hoc signed. The public release is signed with one stable self signed identity and is not notarized: the owner chose a website download without an Apple Developer ID. See `docs/release/install.md`.

`docs/PLAN.md` is the delivery/acceptance source of truth. `CONTEXT.md` is a compact vocabulary and current-state aid; this document is the canonical architectural overview.
