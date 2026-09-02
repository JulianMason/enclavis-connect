# Enclavis Connect — standalone open-source product plan

Status: integrated C0 rebaseline; `DESIGN_READY` for the shared browser/npm/Tauri developer-preview path and the first local vertical slice

Claim status: `BLOCKED_UNTIL_LIVE_PROOF` for “thousands of tools”, “Executor parity”, six-agent support and Enclavis-hosted integration

Licence: MIT for the public repository, subject to the source-provenance gates below

Canonical destination after repository creation: `enclavis-connect/docs/PLAN.md`

## 1. Product promise

Enclavis Connect is one local connection point for AI agents.

A user installs it once, connects models and tools once, then attaches Pi, Hermes, Claude Code, Codex, OpenCode, Grok Build, Kimi Code, Kilo Code, Cursor CLI, Droid and DeepSeek Harness to the same local model and MCP endpoints wherever the agent exposes a documented compatible surface. Adding or removing a connection changes what eligible agents can use; it does not require editing every agent again.

The public product works without:

- the private Clavis repository;
- an Enclavis account;
- a private package registry;
- a PostgreSQL server;
- a separately installed Node.js runtime; or
- a hosted Enclavis deployment.

An optional Enclavis account adds hosted subscription models, managed integrations and governed remote execution through one adapter. It never turns the local product into a thin hosted-service launcher.

## 2. Architecture verdict

The earlier Individual-platform plan had the right product direction but the wrong implementation locality. It mixed a public local product, proprietary Enclavis owners and a future sovereign server in one 3,000-line delivery graph. It also configured agents directly against whichever profile was active, which would force future reconfiguration and make “one connection point” less true.

The corrected architecture has nine hard rules:

1. `enclavis-connect` is the only source authority for the public product.
2. Every agent connects only to the local Connect daemon, never directly to upstream providers or Enclavis.
3. `Connections` owns the complete local connection lifecycle. Model and tool owners remain typed inside it; callers and adapters do not coordinate authorize, test, refresh, recover or disconnect phases.
4. One local credential namespace and one durable OAuth implementation sit inside `Connections`. Agents receive scoped Connect access, never upstream credentials.
5. `AgentAccess` owns the complete attach, verify, repair and detach lifecycle. Agent adapters describe native formats; they never become lifecycle or credential owners.
6. The UI is a read-only projection of the three product modules. It stores no copied connection truth and reconstructs no lifecycle in React.
7. Each upstream resource has exactly one authority: local Connect or one remote Enclavis deployment.
8. The daemon may federate read projections and route calls by authority-qualified identity; it never mirrors or dual-writes remote domain state.
9. Desktop, CLI and daemon are thin assemblies over one product package and one composition root, not separate implementations.

This is the smallest architecture that satisfies the product promise. Removing the daemon would force every agent to reproduce model routing, MCP aggregation, credential brokering, catalogue search, approval continuation and upstream lifecycle. The daemon therefore earns its depth.

## 3. Scope

### 3.1 Public product scope

- macOS Desktop application;
- `enclavis-connect` npm CLI and client;
- one per-user local `connectd` daemon;
- model connections: API-key providers, OpenAI-compatible endpoints and local model servers;
- tool connections: MCP, OpenAPI 3.0/3.1, GraphQL, Google Discovery, governed websites and portable custom tool manifests;
- an attributed, generated integration directory covering the pinned Executor baseline;
- one pageable model catalogue and one pageable tool catalogue;
- tool search, describe, invoke and bounded code-mode composition;
- durable tool results, artifacts and sandboxed MCP Apps;
- local approval, replay and invocation recovery;
- detection, safe configuration and verification for the six named agents;
- optional Enclavis-hosted authority adapter; and
- signed releases, SBOM, licence notices and source provenance.

C0 developer-preview support is deliberately limited to Apple Silicon (`arm64`) on macOS 14 or newer. The npm package declares the same Darwin/arm64 constraint and does not imply Intel, Windows or Linux support.

### 3.2 Explicit non-goals

- managing an agent's native session, transcript, filesystem or worktree;
- replacing Codex, Claude Code, Pi, OpenCode, Hermes or OpenClaw with a common harness;
- importing the DeepSeek Harness runtime or copying its UI;
- a second model proxy, connector catalogue, credential vault or policy database inside Clavis;
- organisation tenancy, fleet management or shared credentials in the local beta;
- a local audit product or append-only enterprise ledger;
- Windows or Linux before the macOS product is accepted;
- multi-user PostgreSQL/self-hosted server packaging in the first release;
- silent agent upgrades or guessed configuration for unknown versions;
- placing upstream credentials or durable Connect bearer tokens in agent config; and
- claiming parity from fixtures, card counts or documentation alone.

## 4. User journeys

### 4.1 First useful journey

1. Install Connect Desktop.
2. Connect starts `connectd` for the current OS user and opens without sign-in.
3. Add one local/API-key model and one MCP server.
4. Connect detects Codex and Claude Code.
5. The user reviews an exact redacted configuration plan and approves it.
6. Connect changes only its owned provider and MCP entries, then verifies both real binaries.
7. Both agents list the same models and tools through local Connect endpoints.
8. Adding a second MCP server requires no agent reconfiguration.
9. Detaching one agent revokes it and removes only Connect-owned config.

This journey is the first release. It is useful before the full Executor directory, code mode or hosted adapter exists.

### 4.2 Full local journey

The user installs any supported directory preset or custom MCP/OpenAPI/GraphQL/Google/website source. Every normalized operation is searchable through the same bounded interface. A read executes immediately under its configured rule. A write can pause for approval and resume the same invocation without repeating prior effects. All six supported agents consume the same local endpoint.

### 4.3 Enclavis-enhanced journey

The user signs into Enclavis once inside Connect. Hosted models and integrations appear beside local resources with an explicit `Enclavis` authority badge. Agents still point only at localhost. Connect routes an authority-qualified call to the remote adapter and retains no local copy of the remote connection, credential, policy, attempt or evidence state.

Local and hosted resources can coexist. “No parallel systems” means one owner per resource, not an artificial global mode switch.

## 5. System shape

```mermaid
flowchart LR
    UI["Connect Desktop"] --> D["connectd"]
    CLI["enclavis-connect CLI"] --> D
    B["Default browser"] -->|"127.0.0.1 authenticated UI"| D
    A["Codex / Claude / Pi / OpenCode / Hermes / OpenClaw"] -->|"localhost model + MCP"| D

    D --> L["Local authority\nSQLite + OS credential store"]
    D --> E["Enclavis authority adapter"]

    L --> M["Local and API-key models"]
    L --> T["MCP / OpenAPI / GraphQL / Google / websites"]
    E --> C["Enclavis hosted owners"]
```

The Desktop and CLI are clients. `connectd` is the only local writer and the only process that can access upstream credentials. Agents receive a fixed local surface even when upstream resources change.

### 5.1 Product operating model

The product has one simple flow:

```text
connect models and tools once -> attach each agent once -> use the same resources everywhere
```

| User action | Owning module | Durable result |
|---|---|---|
| Add, authorize, test or disconnect a model/tool source | `Connections` | one typed connection generation and its catalogue publication |
| Search for or invoke a model/tool | `Catalogue` | one authority-qualified result or continuation |
| Detect, attach, verify, repair or detach an installed agent | `AgentAccess` | one attachment generation and managed-config digest |
| Open or reload Desktop | internal product projection | current snapshots from the three owners; no copied UI truth |

Adding a model or tool changes the catalogue behind the fixed localhost surface. It does not rewrite an attached agent. Adding an agent reuses existing Connections and Catalogue truth. It does not create another provider, connector, credential or invocation system.

## 6. Deep modules and interfaces

Only three product modules are public to callers. Protocol parsers, agent formats, storage repositories, credential/OAuth mechanics, product projection and host composition are internal seams. They may be substantial implementations, but they are not additional public products or authorities.

### 6.1 Connections

```ts
interface Connections {
  snapshot(query: ConnectionQuery): Promise<ConnectionSnapshot>;
  prepare(command: ConnectionCommand): Promise<ConnectionPlan>;
  apply(planId: PlanId, confirmation: OwnerConfirmation): Promise<ConnectionResult>;
}
```

`ConnectionCommand` is a closed union:

- `add_model`;
- `add_tool_source`;
- `reauthorize`;
- `enable`;
- `disable`; and
- `disconnect`.

The module hides source detection, OAuth, credential custody, health checks, refresh, schema normalization, catalogue publication, generation changes and disconnect cleanup. Interactive mutations use `prepare` and a content-bound owner confirmation; scheduled health and refresh are private maintenance transitions over the same connection lifecycle, not fabricated user approvals. `apply` is content-bound to an unexpired plan and expected source generation. It returns the accepted current result after response loss instead of repeating an ambiguous effect.

There is no universal connection table or generic mutation router. The interface is shared; local model and tool connections retain typed internal owners.

### 6.2 Catalogue

```ts
interface Catalogue {
  search(query: SearchQuery): Promise<SearchPage>;
  describe(address: ResourceAddress, revision: Revision): Promise<ResourceDescription>;
  invoke(request: InvocationRequest): Promise<InvocationResult | Continuation>;
  resume(request: ResumeRequest): Promise<InvocationResult>;
}
```

The catalogue federates current local and Enclavis projections at read time. Every model/tool identity includes its authority, connection generation and operation identity. A remote row is not copied into SQLite as domain truth.

`invoke` re-resolves the current authority and generation before any effect. A stale address or revision fails before dispatch. `resume` continues the same invocation and content-compares prior settled calls. It does not create a new attempt.

### 6.3 Agent Access

```ts
interface AgentAccess {
  snapshot(query: AgentQuery): Promise<AgentSnapshot>;
  prepare(command: AgentCommand): Promise<AgentPlan>;
  apply(planId: PlanId, confirmation: OwnerConfirmation): Promise<AgentResult>;
}
```

`AgentCommand` is `attach | repair | detach`. Discovery, precedence inspection, redaction, minimal editing, rollback and real-binary verification stay behind the interface. The previous seven-method public lifecycle is rejected as shallow: it made callers coordinate internal phases.

`apply` performs the complete approved transition and returns separate model/tool verification. Failed verification rolls back only the exact managed fragment. Drift is visible through `snapshot` and never repaired automatically.

An agent adapter may detect a supported installation, compile and apply Connect-owned configuration, and run real-binary canaries. It may not persist attachment state, issue or refresh credentials, decide scopes, call an upstream provider, retry ambiguous effects or define lifecycle status. Those responsibilities remain in `AgentAccess` and the daemon.

### 6.4 Internal authority seam

There are two real authority adapters, so the seam is justified:

- `LocalAuthorityAdapter`: local SQLite owners, OS credentials and local invocation.
- `EnclavisAuthorityAdapter`: released remote contracts and one account session.

The composition root selects the adapter from the resource address, not from a global mode. A command targets exactly one authority. A code-mode program may call resources from both, but every child invocation settles with its own owner.

### 6.5 Internal protocol and agent seams

Protocol adapters implement only `discover`, `normalize` and `deliver`. Agent adapters implement only `detect`, `compileManagedFragment`, `applyManagedFragment` and `runCanary`. They are internal directories, not separately published packages.

The deletion test is mandatory: deleting a proposed adapter abstraction must cause protocol- or agent-specific complexity to reappear in at least two implementations. Otherwise the abstraction is rejected as indirection.

The current Clavis connector and harness facades are migration inputs, not the target module structure. When a public module absorbs their behavior, callers and tests move to the public interface and the displaced facade is deleted in the same slice. The product never layers a new module permanently over the old lifecycle.

### 6.6 Internal product projection

One internal product-projection module derives Desktop and CLI read models from `Connections.snapshot`, `Catalogue.search/describe` and `AgentAccess.snapshot`. It may join safe current facts and choose display wording, but it owns no mutation, database row, lifecycle state or cache that survives daemon restart.

The UI renders this projection and sends typed commands to the owning public module. It does not join raw model, connector, tool or attachment records, keep optimistic `connected` state or infer success from configuration file contents.

### 6.7 Internal host composition

One internal host-composition module constructs, validates, starts and stops the three public modules, product projection, storage and adapters. Desktop, browser UI and CLI never construct these implementations. The daemon executable is a thin entrypoint over this composition.

The UI has one deliberately small internal host seam: `status` and the C0 lifecycle action set. The Tauri adapter reaches it through Tauri IPC; the browser adapter reaches it through the daemon's authenticated same-origin loopback HTTP transport. `connectd` issues a short-lived one-use ticket over the authenticated Unix control socket, the CLI places it only in the URL fragment, and the shared UI immediately removes that fragment before exchanging it for a short-lived in-memory session. The browser listener binds only to `127.0.0.1`, validates the exact Host and Origin, applies bounded request limits and CSP, and never exposes an unauthenticated admin operation. A missing, wrong, expired or replayed ticket/session is rejected.

The local and Enclavis authority adapters are the two real variants at the authority seam. Tests may use in-memory storage and credential adapters, but production has only one composition path. A packaging experiment that loses C0 is deleted; it does not survive as a second daemon assembly.

## 7. Process and endpoint topology

### 7.1 One daemon

`connectd` is the single per-user daemon; C0 packages it as an ad-hoc preview sidecar and C5 later upgrades the same release path to Developer ID signing. It:

- takes an exclusive process/database lock;
- owns the SQLite connection and migrations;
- owns OS credential-store access;
- exposes a control interface to Tauri and CLI over an OS-local authenticated channel and a capability-gated browser projection on loopback;
- exposes model and MCP endpoints only on loopback;
- owns connection health and catalogue refresh;
- brokers upstream calls; and
- issues short-lived attachment credentials.

Desktop exit does not stop active agent access. Uninstall stops the daemon, revokes local attachment generations and offers removal of Connect-owned config and state.

### 7.2 Agent-facing endpoints

- OpenAI-compatible `/v1/models`, `/v1/responses` and `/v1/chat/completions`;
- Anthropic-compatible `/v1/messages` and `/v1/messages/count_tokens` where required by a certified adapter;
- one MCP HTTP resource with current authorization discovery; and
- one token-helper command for agents that support command-backed credentials.

An adapter configures the same localhost origin for every authority. Upstream URLs never enter agent config.

### 7.3 Authentication

The daemon creates one local signing key in the OS credential store. Each attachment has an independent generation and scope. Helpers request access over the local control channel and receive at most five-minute model tokens. MCP uses the current standards-based authorization flow where the agent supports it; otherwise the signed `connect run <agent>` launcher injects a process-scoped token.

Daemon restart invalidates in-memory access tokens. Durable refresh/consent verifier material, where required by an agent, is generation-bound and stored as a verifier or OS-credential-store value—not plaintext in agent config.

The local security boundary is one signed-in OS user. Connect protects upstream secrets from agent configuration, prompts, logs and accidental cross-agent reuse; it does not claim isolation from malware already executing as that same user. Strong hostile-process isolation would require a different OS account or sandbox and is not silently implied by short-lived helpers.

## 8. Local persistence

Local beta uses one SQLite database in WAL mode with foreign keys and defensive settings enabled. There is one migration chain. Before opening SQLite, `connectd` verifies that the data directory is on a local filesystem and refuses NFS, SMB, AFP, WebDAV and unsafe FUSE mounts. It never opens WAL on a remote mount or silently creates a second per-host database.

| Table | Sole purpose | Forbidden content |
|---|---|---|
| `model_connections` | model endpoint/provider lifecycle and safe metadata | secret bytes, tool schemas |
| `tool_connections` | tool-source lifecycle, protocol and safe metadata | secret bytes, copied remote Enclavis rows |
| `oauth_operations` | restart-safe local authorize/refresh/revoke state | access/refresh token bytes |
| `model_catalogue` | revisioned models discovered from local-owned connections | remote authority truth |
| `tool_catalogue` | revisioned normalized operations and source digests | credentials, approval decisions |
| `attachments` | local agent desired state, managed-fragment digest, grant generation and verification | whole config files, upstream tokens |
| `invocations` | idempotency, dispatch state, approval continuation and terminal result bytes/reference | a second event ledger or remote attempt copy |
| `artifacts` | immutable content-addressed versions for large/binary results, user artifacts and MCP App assets | credentials, in-place byte mutation, remote Enclavis evidence |

`invocations` also represents code-mode child calls with `(parent_invocation_id, ordinal)` uniqueness. No `program_runs`, `approvals`, `events`, `jobs`, `audit` or `workflow` table is added for beta.

Raw bounded OpenAPI/GraphQL/Discovery source bytes may be held as SQLite BLOBs under the connection row's generation. Inline credentials are rejected before persistence. Normalized operations are rebuilt transactionally and become visible only as one complete revision.

Remote Enclavis projections are fetched through revisioned contracts and may be held only as bounded in-memory read caches. Restart discards them. The only durable hosted facts locally are safe deployment routing metadata and the account-session credential reference.

### 8.1 Local invocation spine

One `invocations` row is the complete local execution lifecycle. Its content identity is `(attachment_id, client_request_id, resource_address, catalogue_revision, input_digest)`; reusing a request id with different content fails before dispatch. A terminal result is either canonical JSON of at most 256 KiB stored inline or exactly one `artifact_id + sha256 + media_type + size`; it is never an ownerless locator.

| Stage | Durable meaning | Allowed next stage |
|---|---|---|
| `accepted` | identity, current connection generation, schema revision and input are frozen | `approval_pending`, `dispatching`, `cancelled` |
| `approval_pending` | the same invocation is waiting for a content-bound decision | `dispatching`, `denied`, `cancelled` |
| `dispatching` | one process owns the bounded dispatch lease | `succeeded`, `failed`, `effect_unknown` |
| `effect_unknown` | an external effect may have happened but cannot yet be proved | explicit provider reconciliation to `succeeded` or `failed` only |
| terminal | result/error reference and timestamps are immutable | none; replay returns the same terminal result |

Model streaming and tool calls use this same row. A process crash before `dispatching` can safely redrive. A crash after dispatch cannot guess or create a second attempt. Code-mode child calls use the same spine with a unique `(parent_invocation_id, ordinal)` and therefore add no workflow system.

Large, binary and MCP App bytes are written to an application-data content store at `sha256/<digest>` through temp-file, hash, fsync and atomic-rename before the transaction inserts the immutable `artifacts` row and terminal invocation reference. A crash before the transaction can leave only an unreferenced file, which startup reconciliation deletes; a committed row with missing or wrong bytes is corruption and never returns success. `invocations.result_artifact_id` and `tool_catalogue.app_artifact_id` are restrictive foreign keys.

Create, update/rename and delete use the same table as an append-only lineage: `(lineage_id, version)` is unique; an update inserts a new immutable version citing `prior_artifact_id`; delete inserts a content-free tombstone version. Reads of “current” choose the latest non-tombstoned version, while invocation results always cite an immutable version. Bytes are physically deletable only after every restrictive reference and retention obligation clears. Replay rehashes the bytes and returns the same inline result or artifact identity. This is one artifact owner, not a document database plus a blob system.

## 9. Credentials and OAuth

Credential custody and OAuth are internal implementation of `Connections`, not separately callable product modules. There is one local credential namespace and one lifecycle for API keys, OAuth grants and local endpoint secrets. Provider and protocol adapters consume bounded internal leases; they do not store, refresh, revoke or retry credentials themselves.

### 9.1 One local credential namespace

The OS credential-store adapter uses one application namespace and opaque identifiers derived from connection id, credential kind and generation. SQLite stores only the identifier, generation, safe account label, granted scopes and lifecycle state.

The daemon is the only reader. Desktop, CLI, agents, prompts and logs never receive an upstream credential.

### 9.2 Durable local OAuth

OAuth is internal to `Connections`, with three private operations:

```ts
begin(request): Challenge
complete(callback): Completion
maintain(request): MaintenanceResult
```

One `oauth_operations` row owns a logical authorize, refresh or revoke operation. PKCE verifier, OAuth state, device code and authorization code are stored temporarily through the OS credential store and deleted at terminal state. Provider tokens move directly into the connection's credential generation.

No database lock spans browser, network or credential-store I/O. A possible post-dispatch response loss becomes `effect_unknown` and fences the connection; it is never silently retried. Provider SDK automatic refresh and retry are disabled.

### 9.3 Disconnect

Disconnect first makes the connection ineligible, then revokes where supported, purges the OS credential and removes its catalogue generation. A crash resumes the same operation. A deleted credential cannot be selected merely because an old SQLite backup contains its locator; missing credential-store material leaves the restored row disconnected.

## 10. Catalogue and protocol breadth

### 10.1 Identity and pagination

`ResourceAddressV1` contains:

```text
authority_id + connection_id + connection_generation + resource_kind + operation_key
```

Display name is never identity. Different connections may expose `search`, `create` or any other duplicate name.

Every connection publishes one monotonic catalogue revision and digest. Search cursors bind the authority revision set and query. A stale cursor returns `catalogue_changed`; it never invokes against a different schema.

### 10.2 Complete-or-non-ready normalization

A source is either completely normalized or non-ready. There is no operation cap or prefix publication. Source-byte, parser-complexity, operation-count and result-size quotas reject the whole revision with exact counts.

Required adapters:

- MCP using the official SDK and current protocol, plus pinned compatibility versions required by supported agents;
- OpenAPI 3.0 and 3.1;
- GraphQL introspection with bounded generated operations, never arbitrary model-written queries;
- Google Discovery;
- governed websites with explicit origin and read/write policy; and
- portable custom tool manifests.

The website adapter is not a generic server-side fetch. Its first release is read-only, origin-bound and SSRF-denying. Browser automation or authenticated writes require a later explicitly approved adapter capability.

### 10.3 Executor directory

The reviewed source baseline is Executor commit `d572658d74097917412256f10a3ea2e3974f44dd`. A source change creates a new manifest version and cannot silently inherit the old parity claim.

The source-pinned baseline is 86 directory records:

- 19 OpenAPI;
- 5 GraphQL;
- 14 MCP;
- 21 Google Discovery; and
- 27 Microsoft Graph scope presets.

A generator—not a hand-maintained list—produces the public manifest from the pinned source. Every record is `ported_with_attribution | already_equivalent | unsupported_with_gap`. A parity claim requires zero functional gap, licence clearance and live installation of representative real entries.

“Thousands of tools” requires at least 3,300 distinct reachable operations with duplicate names and no truncation. It does not mean 3,300 cards or schemas in an agent prompt.

Directory count is not capability parity. C0 adds a source parser that emits:

```text
ExecutorCapabilityManifestV1 {
  source_repository,
  source_commit,
  source_license_digest,
  entries[]: {
    capability_id,
    category,
    source_locators[],
    shipped_reachable,
    disposition = equivalent | ported_with_attribution | blocking_gap,
    connect_owner,
    delivery_task,
    live_proof,
    license_status,
    evidence_refs[]
  },
  manifest_digest
}
```

The generator's explicit corpus boundary is the shipped surface that can be named without interpreting arbitrary implementation helpers: the five preset registries; the CLI `Command.make` registry; the MCP server `registerTool`/`registerAppTool` registry; declared app/package, Docker and deployment entrypoints; and every pinned-upstream `e2e` `*.test.*`/`*.spec.*` suite identity. It does not claim that every exported function or source file is a product capability. Each corpus parser verifies the registry shape and exact locator, and generated-diff CI fails on an added/deleted/unclassified item or changed locator. Required categories include:

- protocol and preset discovery;
- qualified catalogue search, describe and invocation;
- policy, elicitation/approval and authorization continuation;
- QuickJS code mode and deterministic resume;
- durable artifact create/show/update/delete and MCP Apps;
- large-catalogue and real-agent behavior; and
- CLI, Desktop, hosted and self-hosted packaging surfaces.

Claims are explicit:

- “Executor tool-surface parity” requires zero gap across connection, catalogue, invocation, continuation, code-mode, artifact and MCP App entries plus C2-C3 live proof.
- Unqualified “Executor parity” additionally requires zero packaging/deployment gap. It remains blocked while Windows, Linux, Docker or Cloudflare assemblies are deliberately out of scope; Enclavis hosting cannot be used to conceal a missing public self-host option.

Each generated corpus entry has one exact delivery gate: agent attachment entries are `C1/C1-LIVE`; connection, discovery and the five preset registries are `C2/C2-LIVE`; catalogue, invocation, continuation, code-mode, artifact and MCP App entries are `C3/C3-LIVE`; explicitly hosted behavior is `C4/C4-LIVE`; packaging and deployment surfaces are `C5/C5-LIVE`; and deliberate Windows/Linux/Docker/Cloudflare gaps are `post-beta-unsupported` for both fields. Mixed ownership or a missing classification fails generation.

The manifest maps behavior to Connect owners; it never imports Executor's database, vault, OAuth, policy, catalogue or execution authority.

### 10.4 Bounded code mode

Code mode is an optional internal implementation of `Catalogue.invoke`, exposed to agents as one `execute` tool only after ordinary invocation is stable.

A pinned QuickJS process exposes only search, describe and authority-qualified invoke callbacks. It has no direct network, filesystem, process, environment, module, clock or random API. Each host call has a deterministic parent/ordinal/input identity and uses the ordinary invocation row. Approval resume reruns the deterministic program and returns already settled child results without redispatch.

### 10.5 Artifacts and MCP Apps

Tool results may create immutable artifact versions through the one local artifact owner. Agents receive typed artifact metadata and an authenticated localhost URL, never a filesystem path or daemon credential. Create, show, update/rename and delete operate on one versioned lineage; the same immutable version/digest is returned on replay.

MCP App resources are stored as artifacts and opened only in a dedicated sandboxed webview origin with a deny-by-default CSP. The app receives no Node/Tauri bridge, OS filesystem, ambient network, cookies, local storage or Connect bearer. Its narrow message bridge can read its declared artifact bundle and invoke only the parent invocation's already-authorized tool continuations. Closing the view grants no durable authority. A malformed bundle, digest mismatch, undeclared external resource or bridge request outside the parent scope fails visibly.

## 11. Agent Access

### 11.1 One stable agent configuration

Each supported agent receives exactly:

- one Connect model provider/base URL;
- one Connect MCP server;
- a command helper or launcher path; and
- no upstream or Enclavis credential.

Adding a provider, MCP server or Enclavis account does not rewrite agent config.

### 11.2 Safe mutation

For every agent/version, the adapter manifest pins:

- executable/bundle identity;
- official global and project config paths;
- precedence rules;
- model protocol;
- MCP protocol;
- safe credential mechanism;
- mutation method;
- managed keys;
- rollback method; and
- real-binary canaries.

The adapter reads only documented sources, redacts unrelated values and plans exact managed-key changes. It prefers an official idempotent CLI. Otherwise it uses a comment-preserving format editor, content-compares the source, writes beside the target with restrictive permissions and atomically renames.

Unknown versions remain visible but unsupported. There is no generic fallback writer.

### 11.3 One attachment lifecycle

User-approved agent acquisition is a separate C3 requirement: Connect may offer
installation only from a pinned official registry entry with platform, package
identity, integrity evidence and a bounded installer method. Acquisition must
be approved as an exact provenance/target operation, settle before normal
detect/configure/canary attachment begins, and report unsupported or unavailable
vendor entries explicitly. Adapters never execute arbitrary installer commands.

Every supported agent uses the same transition:

1. detect the binary/version and effective configuration sources;
2. snapshot and digest the exact source generation;
3. prepare a redacted, content-bound plan showing only Connect-owned changes;
4. after owner approval, stage a new attachment generation and apply only the managed fragment;
5. run one real model canary and one real MCP canary through `connectd`;
6. activate the generation only when both canaries pass; otherwise revoke it and roll back the exact managed fragment; and
7. on detach, revoke the attachment generation and remove only the managed fragment.

`repair` is the same owner-approved transition against a drifted source generation. It is never an automatic rewrite. The adapter supplies format/version knowledge; `AgentAccess` owns the transition, state and outcome.

The `attachments` row records the staged transition, source digest and grant generation before configuration changes. After restart, `AgentAccess` resumes verification or revokes the staged generation and rolls back the exact managed fragment; it never guesses that attachment succeeded.

### 11.4 Delivery sequence

The first slice certifies Codex and Claude Code because they exercise the OpenAI Responses and Anthropic Messages dialects. Pi and OpenCode follow. Hermes, Grok Build, Kimi Code, Kilo Code, Cursor CLI, Droid and DeepSeek Harness fill out the eleven-starter-agent matrix. An agent with no documented compatible custom-model surface remains MCP-only until the vendor exposes one; Connect does not manufacture a hidden proxy configuration.

The release never claims native session control, resume, filesystem mediation or Workspace containment for these attached agents.

## 12. Optional Enclavis adapter

The public adapter contains only:

- system-browser account sign-in;
- safe hosted connection/catalogue projections;
- remote connection commands;
- authority-qualified model/tool invocation;
- approval/auth continuations; and
- authenticated streaming of hosted artifacts/MCP App bundles without local persistence; and
- agent-grant registration and revocation.

It contains no hosted provider profile, connector implementation, credential store, policy engine, retry scheduler, evidence recorder or remote database model.

Clavis exposes one versioned contract matching the three public module interfaces. A compatibility matrix binds public release, remote contract version and minimum Clavis release.

### 12.1 One internal production RemoteChannel

`EnclavisAuthorityAdapter` owns exactly one internal `RemoteChannel`. It is a secure multiplexed transport to hosted Enclavis, not another public module, daemon, authority, invocation owner or event ledger. Every local-only Connect journey remains fully usable when the channel is absent.

The pool key is `(normalized_deployment, authority, stable_account_principal, account_session_generation, protocol_role)`. A rotating bearer token is never part of identity. The existing account credential owner supplies a fresh short-lived credential for every connection and reconnection. Pool construction is single-flight, and every connection actor is generation-fenced so stale cleanup cannot remove its replacement.

The state machine is `idle -> connecting -> handshaking -> replaying -> ready`, with `handshaking -> refreshing_auth -> reauth_required`, `ready -> reconnecting -> connecting`, and `any -> draining -> closed`. `ready` means authentication, protocol negotiation and replay of every current registration have completed; an open socket is not readiness.

Handshake negotiates protocol version, capabilities, frame limits, heartbeat interval and in-flight limits. The server derives the Account principal from the bearer credential; the client never asserts identity. Non-localhost transport requires `wss://`. Unsupported versions, missing required capabilities, malformed frames and identity mismatch fail closed.

The pool holds explicit consumer leases, registrations, invocation streams and artifact streams. It evicts a channel only after all four counts reach zero and the idle timeout expires. Registrations are reference-counted declarations:

- `0 -> 1`: declare the exact binding once;
- `n -> n+1` and `n -> n-1`: no wire operation;
- `1 -> 0`: best-effort undeclare; and
- reconnect: replay only the complete current registration set, never arbitrary historical outbound frames.

### 12.2 Remote effects, streams and recovery

Every hosted effect uses the existing stable invocation identity derived from attachment, client request, authority-qualified resource, catalogue revision and input digest. Remote Enclavis atomically creates it, returns the existing invocation for an identical identity or rejects identity reuse with different content. If a connection disappears after a write may have arrived, Connect marks the outcome ambiguous and reconciles by the original identity or remote status lookup; it never emits a blind replacement effect. Remote Enclavis remains canonical owner of attempts, event sequence, immutable terminal result, evidence and Audit.

A remote stream carries monotonic sequence numbers, zero or more progress events and exactly one immutable terminal result. An identical duplicate `(sequence, digest)` is harmless; a duplicate sequence with a different digest is a protocol violation. A gap stops delivery and requests replay from the last contiguous position. Active cursors and request correlations are bounded in memory and discarded on restart; Connect creates no local remote-attempt, event or evidence mirror.

A response waiter is registered before its frame becomes visible to the writer and is drained on cancellation, timeout, disconnect or shutdown. No waiter survives a socket generation. Ordinary, control and per-stream queues are bounded; heartbeat and cancellation use an independent priority lane, so one slow stream cannot block liveness or another stream. Overload is rejected explicitly. Effects, approval continuations, terminal results and canonical events are never silently dropped.

Liveness requires round-trip ping/pong proof; inbound traffic alone is insufficient. On failure, the channel stops normal writes, closes within a bounded deadline, marks uncertain effects ambiguous, drains waiters, reconnects with capped exponential full-jitter backoff, obtains fresh authentication, negotiates again, replays current registrations, resumes streams and only then returns to `ready`. The attempt counter resets only after a stability window. One `401` may trigger one single-flight credential refresh; revoked grants, sign-out and `invalid_grant` move directly to `reauth_required` without a reconnect storm.

Transport telemetry is limited to state changes, queue depths, reconnect counts, round-trip time, binding counts and sequence diagnostics. It never contains credentials, prompts, model outputs, tool arguments/results, artifact bytes or protected remote event payloads, and it is not Audit. Durable credentials remain in the OS credential store and short-lived access tokens remain memory-only. Sign-out increments or revokes the account-session generation, closes its pooled channel and immediately removes hosted eligibility while local models and tools continue.

The pinned xAI Grok Build Computer Hub connection is the behavioral reference for pool construction, declaration replay, liveness, bounded queues and full-jitter recovery. Connect explicitly rejects the weaker RelaySync behavior in which a cursor may advance when an event merely enters an in-process channel rather than reaching the peer.

Cutover is complete only when:

1. the public release is signed and content-pinned;
2. Clavis consumes that release or protocol version;
3. every migrated public artifact is deleted from Clavis;
4. source/import scans reject its reintroduction;
5. the public repository builds with no Clavis checkout or private registry; and
6. removing Clavis does not affect the full local journey.

## 13. Repository and packaging

```text
enclavis-connect/
├── CONTEXT.md            # small domain glossary used by plans, code and adapters
├── apps/
│   ├── desktop/          # Tauri shell and UI only
│   └── daemon/           # thin executable entrypoint
├── packages/
│   └── connect/          # the only public product package and CLI
│       └── src/
│           ├── connections/
│           ├── catalogue/
│           ├── agent-access/
│           ├── contracts/
│           └── internal/
│               ├── adapters/     # protocol, agent, local and Enclavis adapters
│               ├── composition/  # sole construction/start/stop path
│               ├── credentials/  # one local namespace and durable OAuth
│               └── projection/   # read-only Desktop/CLI product view
├── fixtures/
│   ├── protocols/
│   ├── agents/
│   └── executor/
├── tests/
│   ├── conformance/
│   └── live/
├── docs/
│   ├── PLAN.md
│   ├── ARCHITECTURE.md
│   └── SECURITY.md
├── LICENSE
├── THIRD_PARTY_NOTICES
└── pnpm-workspace.yaml
```

`packages/connect` is the only published JavaScript package. Its export map exposes the client/CLI and the three product contracts; it does not expose `internal/*`. Protocol and agent adapters remain internal until a real third-party extension requirement exists. This prevents a premature plugin platform.

The implementation language is TypeScript. The Desktop shell is Tauri and the browser host is served by the same `connectd` process. Both hosts consume the exact same built UI source and the same daemon-owned SQLite state; neither host constructs a product graph or becomes a second daemon.

The selected C0 sidecar path is a Node 24.19.0 SEA built from the official darwin-arm64 distribution, whose archive and LICENSE bytes are pinned and verified in `sources/runtime-pins.json`. The signed macOS app grants its Node sidecar the narrow JIT entitlement required by V8 while keeping the C3 bounded QuickJS interpreter's WebAssembly runtime available. It bundles SQLite and the credential adapter, requires no system runtime, and is staged once in Tauri's external-binary slot and once in a versioned Connect-owned application-data runtime location for npm lifecycle installation. The preview release command builds one daemon payload, builds the shared UI once, creates an ad-hoc signed `.app` and `.dmg`, then copies the exact final sidecar bytes into the npm tarball. No second daemon packaging path survives.

C0 ships `enclavis-connect-<version>.tgz` and `Enclavis-Connect-<version>-macos-arm64.dmg` as local developer-preview artifacts. The release inventory records `Developer Preview — not notarized`, `ad-hoc`, `not_run` notarization, exact artifact hashes, the daemon sidecar digest and shared UI digest. Developer ID signing, notarization, stapling and warning-free public Gatekeeper distribution are deferred to the repeatable C5 release gate. Intel and other operating systems remain explicit post-beta gaps.

The Tauri host is intentionally thin and idle-efficient. It has no tray, updater, telemetry, watcher, background window, framework runtime or unnecessary plugin. Its stable release profile is `codegen-units = 1`, `lto = true`, `opt-level = "s"`, `panic = "abort"`, `strip = true`, with unused commands removed. The exact shared UI is dependency-free and copied as files into both the npm UI payload and Tauri frontend; the five files are `index.html`, `app.js`, `render.js`, `styles.css` and `refresh-controller.js`, with one content digest and no duplicate UI authority.

The shared UI refresh is change-aware at the host seam: one immediate refresh, no overlapping request, no timer while hidden or unfocused, immediate refresh on visibility/focus, then a visible-and-active-only 15-second interval with bounded 60-second failure backoff. The deterministic guard and C0-LIVE evidence must prove hidden and backgrounded polling stops, one foreground refresh occurs and state remains correct for the real Chrome observer and installed Tauri host. This follows the Tauri size guidance and Apple's timer/App Nap guidance: use a small release, avoid periodic work when idle, and do not rely on App Nap to hide work.

The C0 artifact inventory and live proof record exact `.app`, `.dmg`, Tauri executable, daemon sidecar and shared-UI byte sizes. The installed release artifact is measured over a five-second quiescent window across the Tauri parent, every newly owned WebKit child process and `connectd`, recording process count, RSS/footprint, CPU sample/wakeups where available, network connections and file activity. `docs/live-proof/resource-profile-v1.json` is hashed into the release inventory and artifact set; its ceilings are variance-based headroom over the observed clean baseline, and any available measurement violation fails C0-LIVE.

Every distribution carries the Enclavis MIT license, the verified Node runtime LICENSE and generated Tauri/Rust license texts from the locked Cargo metadata. The npm package uses a real local `npm install <exact-tarball>` probe and the installed `node_modules/.bin/enclavis-connect`; the Tauri leg remains Node-free.

## 14. Delivery plan

### 14.1 Production-live milestone contract

Every milestone has two different gates:

1. **Merge safety** — types, lint, unit, fixture, conformance, migration, security and failure-injection checks may block unsafe code from merging.
2. **Product acceptance** — only the milestone's production-live journey can mark it complete, unblock a dependent milestone or support a product/release claim.

A green automated suite is never product acceptance. Test doubles, in-memory adapters, mocked HTTP, fixture catalogues, direct database edits, direct internal-module calls and source-tree/dev-server demonstrations cannot complete C0–C5.

Every production-live journey must:

- install exact production-shaped release-candidate artifacts in a fresh disposable local macOS state with no source checkout, private registry or pre-existing Connect state; C0–C4 record their actual ad-hoc/signed/notarized status, while C5 requires the exact publication certificate and notarization path;
- use the public Desktop UI and, where the journey names it, the packaged npm CLI; browser automation or Computer Use may operate those surfaces, but may not call internal modules or private test routes;
- use the released `connectd` sidecar and real SQLite/OS credential-store implementations;
- use real supported agent binaries, real model endpoints/accounts and real tool sources required by that milestone; locally hosted software counts only when it is the actual supported product, not a stub transport;
- begin from recorded clean state and exercise installation/configuration rather than seeding database rows or copying prepared config;
- prove the happy path, one milestone-specific failure/recovery path, UI/CLI state after reload and daemon restart, and cleanup/uninstall behavior relevant to the slice;
- reconcile the visible result with the owning module snapshots and durable state without exposing credentials; and
- produce an immutable versioned live proof bundle whose `commit_sha` names the exact release/source commit (which must exist and be an ancestor of the later evidence commit), and whose artifact inventory can be rehashed from a supplied immutable release-artifact root.

The versioned live proof contains one canonical `artifact_set_sha256` (the SHA-256 of the canonical release inventory, including release metadata and the resource-profile digest), one integrated real-Mac environment, exact `.dmg` and `.tgz` artifact hashes, the `browser` and `tauri` host observations, immutable hashed evidence files, redacted public transcripts, owner snapshot digests, security-negative results and a `pass | fail | blocked` verdict. The journey installs the exact npm tarball, runs the installed `enclavis-connect` command to obtain its public capability URL, observes the rendered page with installed Chrome Headless over CDP using a fresh isolated profile, runs the exact-tarball `npx` browser smoke the same way, mounts the exact DMG, copies it through public macOS actions and launches the installed Tauri app with Launch Services (`open -na`). The Tauri observation records the actual rendered window screenshot; it does not enable WebKit inspection, use Safari settings or use OCR. It proves both hosts observe one `connectd`/SQLite owner, process kill/recovery, reload/state preservation, explicit removal, hidden/background idle behavior and daemon survival after each control panel quits. Process identities hash executable bytes, never path strings. A VM may provide optional clean-host evidence, but is never a product dependency or a C0 requirement.

The C0 runner is `scripts/c0-live.mjs`; it is bound to the exact inventory and performs the public npm install, installed-command `/usr/bin/open` handoff plus capability redemption, exact-tarball `npx` public handoff plus a separate gate-owned isolated render, DMG mount/install, Launch Services Tauri launch, screenshot-backed rendered observation, owner/recovery, security-negative and cleanup checks. It emits an append-only artifact-bound `LiveProofV10` bundle under `docs/live-proof/C0/<artifact_set_sha256>/` and refuses to reuse an existing directory. It does not accept typed pass fields, fixture catalogues, source-tree UI, direct HTTP positives or direct internal-module calls as evidence. Owner-socket ticket issuance may set up an independent renderer or security negative, but can never prove the public command. `started_at` is recorded before any journey action, every required evidence schema is parsed and reconciled, and raw public transcripts are redacted to stable placeholders. A 30-day proof TTL is recorded as `expires_at`; pass validation requires the exact artifact root, non-expired evidence, one integrated machine, both non-substitutable browser observations, the browser capability negatives, recovery, daemon survival after browser/Tauri quit and both cleanup outcomes.

The public browser proof is intentionally limited: opener success joined to unique ticket redemption establishes page execution far enough to obtain the authenticated browser session, but does not establish the operator browser's handler PID, a new tab/window, exact pixels, or that the operator saw it. The gate-owned render supplies the independent pixels/DOM observation and is always recorded with its spawned-child PID/start identity and isolated-profile fact.

For C0, the proof is produced on one Mac by whoever runs the gate: digest-sealed evidence files and an append-only directory show that the bundle was not altered after writing, but do not show that the runner was honest, since the runner can rewrite the recorded observation and conclusion together and hide a process from the resource numbers. Closing that gap needs a signature from a machine the project does not control; it is deliberately out of scope for C0 and planned for a later milestone.

The preview release command writes one immutable, artifact-bound inventory after the exact DMG/npm pair is known. The C0 runner independently schema-validates the observations, recomputes evidence digests and invokes the exact `--require-pass --bundle-root ... --artifact-root ...` validator with the supplied artifact root. Raw status JSON is kept separate from redacted command transcripts, and paths are sanitized to stable placeholders before evidence persistence. Installed Tauri foreground evidence uses only public Launch Services plus a short-lived AppKit observer: `NSWorkspace.OpenConfiguration.activates` requests foreground activation, then `NSRunningApplication.activate`, `isActive` and `NSWorkspace.frontmostApplication` prove the result. It never uses AppleScript, System Events, Accessibility, Safari automation, WebKit inspection or OCR. Browser stop/uninstall actions use a detached short-lived executor over the same lifecycle mapping because the daemon may terminate while the action completes; the UI reports acceptance and C0 reconciles the terminal owner/state result. Tauri lifecycle acceptance may use the explicit test-safe `open -na <app> --args --c0-lifecycle=...` envelope, which enters the same app-owned IPC/daemon mapping as the visible controls and creates no helper or alternate owner.

The public repository stores the redacted manifest, exact screenshot/evidence files and content hashes under `docs/live-proof/<milestone>/<artifact_set_sha256>/`. `commit_sha` names the exact release/source commit and may be an ancestor of the later evidence commit. The artifact inventory names immutable DMG/npm release assets and is rehashed from a supplied artifact root during live acceptance; a pass is never satisfied by a manually typed digest or by the evidence note itself. Existing proof directories are never deleted or overwritten. The validator parses and reconciles the current plan bytes, source ancestry, release metadata, inventory/resource digests, named browser negatives, rendered host evidence, owner snapshots and installed-DMG resource record. It accepts a blocked structural bundle without binaries; a pass additionally requires the artifact root, real hashed evidence files, ad-hoc release verification, browser security negatives and the integrated C0 runner's recovery/cleanup records. Future signed/notarized publication should use GitHub Actions build attestation and immutable release assets; ordinary CI has no release permissions. Secrets, access tokens and private account data are never evidence. A missing, expired, manually edited, fixture-backed or artifact-mismatched bundle is a failed milestone.

Parallel lanes may merge after their own merge-safety gates, but they do not independently complete a milestone. Milestone acceptance runs once against the integrated release-candidate commit. A failed live journey reopens the owning lane and the entire journey reruns from a fresh environment after repair; a partial rerun cannot turn the milestone green.

### C0 — Repository and contract spine

Artifacts:

- public repository and MIT licence;
- `CONTEXT.md` defining Connection, Resource Address, Attachment, Managed Fragment, Generation, Authority and Artifact;
- `packages/connect`, Desktop and daemon skeletons;
- the three module interfaces and canonical JSON fixtures;
- the versioned live proof schemas, redaction rules and `docs/live-proof/` validator;
- the one internal composition path and read-only product-projection fixture;
- authority-qualified resource identities;
- source-generated `ExecutorCapabilityManifestV1` with every shipped capability classified;
- lightweight Tauri release profile, shared-idle refresh guard and artifact-bound resource profile;
- package/import direction guard;
- source provenance and `THIRD_PARTY_NOTICES` pipeline;
- shared UI/host-adapter contract, browser capability rules and ad-hoc DMG/npm packaging ADR; and
- clean-machine CI with no Clavis/private-registry access.

Production-live acceptance (`C0-LIVE`):

- Install the exact `enclavis-connect-<version>.tgz` with `npm install <exact-tarball>` and run the installed `enclavis-connect` command. It ensures one packaged `connectd`, invokes `/usr/bin/open` for a public capability, and cannot succeed until the shipped page redeems that exact capability. An independent owner-socket ticket is then used by installed Chrome Headless with a new isolated profile and CDP remote debugging to assert the rendered empty Connections, Catalogue and Agents projection without fixture content; that render ticket can never prove the public command. The exact-tarball `npx` command has the same separate public-handoff and owned-render observations.
- Mount the exact `Enclavis-Connect-<version>-macos-arm64.dmg`, copy the app through public macOS actions, and launch the installed app with Launch Services (`open -na <installed-app>`). It renders a screenshot of the exact shared UI build and observes the same product projection as the browser/npm surface; `NSWorkspace.OpenConfiguration.activates` plus AppKit `NSRunningApplication`/`NSWorkspace` evidence must prove the installed app is frontmost before the screenshot counts. No direct inner executable launch, source-tree UI, AppleScript/System Events or Accessibility automation, Safari remote automation, WebKit inspectability toggle or OCR is accepted.
- Exercise browser and Tauri concurrently, terminate `connectd` at the OS process level, and prove one bounded restart, exactly one loopback listener owned by the recorded daemon PID, one SQLite owner and agreement between both host observations.
- Reload the browser surface after daemon recovery by reopening it through the exact public command and exchanging a fresh one-use capability; relaunch the Tauri app. The daemon and empty state recover without a source tree, development server or private dependency.
- Exercise missing, wrong, expired and replayed browser capabilities plus hostile Host/Origin attempts; all fail closed.
- Uninstall once while preserving state and once with explicit state removal. The daemon, versioned runtime registration and Connect-owned files follow the selected outcome.
- Prove the shared UI's hidden/background behavior on the real browser and installed Tauri window: no periodic status request while hidden, blurred or backgrounded, one immediate foreground refresh, no overlapping request and correct state after returning active. Fully quit each UI and prove the same `connectd` PID/owner remains available before cleanup.
- Record the exact DMG/npm artifacts, payload/UI digests and sizes, ad-hoc/not-notarized status, process identities and owner snapshot digests, public actions, Chrome-CDP rendered DOM evidence, installed-Tauri screenshots, exact-tarball `npx` evidence, redacted UI/CLI transcript, recovery outcome, filesystem cleanup and five-second installed-DMG parent+WebKit+connectd idle resource measurement. The resource report includes the artifact-bound conservative budget comparison, network/file activity and privileged wakeup availability. A missing or violated available metric fails C0-LIVE. This proof cannot satisfy the later C5 signed/notarized-release claim.

Merge-safety checks additionally enforce the import/export direction, the sole composition path, no private imports, the file-size limit and the deletion test. Lightweight guards deterministically reject weakened release-profile values, forbidden Tauri plugins/features/resources, duplicate UI bytes and sub-second/unconditional polling. They can fail C0 but cannot pass `C0-LIVE`.

### C1 — First useful local vertical

Artifacts:

- SQLite migration chain and OS credential adapter;
- local model connection and model catalogue;
- outbound MCP connection and tool catalogue;
- local model/MCP endpoints and short-lived grant helper;
- one read-only product projection feeding the Connections, Catalogue and Agent Access UI;
- one shared attachment transition used by both first agent adapters;
- Codex and Claude Code adapters; and
- disconnect, restart and response-loss recovery.

Production-live acceptance (`C1-LIVE`):

Install the C1 release-candidate artifacts in a new clean environment. Through Desktop—not seeded state or internal calls—connect one real OpenAI-compatible or supported local model and one real MCP server. Detect and attach real supported Codex and Claude Code binaries through the same `AgentAccess` transition. In each native agent, perform one visible model exchange and invoke one harmless tool, then add a second real MCP source through Desktop and show that both agents can use it without either agent configuration being rewritten.

Close/reopen Desktop, then boot out and bootstrap Connect's exact installed GUI LaunchAgent through its packaged CLI. This is the durable launchd lifecycle a login would exercise, but confines the proof to Connect rather than signing the owner out of macOS. The replacement daemon must have a distinct PID; the UI, CLI and both native agents must still agree on the available model/tools. Detach one agent through Desktop and prove its Connect-owned configuration and grant are removed without altering unrelated settings or the other agent.

The same live slice terminates `connectd` after an approved managed fragment is atomically installed but before its canaries or activation complete. After restart, `AgentAccess` must deterministically either finish both real-binary canaries and activate the same staged generation, or revoke that generation and roll back the exact managed fragment. It must not issue a second generation, report a partially verified attachment as active or change unrelated agent configuration.

`C1-LIVE` evidence includes the installer/package hashes, exact agent versions, upstream identities without secrets, before/after redacted agent configs, visible native-agent outcomes, owner snapshot digests, controlled LaunchAgent reset state, mid-attachment recovery and detach cleanup.

No Executor-parity or six-agent claim is allowed at C1.

### C2 — Directory and protocol breadth

Artifacts:

- generated 86-record directory with attribution;
- durable local OAuth inside the one Connections lifecycle;
- OpenAPI, GraphQL, Google Discovery, governed website and custom-manifest adapters;
- complete-or-non-ready ingestion;
- qualified pagination and tool scopes;
- durable artifact create/show/update/delete plus authenticated localhost delivery; and
- Pi and OpenCode adapters.

Production-live acceptance (`C2-LIVE`):

- In a fresh environment, install the accepted C1 artifact, reproduce the C1-LIVE connected state through public UI/actions, then upgrade using the packaged C2 release candidate; do not migrate seeded development data.
- Through Desktop, install one real source of every supported protocol kind: MCP, OpenAPI 3.0, OpenAPI 3.1, GraphQL, Google Discovery, governed website and portable custom manifest.
- Complete at least one real Google or Microsoft system-browser OAuth flow, restart before token refresh, then prove refresh and disconnect through the same Connections lifecycle without reauthorizing each attached agent.
- Generate the catalogue from the pinned real source set and reconcile at least 3,300 reachable operations, including duplicate display names, against source counts and digests with zero unclassified or silently dropped operation.
- From a real attached agent, search, describe and harmlessly invoke at least one operation from every protocol adapter. A fixture-only catalogue or direct Catalogue call does not qualify.
- Change one real source revision and prove stale-cursor/stale-invocation rejection. Interrupt real network access and prove the last complete revision remains honest while the affected source is unavailable.
- Attach real Pi and OpenCode binaries and invoke the existing model plus one real tool without rewriting Codex or Claude Code configuration.
- Through an attached agent, create, show, update, replay and tombstone one real large or binary artifact; restart between create and replay and verify the same immutable bytes/digest.

`C2-LIVE` evidence includes redacted OAuth/browser proof, the source inventory/digests, no-loss reconciliation, one visible invocation per protocol, outage/revision behavior, four-agent state and artifact hash/replay history.

### C3 — Full agent and code-mode claim

Artifacts:

- a certified starter-agent matrix for Pi, Hermes, Claude Code, Codex,
  OpenCode, Grok Build, Kimi Code, Kilo Code, Cursor CLI, Droid and DeepSeek
  Harness;
- a Cursor CLI adapter using Cursor's documented global MCP surface, with an
  explicit model-routing capability record rather than an invented custom
  provider configuration;
- bounded QuickJS code mode;
- local approval and deterministic resume;
- sandboxed MCP App rendering over immutable artifacts; and
- complete agent-version certification matrix.

Production-live acceptance (`C3-LIVE`):

- In a fresh environment, install the accepted C2 artifact, reproduce its live connected state through public UI/actions, then upgrade with the packaged C3 release candidate and attach every installed supported member of the eleven-agent starter matrix through the same `AgentAccess` lifecycle.
- In every starter agent whose documented provider surface supports Connect's local model endpoint, list the same authority-qualified catalogue revision and complete one real model exchange plus one harmless tool invocation. Cursor CLI is exercised through its documented MCP surface and is not described as model-routed unless a documented Cursor model-provider surface has been verified. Comparing configuration files or calling the daemon directly does not qualify.
- From one real agent, run one bounded code-mode program that searches and composes three real read operations through ordinary Catalogue invocations.
- Start one real write from a native agent, observe the approval in Desktop, approve it there and prove resume returns the same invocation without repeating prior reads or the external effect.
- Open one real MCP App from its content-addressed bundle in the packaged Desktop sandbox and prove its intended interaction works while ambient network, filesystem and daemon credentials remain unavailable.
- Kill one native agent during work and prove the other attached starter agents and `connectd` remain healthy. Create real config drift/conflict, run an intentionally failing canary, observe exact rollback, then approve repair and detach.

`C3-LIVE` evidence includes the eleven starter-agent availability/version matrix, real-agent recordings/transcripts for every supported attachment, catalogue digest agreement, child invocation identities, the external write receipt, approval/resume proof, sandbox denial proof and failure-isolation/config-repair outcomes. Any unavailable binary or upstream capability gap remains explicit rather than being counted as support.

Only after C2 and C3 may the product claim the exact pinned Executor tool-surface parity and eleven-starter-agent support. Unqualified product parity remains blocked by any packaging/deployment gap in the generated capability manifest.

### C4 — Enclavis authority and Clavis cutover

Dependency: a C2 release that has passed `C5-LIVE(C2)`. C4 needs the signed protocol/catalogue/artifact contract for hosted tools; it does not depend on C3 code mode, Hermes, OpenClaw or a six-agent claim.

Artifacts:

- public Enclavis adapter;
- one internal, generation-fenced multiplexed `RemoteChannel` beneath `EnclavisAuthorityAdapter`;
- released remote contracts;
- account session in OS credential store;
- federated catalogue cursor/revision behavior;
- remote approval/auth continuation mapping;
- hosted artifact/MCP App streaming through the localhost sandbox without a SQLite copy;
- signed release consumption in Clavis; and
- deletion/source-mirror guards.

Production-live acceptance (`C4-LIVE`):

Install the signed C2+C4 release candidate on a clean Mac and sign into a deployed, release-version-compatible Enclavis environment through the public system-browser flow. Localhost, fixture servers and direct token injection cannot stand in for the hosted authority.

From one real attached agent, use a local model, a local MCP tool, a real Enclavis subscription model and a real Enclavis-governed tool without reconfiguration. Complete one real hosted approval or authorization continuation through Desktop. Stream one hosted artifact or MCP App bundle through the localhost sandbox and prove no local artifact row or persistent remote-domain copy is created.

Run two real attached agents under the same stable Account principal and session generation and prove they share one physical channel. Through that channel, stream a real hosted model response and tool result. Disconnect after a real effect is accepted but before its response: reconciliation must yield one remote invocation and one external effect. Disconnect during streaming: delivery must resume contiguously from the last acknowledged sequence and produce exactly one terminal. Saturate one stream and prove another stream plus ping/pong heartbeats remain live.

Expire the real short-lived token and prove exactly one refresh/reconnect or an honest `reauth_required`. Sign out and prove the pooled channel closes and hosted grants disappear immediately while local resources and agent configuration remain usable. Restart and inspect local durable state to prove no remote attempt, event or evidence mirror exists. Point the product at a remote-mounted SQLite data directory and prove rejection occurs before the database opens.

`C4-LIVE` evidence includes public sign-in, deployed contract/release versions, shared-channel pool identity without bearer material, registration replay, local and hosted invocation identities, approval/auth continuation, contiguous sequence/digest recovery, ambiguous-effect reconciliation, queue isolation, ping/pong liveness, token expiry, sign-out behavior, remote-mount rejection, SQLite inspection showing no remote-owned facts and Clavis source/import deletion guards.

### C5 — Repeatable public release gate

C5 is not a feature phase after C4. It can harden and sign C1 immediately and reruns for any release that adds C2, C3 or C4 capabilities. A local-only public release does not wait for Enclavis.

Artifacts:

- signed/notarized installer and updater as a later upgrade of the same DMG/npm release path;
- rollback and uninstall;
- SBOM, licence and provenance publication;
- SECURITY.md and vulnerability-reporting process;
- bounded telemetry disabled by default; and
- release compatibility matrix.

Production-live acceptance (`C5-LIVE`):

Run C5 against the exact signed/notarized artifacts and release/update channel intended for publication, on the oldest supported macOS/CPU combination and the current supported macOS version. The release path must be the C0–C4 path upgraded with the publication certificate; C0's ad-hoc DMG is not a C5 substitute. Neither acceptance state may contain a source checkout, development runtime dependency or pre-seeded Connect state.

Through public UI/CLI, exercise fresh install, first launch, normal update, deliberately invalid or interrupted update with rollback, daemon crash/restart, actual OS credential-store denial, detected database corruption, offline startup, sign-out, uninstall preserving state, uninstall removing state and reinstall. Then rerun every inherited production-live journey for the capabilities included in that release; a C3-capable release must rerun C0-LIVE through C3-LIVE, not only packaging checks. During an inherited rerun, “release candidate” means the final C5 target artifact; a prior accepted artifact is used only where the journey explicitly tests upgrade compatibility.

The release is blocked unless Developer ID signatures/notarization, SBOM/licence/provenance, updater rollback, visible failure messages, cleanup and inherited product behavior all match the exact published artifact hashes. `C5-LIVE` includes newly rerun inherited-journey bundles by hash, and every included bundle must name the same final C5 target artifacts; any predecessor used for an upgrade leg is separately hashed. An older C0–C4 bundle from another target artifact cannot substitute. C0–C4 local functionality never waits for this paid release credential.

## 15. Dependency graph

```text
C0 build -> C0-LIVE
              |
              v
           C1 build -> C1-LIVE -----------------------> C5(C1) -> C5-LIVE(C1)
                         |
                         v
                      C2 build -> C2-LIVE ------------> C3 build -> C3-LIVE -> C5(C3) -> C5-LIVE(C3)
                                      |
                                      v
                            C5(C2) -> C5-LIVE(C2) -> C4 build -> C4-LIVE
                                                                  |
                                                                  v
                                                   C5(C2+C4) -> C5-LIVE(C2+C4)

C5 is a repeatable release gate. `C5-LIVE(capability-set)` reruns every inherited
`C*-LIVE` journey included in the exact release candidate.
```

The arrows describe acceptance dependencies, not a ban on safe parallel work. A downstream lane may research or implement against frozen contracts, but it cannot integrate an incompatible interface, mark its milestone complete or support a claim before its predecessor's `C*-LIVE` bundle passes. No Clavis PI, Audit, Workspace or provider-subscription predecessor blocks C0–C3. Those dependencies apply only to the hosted capabilities claimed by C4.

## 16. Verification gates

| Gate | Required proof | Failure |
|---|---|---|
| Milestone completion | valid `LiveProofV10` from the exact integrated release-candidate artifacts and the milestone's full fresh-environment journey | green tests, partial rerun, stale bundle, artifact mismatch or missing public-surface evidence |
| Production-shaped entrypoint | exact ad-hoc C0 DMG/npm artifacts, or the later signed/notarized upgrade, operated through public UI/commands on a clean state | source checkout, dev server, internal call, test route, seeded DB or prepared agent config |
| Real dependencies | real supported agents, model endpoints/accounts and tool sources named by the milestone | stub transport, mocked HTTP, in-memory adapter or fixture catalogue used as product proof |
| Standalone | clean-machine C0/C1/C2/C3 journeys with network access only to configured upstreams | any private checkout, private package, Enclavis account or service required for the local journey |
| One local writer | daemon singleton plus SQLite lock/recovery test | Desktop/CLI/agent writes domain state |
| One owner per resource | address-to-authority trace for every invocation | local and Enclavis both persist/settle the same fact |
| Deep modules | tests call only the three public interfaces | callers coordinate OAuth/parser/config phases directly |
| Connection lifecycle | model and tool sources pass one shared add/reauthorize/enable/disable/disconnect suite plus daemon maintenance/restart proof | an adapter owns credential state, retry, recovery or status |
| Agent Access depth | Codex and Claude use the same attach/verify/repair/detach suite with adapter-only format fixtures; a post-config/pre-canary daemon kill proves same-generation activation or revocation plus exact rollback | lifecycle, grants or rollback are copied into an agent adapter; restart guesses success, issues a second generation or leaves partial config active |
| Credential custody | sentinel-secret scan of DB, config, logs, UI and agent environment | upstream credential appears outside daemon/OS store |
| Catalogue completeness | exact source count, revision digest and 3,300-operation live proof | cap, collision, partial-ready import or stale invocation |
| Agent safety | exact diff, content comparison, real-binary canary and managed-fragment rollback | guessed version, whole-file restore or file-readback-only success |
| Replay | same invocation/ordinal returns the settled result | ambiguous request redispatched |
| Result ownership | inline canonical bytes or a rehashed immutable artifact survive restart and replay | ownerless locator, missing/corrupt bytes or mutable artifact |
| Source hygiene | SBOM, licence/provenance and duplicate-source scan | unattributed copy, private import or mirrored Clavis module |
| Executor manifest | every source capability is classified and every claimed dimension has zero gap | preset-count proxy, unclassified source behavior or fixture-only parity |
| UI honesty | one product projection survives UI/daemon reload and matches the three owner snapshots | browser joins raw owner rows, keeps copied optimistic truth or reports `connected` after partial verification |
| Host composition | the daemon and dedicated composition tests construct the product graph through one composition path; Desktop and CLI reach it only through the local control interface | a host constructs its own lifecycle implementation or a second daemon assembly survives |
| Live-proof integrity | manifest validator content-matches commit, plan hash, DMG/npm hashes and sizes, one integrated environment, public actions, redacted evidence, security negatives, recovery, cleanup and artifact-bound idle resource budgets | edited/stale evidence, missing hash/size/resource record, secret leakage, two-machine substitution or a bundle produced against another build |

Types, lint, unit, fixture, conformance, migration, security, database and scanner checks remain mandatory where applicable and may block unsafe code. They cannot complete a product milestone, unlock a dependency or support a release claim. Only the exact integrated `C*-LIVE` journey can do that.

## 17. Implementation-drift controls

- The plan lives in the public repository after C0; Clavis keeps only its integration/cutover contract.
- Every pull request names one C-task and one live slice.
- A milestone cannot become `complete`, unblock an acceptance dependency or enable marketing/release claims without a valid `LiveProofV10` bundle from its exact integrated artifact hashes. Pre-V10 bundles prove only the substituted CDP journey and cannot satisfy current acceptance.
- Parallel lanes may merge contract-safe work, but their individual tests or demos cannot be combined on paper into milestone acceptance; the full production-live journey reruns after integration.
- Production-live mode rejects fixture catalogues, mock transports, test routes, seeded domain rows and development-server entrypoints. Fault injection acts at real process, network, filesystem, update or OS-credential boundaries rather than through a hidden product bypass.
- Browser automation and Computer Use may operate the same packaged UI a user sees. They cannot substitute direct requests to internal routes or modules for visible product behavior.
- Interfaces change before adapters, never inside an agent/protocol leaf.
- Agent adapters contain format/version knowledge only; lifecycle, credentials, scopes, retry, status and upstream dispatch outside `AgentAccess` fail CI.
- Protocol adapters contain discovery/normalization/delivery only; authorization lifecycle, credential storage and catalogue ownership outside `Connections` fail CI.
- UI and CLI read the product projection; direct joins over raw connection/catalogue/attachment owners fail import and source scans.
- There is one host composition path. Desktop, CLI and any future host cannot construct an alternative product graph.
- A new top-level package requires evidence of an external consumer; otherwise it remains internal.
- A new table requires a durable fact not owned by the eight-table schema.
- A new daemon/process/queue is rejected unless the existing daemon cannot express the lifecycle and that failure is proved.
- Replaced code is deleted in the same slice; compatibility requires an owner, expiry and negative guard.
- Generated Executor preset and capability manifests fail CI on source addition, deletion, duplicate, locator or category drift.
- Release claims are generated from validated, artifact-matched live-proof bundles, not manually toggled marketing text or test-suite status.
- Luna is the milestone implementation owner and may run its own development checks, but no separate reviewer audits or steers implementation slices. Luna first completes the entire integrated milestone and runs the full production-live `C*-LIVE` journey from its initial clean-environment preflight through a final `pass`, `fail` or `blocked` verdict against the exact release artifacts.
- Only after that complete live-gate run does one fresh-context Sol milestone review occur. On a pass, Sol performs the final implementation and evidence review. On a `fail` or implementation-caused `blocked` verdict, Sol deeply traces the exact live evidence through the implementation, searches current primary/authoritative guidance, checks the relevant pinned reference codebases, identifies the single owning invariant and gives Luna one root-cause correction brief. Sol does not propose fallback branches, duplicate owners, fixture substitutions or patches that preserve the defect.
- Luna applies the correction at the owning seam, adds the narrow deterministic or live regression and reruns the entire same `C*-LIVE` journey in fresh production-like environments. A partial rerun, pre-gate Sol review, per-slice external audit or unresearched correction brief cannot advance the milestone.

## 18. Architecture-review findings and disposition

| Finding | Severity | Resolution |
|---|---|---|
| Public product remained embedded in the giant private-platform plan | blocker | separate public plan/source authority; Clavis retains only integration contract |
| Local path still depended on Clavis Gateway/UAL/Files/Audit work | blocker | C0–C3 have no Clavis predecessor; hosted dependency begins at C4 |
| Agent config changed by active profile | blocker | all agents point permanently to localhost; daemon routes by resource authority |
| Mutually exclusive Local/Enclavis profiles weakened the one-point promise | high | local and hosted authorities coexist; each resource still has one owner |
| Seven-method Agent Access interface exposed internal lifecycle | high | reduced to snapshot/prepare/apply |
| Protocol and agent adapters were top-level packages | high | one public product package; adapters are internal seams |
| Clavis still authored public Local contracts after the repository split | blocker | public repository alone owns Local attachment/configuration/resource/program/result contracts and generators; Clavis consumes signed digests only |
| Local state/credential/OAuth/result recovery was under-specified | blocker | exact eight-table schema, OS credential rules, invocation state and artifact crash/replay behavior frozen |
| First release required all six agents and full Executor parity | high | C1 proves Codex + Claude + MCP/model; breadth and claims follow independently |
| Hosted adapter and release-hardening dependencies were circular | blocker | C5 is a repeatable gate; C4 consumes a C5-signed C2 release and a hosted-capable release is gated again after C4 |
| Local L7B acceptance depended on hosted fixtures | blocker | L7B is account-free live Local proof only; hosted fixtures are merge safety and live hosted behavior belongs to C4/L9 |
| Old non-goals prohibited the required daemon/database | blocker | corrected non-goals distinguish one local owner from duplicate systems |
| Clavis cutover could leave a mirror | blocker | signed version pin, deletion list and source/import guard are C4 gates |
| Preset count stood in for complete Executor parity | blocker | source-generated capability manifest covers protocols, continuation, code mode, artifacts, MCP Apps and packaging; claims require zero gap in their named dimension |
| Invocation replay referenced ownerless result bytes | blocker | bounded results are inline; large/binary/MCP App bytes use one content-addressed artifact owner with restrictive references and recovery rules |
| Existing harness-specific configuration could become six attachment lifecycles | high | one `AgentAccess` transition owns state, grants, verification, rollback and detach; adapters contain native format/version knowledge only |
| Existing connector/OAuth facades could survive beneath the new Connections interface | high | replace rather than layer: callers/tests move to `Connections`, then displaced lifecycle facades are deleted in the same slice |
| Credential and OAuth mechanics could remain split by provider/tool source | high | one internal credential namespace and durable lifecycle inside `Connections`; adapters receive bounded leases only |
| UI surfaces could continue reconstructing connection truth | high | one internal, non-durable product projection over the three owner snapshots; no raw browser joins or optimistic domain truth |
| Desktop, CLI and daemon could duplicate construction and startup wiring | high | one internal host-composition module; hosts are thin entrypoints and no second assembly survives C0 |
| Milestones could be declared complete from green suites or fixture-backed demonstrations | blocker | every C0–C5 milestone now has an exact-artifact, fresh-environment `C*-LIVE` journey and immutable `LiveProofV10`; lower-level tests may block a merge but never accept a milestone or release |

The initial plan passed the recorded deep-module and independent fail-closed reviews. The later exact architecture survey selected Agent Access as the top deepening and produced the five architecture amendments above. Independent fail-closed review of that amendment passed after its composition-test and staged-attachment crash-proof gaps were repaired. The production-live acceptance amendment applies the repository's existing live-acceptance rule to every standalone milestone and passed local invariant checks plus exact-artifact independent fail-closed review; its external review digest is recorded in the task trace rather than inside this self-hashing plan. Delivery and product claims remain unpassed until their named live journeys run.

## 19. Locked decisions and remaining operational values

Locked:

- dedicated MIT repository;
- TypeScript product package and Tauri Desktop;
- one local daemon;
- one SQLite database and OS credential store;
- agents always connect to localhost;
- local and Enclavis authorities may coexist but never co-own a resource;
- three public module interfaces;
- internal protocol/agent adapters;
- one internal product projection and one host composition path;
- one credential namespace and OAuth lifecycle inside `Connections`;
- one complete attachment lifecycle inside `AgentAccess`;
- Codex + Claude first vertical; and
- no parity claim before source reconciliation and live no-loss proof.

Values selected during the named task, without changing architecture:

- exact supported macOS versions and CPU architectures — C0;
- exact Node SEA payload, shared UI build, Tauri ad-hoc DMG and npm packaging pipeline — C0; Developer ID signing/notarization is C5;
- lightweight Tauri host with stable release profile, no C0-unneeded plugins/resources, shared five-file UI and visible-only idle refresh — C0;
- five-second quiescent resource profile over Tauri plus WebKit children and `connectd`, with artifact sizes and conservative ceilings bound into C0-LIVE evidence — C0;
- source/operation/result/CPU/memory quotas — C2/C3;
- exact supported versions of each agent — its adapter task;
- exact website read-only origin policy — C2; and
- exact Enclavis remote contract/version matrix — C4.

## 20. Primary references

- DeepSeek Harness (`b150a551b8d465e31e418e1b2eaf5e79bbb7d28e`): <https://github.com/deepseek-ai/deepseek-harness>
- Executor (`d572658d74097917412256f10a3ea2e3974f44dd`): <https://github.com/UsefulSoftwareCo/executor>
- Vercel Connect (`17d9ebaf8e9b335d550dea1a243743a74edc772e`, source `packages/connect`): <https://github.com/vercel/vercel/tree/17d9ebaf8e9b335d550dea1a243743a74edc772e/packages/connect>
- CLIProxyAPI (`d757063c967426eaf78a71b1980ebdef5c2299eb`): <https://github.com/router-for-me/CLIProxyAPI>
- add-mcp (`c8170811732fdf183ebc4f451a8b8ecbd97b6478`): <https://github.com/neon-solutions/add-mcp>
- MCP specification: <https://modelcontextprotocol.io/specification/>
- Tauri Node sidecar guidance: <https://v2.tauri.app/learn/sidecar-nodejs/>
- Tauri app size and release-profile guidance: <https://v2.tauri.app/concept/size/>
- Tauri macOS ad-hoc signing guidance: <https://v2.tauri.app/distribute/sign/macos/>
- Apple timer efficiency guidance: <https://developer.apple.com/library/archive/documentation/Performance/Conceptual/power_efficiency_guidelines_osx/Timers.html>
- Apple App Nap and idle behavior guidance: <https://developer.apple.com/library/archive/documentation/Performance/Conceptual/power_efficiency_guidelines_osx/AppNap.html>
- Node single-executable applications: <https://nodejs.org/api/single-executable-applications.html>
- Node SQLite: <https://nodejs.org/api/sqlite.html>
- xAI Grok Build Computer Hub connection (`eb267feff13129e568df38fb6fdf0ceb65f735d6`): <https://github.com/xai-org/grok-build/blob/eb267feff13129e568df38fb6fdf0ceb65f735d6/crates/common/xai-computer-hub-sdk/src/connection.rs>

Source pins, licences and exact adopted/rejected behavior are regenerated from verified public checkouts/raw commit-addressed sources by `pnpm run sources:fetch`; private registries and Clavis traces are never inputs.
