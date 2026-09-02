# Enclavis Connect context

This repository is the local Enclavis Connect product. It is a conduit: users connect providers and integrations once, then Connect configures compatible coding agents to use stable local model and MCP endpoints.

- **Connection** — a local or hosted provider/integration lifecycle with a credential reference owned by Connections.
- **Catalogue address** — the authority-qualified identity of a current model/tool operation or immutable artifact; a display name is never identity.
- **Attachment** — one reviewed generation of an agent configuration pointing at Connect’s local endpoints.
- **Agent installation** — a separately versioned, Connect-owned verified agent binary; it may outlive an attachment.
- **Package** — an immutable revision of portable Skills, inert connection recipes or certified extensions. It has no credential or invocation authority.
- **Toolkit** — a named generation of tool selectors and approval policy. It has no credentials, catalogue rows, package membership or agent-file authority.
- **Credential reference** — a stable locator into the selected local credential provider, never the secret value.
- **Generation** — a monotonic owner version that fences stale prepared work.
- **Product Control (`connect.control.v1`)** — the sole transport-neutral semantic-control contract shared by Desktop, browser, CLI, SDK, tests and authenticated agents. One registry classifies every meaningful Connect interaction as an authoritative `owner.query`, prepared `owner.command` or explicitly targeted `presentation.intent`; no public client has a direct owner side door.
- **User Action Layer (UAL)** — the internal non-durable implementation of Product Control discovery, canonicalization, routing and result projection. It owns no domain, policy, approval, replay, credential, continuation, result or ledger truth.
- **Product Control ticket** — a short-lived opaque content-bound handle to an existing owner command plan or invocation; it binds exact contract/canonicalizer/input/effect/provider/caller/scope/generation/approval/idempotency identity, carries no secret and is claimed atomically by the deep owner.
- **Product Control grant** — an explicit user-approved action/version/effect/resource allowlist owned by the `AgentAccess` attachment generation. It is separate from Toolkit tool policy and cannot grant an agent permission to widen itself.
- **ProductState** — the narrow internal durable owner for restart-safe semantic Connect context: selected view/resource, filters/sort, meaningful expansion, reading anchor and versioned action drafts. A default-deny field schema excludes secrets and raw bytes; restored drafts revalidate through Product Control before use.
- **Surface target** — one explicitly user-shareable live Desktop/browser session id plus generation and local-user-consented ephemeral caller grant. Headless presentation always names it; expiry, revocation, disconnect, surface/attachment change or daemon restart invalidates it, and Connect has no implicit current-window target.
- **Human-presence continuation** — an explicit resumable step for OAuth, vendor sign-in, OS permission, credential unlock or user approval that cannot be treated as complete until the owning module confirms it. Approval or resume may produce a newly bound ready ticket but never executes the requested command; only commit does.

The canonical architectural explanation is [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). The full scope, milestones and real-journey acceptance requirements are in [`docs/PLAN.md`](docs/PLAN.md).
