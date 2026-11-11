# Enclavis Connect — standalone open-source product plan

Status: integrated C0 rebaseline; `DESIGN_READY` for the shared browser/npm/Tauri developer-preview path and the first local vertical slice

Claim status: `BLOCKED_UNTIL_LIVE_PROOF` for “thousands of tools”, source-pinned CLIProxyAPI local model/account outcome parity, source-pinned Executor local integration outcome parity, combined Connect local parity, ten-coding-agent support and installation, portable Skills, installable Packages, restricted Toolkits and Enclavis-hosted integration

Licence: MIT for the public repository, subject to the source-provenance gates below

Canonical destination after repository creation: `enclavis-connect/docs/PLAN.md`

## 1. Product promise

Enclavis Connect is one local connection point for AI agents.

A user installs it once, adds models, connects apps and data, enables Skills, installs Packages and installs or attaches coding agents to the same local model and tool endpoints. The ten starter coding agents are Pi, Hermes, Claude Code, Codex, OpenCode, Grok, Kimi Code, Kilo Code, Cursor CLI and Droid. OpenClaw is an additional general-agent compatibility target rather than an eleventh starter coding agent. Adding or removing a connection changes what eligible agents can use; it does not require editing every agent again.

The public product works without:

- the private Clavis repository;
- an Enclavis account;
- a private package registry;
- a PostgreSQL server;
- a separately installed Node.js runtime; or
- a hosted Enclavis deployment.

An optional Enclavis account adds hosted subscription models, managed integrations and governed remote execution through one adapter. It never turns the local product into a thin hosted-service launcher.

After the first six-client local path is accepted, the required local Workbench lets a user select a folder and open a real attached coding agent in a focused terminal pane without learning Herdr, PATH, Connect attachment credentials or native session identifiers. Connect composes this experience; it does not become a terminal, workspace or native-session owner.

## 2. Architecture verdict

The earlier Individual-platform plan had the right product direction but the wrong implementation locality. It mixed a public local product, proprietary Enclavis owners and a future sovereign server in one 3,000-line delivery graph. It also configured agents directly against whichever profile was active, which would force future reconfiguration and make “one connection point” less true.

The corrected architecture has eighteen hard rules:

1. `enclavis-connect` is the only source authority for the public product.
2. Every agent connects only to the local Connect daemon, never directly to upstream providers or Enclavis.
3. `Connections` owns the complete local connection lifecycle. Each model credential/account is one target, while an append-only model route generation owns the caller-visible model identity, selected targets and scheduling policy. Tool owners remain typed inside `Connections`; callers and adapters do not coordinate authorize, test, refresh, route, recover or disconnect phases.
4. One upstream credential namespace and one durable OAuth implementation sit inside `Connections`. `AgentAccess` separately owns one revocable downstream credential per attachment generation: a random local-proxy credential delivered through that agent's certified native credential seam, never an upstream credential and never a second provider vault. `connectd` stores only the verifier/binding needed to authenticate it; detach, repair or generation change invalidates it immediately.
5. `AgentAccess` owns the complete trusted `install_agent`, `attach`, `repair_attachment`, `detach`, `repair_agent_installation`, `update_agent` and `uninstall_agent` lifecycle. Agent adapters describe official binary acquisition and native formats; they never become lifecycle or credential owners.
6. `Packages` owns package revision, provenance, compatibility, installation generation, user trust grant, enablement, update and uninstall. A loose Skill is normalized into a one-Skill Package; there is no second Skill lifecycle or plugin store.
7. One canonical Package revision produces disposable, content-addressed projections through existing effect owners. `AgentAccess` applies exact native Skill/extension fragments for `Packages` and returns durable receipts; an inert connection recipe or approved executable-integration contribution enters the existing `Connections` lifecycle. Installed Packages never own credentials, catalogue truth, invocation, policy, attachment lifecycle or agent sessions.
8. `Toolkits` owns named, generation-bound subsets of connected tools and their user policy rules. It owns no Package bytes, Skills, credentials, catalogue row, invocation, agent process or artifact.
9. The UI is a read-only projection of the four product modules through C2 and five through C3. It stores no copied connection, package, Toolkit or attachment truth and reconstructs no lifecycle in React.
10. Each upstream resource has exactly one authority: local Connect or one remote Enclavis deployment.
11. The daemon may federate read projections and route calls by authority-qualified identity; it never mirrors or dual-writes remote domain state.
12. Desktop, CLI and daemon are thin assemblies over one product package and one composition root, not separate implementations.
13. The required local Workbench is an internal host-composition capability over canonical Herdr. Herdr remains the only owner of its workspace, tab, pane, process and native-session state; Connect retains connection, credential, package, Toolkit and attachment authority and persists no Workbench twin.
14. **Conductor** is one disposable, attachment- and Toolkit-scoped projection of `Catalogue`, never a catalogue, policy, credential, invocation or session owner. Connect exposes either its one self-describing `conductor.run` tool or the ordinary search/describe/invoke surface according to the certified client capability; a client with certified native composition is never wrapped in a second Conductor runtime. `Code Mode` remains only the name of the source-pinned OpenCode dependency and its native compatibility evidence, never the Enclavis product, SDK or public-contract name.
15. The caller selects a model route on every model call. Connect has no global primary model. A route may contain one target or a user-approved pool with direct, round-robin, weighted-round-robin or fill-first scheduling, optional session affinity, quota/cooldown eligibility and bounded pre-output retry. Physical attempts remain children of the one canonical invocation.
16. A user-approved executable integration is trusted local code. Approval binds one immutable, dependency-closed Package digest to its exact executable identity and declared authority; an update or authority expansion requires a new approval. The code runs through one private supervised Package execution host and contributes through `Connections`/`Catalogue`; it never becomes an in-process `connectd`, privileged Tauri or shared-UI extension and never owns parallel credentials, policy, invocation or storage systems. Beta makes no sandbox claim for this user-trusted code.
17. Native adapters and source-pinned breadth Packages enter the same `Connections` and `Catalogue` paths. Connect presents one catalogue and one invocation surface with explicit execution-provider, credential-custody, egress and billing provenance; an external provider or imported source never becomes a second Connect product owner.
18. Channels are first-class Connect capabilities over typed transport Connections, not ordinary MCP tools and not a sixth credential, session or evidence owner. A Channel normalizes inbound events, maintains bounded cursor/deduplication and approved conversation bindings, routes through certified `AgentAccess` start/resume seams, and delivers replies through the same invocation/policy/evidence spine. iMessage, Telegram and WhatsApp use separate local, bot-API or webhook adapters; Claude's native wake hook remains an engine extension, while Connect's Channel wake outcome is portable wherever the agent's certified invocation seam exists.
19. **Product Control** is the transport-neutral `connect.control.v1` contract for every meaningful Connect interaction. Desktop, browser, CLI, automated tests and authenticated agents share one owner-contributed action registry and three fixed effect classes: `owner.query`, `owner.command` and `presentation.intent`. UAL is the internal choreography seam, not a public business owner: it routes authoritative reads, content-bound prepare/decision/commit commands and explicitly targeted Connect presentation intents while existing owners retain domain, policy, approval, replay, continuation, credential, result and ledger truth. Durable drafts and product context belong to the separate internal `ProductState` owner, never to UAL or a surface-local store.

This is the smallest architecture that satisfies the product promise. Removing the daemon would force every agent to reproduce model routing, MCP aggregation, credential brokering, catalogue search, approval continuation and upstream lifecycle. The daemon therefore earns its depth.

## 3. Scope

### 3.1 Public product scope

- macOS Desktop application;
- `enclavis-connect` npm CLI and packaged daemon lifecycle; the historical npm client API is
  deleted when the C3 `@enclavis/connect-sdk` root client ships;
- one per-user local `connectd` daemon;
- model connections: provider-guided account authorization, API-key providers, OpenAI-compatible endpoints and local model servers, with discovered models and truthful per-account readiness;
- account-labelled model targets and caller-selected model routes, including user-configured multi-account pools, health/cooldown, quota signals, affinity and bounded retry;
- tool connections: remote MCP, OpenAPI 3.0/3.1, GraphQL, Google Discovery, governed websites and portable custom tool manifests, plus local stdio only when an exact admitted source requires and passes its bounded transport contract;
- first-class Channels for approved iMessage, Telegram and WhatsApp conversations, with deterministic routing to certified attached agents and replies through the same governed invocation path; iMessage is local, Telegram uses the official Bot API, and WhatsApp uses an official Business API/webhook path;
- an opt-in hosted AgentCard financial Connection and restricted purchase Toolkit, allowing a user to fund agent purchases without Connect collecting or exposing PAN/CVV;
- an attributed, generated integration directory covering the pinned Executor baseline and source-pinned Executor/Composio Package candidates, plus Codex-plugin candidates only after exact source admission through the same Connections/Catalogue owners;
- explicit-user search of admitted dynamic Package sources without mirroring a foreign registry;
- one pageable model catalogue and one pageable tool catalogue;
- tool search, describe, invoke and bounded Conductor composition;
- durable tool results, artifacts and sandboxed MCP Apps;
- local approval, replay and invocation recovery, including user-authored allow/approval/block policy;
- one Connect-native `connect.control.v1` Product Control contract used by Desktop, browser, CLI, automated tests and authenticated agents for every meaningful click/type interaction, with authoritative owner queries, content-bound owner commands, explicitly targeted presentation intents, resumable human-presence continuations and restart-safe durable product context;
- named restricted Toolkits that expose selected ready tool connections through one scoped localhost MCP path;
- one closed, source-pinned Package format for portable Skills, inert connection recipes, user-trusted executable integrations and exact engine extensions, including legally admitted source-harvested breadth contributions;
- one canonical Skill revision projected into the native discovery paths of version-certified agents, with no MCP/UAL Skill fallback runtime;
- a certified acquisition outcome for every starter coding agent: Connect-managed verified installation where the official distribution permits it, otherwise a Connect-launched vendor installer/sign-in followed by automatic detection, verification and attachment; OpenClaw remains an additional general-agent client;
- a required macOS local Workbench for the exact version-certified intersection of attached Connect agents and canonical Herdr agents;
- optional Enclavis-hosted authority adapter; and
- signed releases, SBOM, licence notices and source provenance.

C0 developer-preview support is deliberately limited to Apple Silicon (`arm64`) on macOS 14 or newer. The npm package declares the same Darwin/arm64 constraint and does not imply Intel, Windows or Linux support.

### 3.2 Explicit non-goals

- owning or mirroring an agent's native session, transcript, terminal, filesystem, workspace or worktree; the Workbench delegates those facts to canonical Herdr and never copies them into Connect persistence;
- replacing any supported coding agent or OpenClaw with a common harness;
- importing the DeepSeek Harness runtime or copying its UI;
- loading unapproved Package code, or loading approved executable integration code in-process inside `connectd`, Tauri's privileged process or the shared UI;
- importing Executor's daemon, database, vault, OAuth, policy, Toolkit, catalogue, workflow or host runtime;
- creating a second Skills runtime, plugin catalogue, package-owned credential/policy/invocation store or general in-process plugin platform;
- a second model proxy, connector catalogue, credential vault or policy database inside Clavis;
- organisation tenancy, fleet management or shared credentials in the local beta;
- a local audit product or append-only enterprise ledger;
- Windows or Linux before the macOS product is accepted;
- multi-user PostgreSQL/self-hosted server packaging in the first release;
- silent agent upgrades or guessed configuration for unknown versions;
- placing upstream credentials or an unscoped/shared Connect bearer in agent config; a version-certified agent may hold only its own attachment-generation credential through its documented key helper, auth command, native credential store or restrictive managed credential file;
- collecting, storing or transmitting full payment-card numbers, CVVs or bank credentials; AgentCard's hosted wallet remains the cardholder, KYC, funding, card issuance and payment authority;
- claiming consumer WhatsApp automation, WhatsApp Web scraping or a Telegram personal-account bridge; only explicitly certified official bot/business transport paths are in scope; and
- claiming Workbench support, focus or native resume for an unproved Herdr/agent/version leaf; or
- claiming parity from fixtures, card counts or documentation alone.
- claiming that a Product Control ticket, approval or continuation is valid after its bound action, authority, attachment, Toolkit, owner generation or input digest has changed.

## 4. User journeys

### 4.1 First useful journey

1. Install Connect Desktop.
2. Connect starts `connectd` for the current OS user and opens without sign-in.
3. Add one local/API-key model and one MCP server.
4. Connect offers one-click verified installation for a certified agent and detects an already installed agent.
5. The user reviews an exact redacted configuration plan and approves it.
6. Connect changes only its owned provider and MCP entries, then verifies both real binaries.
7. Both agents list the same models and tools through local Connect endpoints.
8. Adding a second MCP server requires no agent reconfiguration.
9. Detaching one agent revokes it and removes only Connect-owned config.

This journey is the first release. It is useful before the full Executor directory, Conductor or hosted adapter exists.

### 4.2 Full local journey

The user sees every admitted source-pinned Package candidate as **Ready**, **Setup required** or **Unsupported**, with the exact missing prerequisite or gap. The user may also explicitly search an approved dynamic source; selection always refetches and content-compares the result before creating one immutable Package revision. The user installs any supported preset or custom remote MCP, OpenAPI, GraphQL, Google, website or manifest source; query-bearing MCP URLs remain intact, and local stdio is available only when an exact admitted source needs and passes that transport contract. Every normalized operation is searchable through the same bounded interface. A read executes immediately under its configured rule. A write can pause for approval and resume the same invocation without repeating prior effects. All certified clients consume the same local endpoint.

The built-in Default Toolkit exposes every eligible ready connection under the safe source minimums. A user may create a named Toolkit that selects a smaller connection/operation set and adds ordered allow, require-approval or block rules. Its stable localhost MCP path always resolves the current Toolkit generation; blocked operations are absent from agent discovery and fail closed if invoked directly. A Toolkit never contains a Package, Skill, script, plugin, credential or artifact.

The user may also install a reviewed Package or enable a loose Skill. Connect shows the exact source, digest, licence, contents, affected agents, executable contributions and requested authority before approval. A loose Skill becomes a one-Skill Package. Connect stores one canonical immutable revision, then `AgentAccess` projects a disposable managed copy into each selected agent's certified native Skills path. An agent that has not passed the native-Skills certification does not receive the projection or a Skills badge; Connect does not emulate Skills through MCP or UAL.

A Package may contribute portable Skills, inert connection recipes, user-trusted executable integrations and explicitly targeted engine extensions. Recipes never authorize or connect themselves; selecting one begins the ordinary `Connections` lifecycle before any operation appears in `Catalogue`. An executable integration may be authored from service documentation by an agent, but it is inert until the user reviews and approves the immutable revision and requested authority. The approved contribution then runs out-of-process through the one supervised Package host and enters the ordinary `Connections` authorization, health, catalogue and invocation lifecycle. Engine extensions run only in the selected native agent environment under that agent's own controls. No Package executes in-process inside `connectd`, the privileged Tauri process or the shared UI.

Every starter agent has one certified acquisition outcome. Where its official distribution permits unattended verified acquisition, the user chooses **Install agent** and Connect performs a content-bound Connect-managed install. Where the vendor requires its own installer, App Store, licence or product sign-in, Connect launches that official journey and then automatically detects, verifies and attaches the result. Connect shows the publisher, version, source, signature/digest, install location, permissions, rollback/removal behavior and any unavoidable product-entitlement sign-in before approval. Model-provider authorization already held by Connect is never repeated inside each agent; a native sign-in is requested only when that executable itself requires a separate product licence or control-plane identity. A generic attach-only state may exist during development or for an explicitly unsupported platform leaf, but it is not the completed macOS product outcome for an officially distributable starter agent.

### 4.3 Enclavis-enhanced journey

The user signs into Enclavis once inside Connect. Hosted models and integrations appear beside local resources with an explicit `Enclavis` authority badge. Agents still point only at localhost. Connect routes an authority-qualified call to the remote adapter and retains no local copy of the remote connection, credential, policy, attempt or evidence state.

Local and hosted resources can coexist. “No parallel systems” means one owner per resource, not an artificial global mode switch.

### 4.4 Local Workbench journey

1. The user attaches a supported coding agent through the ordinary `AgentAccess` lifecycle and selects a Project folder through the native folder picker.
2. The user clicks **Open agent pane**. Connect validates the selected folder capability and detects a separately installed certified Herdr build. It starts Herdr only in direct response to that action; ordinary Connect startup never starts, watches or polls Herdr.
3. Internal host composition asks Herdr for its live workspace projection. It focuses the one compatible running pane for the exact canonical folder and agent, or creates the workspace/pane when none exists. Duplicate or ambiguous matches are shown honestly rather than guessed.
4. Herdr launches the ordinary native agent through its documented `agent start` surface. Before Connect advertises the pane as governed, the exact Herdr/agent/version leaf proves that Herdr selected the active attachment's verified installation and preserved the requested folder and native argv; Connect does not insert a wrapper, PATH shim, plugin or credential-bearing environment.
5. The native agent resolves its attachment-generation credential through the same certified credential mechanism used when it is launched directly: for example a provider auth command, key helper, native credential store or restrictive managed credential file. `connectd` authenticates that credential to the current active attachment and re-resolves its Toolkit and policy on every call. Herdr receives no upstream credential, downstream credential, account data or launch secret.
6. If Herdr reports a stopped pane with a compatible native session, Herdr launches its exact native resume argv and the resumed agent resolves the same current attachment credential natively. A detached, revoked or superseded attachment is rejected by `connectd` even if Herdr can still reopen the native session. If that version leaf is uncertified, Connect offers a new pane and does not claim resume.
7. After Herdr or Connect restarts, Connect re-queries Herdr and `AgentAccess`; it never reconstructs workspace, pane or session state from SQLite. Removing Herdr removes only the Workbench experience. Connections, catalogues, invocation and ordinary attached-agent use remain intact.

The UI says **Workbench** and **Agent panes**. Herdr, credential mechanics, PATH and native session identifiers remain progressively disclosed diagnostics, not setup steps.

## 5. System shape

```mermaid
flowchart LR
    UI["Connect Desktop"] --> D["connectd"]
    CLI["enclavis-connect CLI"] --> D
    B["Default browser"] -->|"127.0.0.1 authenticated UI"| D
    A["10 coding agents + OpenClaw"] -->|"localhost model + Toolkit-scoped MCP"| D
    CH["Connect Channels"] -->|"approved inbound/outbound events"| D
    UI -. "Open agent pane" .-> H["Canonical Herdr\nlocal workspace + panes"]
    H -->|"ordinary verified\nnative agent launch"| A

    D --> L["Local authority\nSQLite + OS credential store"]
    D --> E["Enclavis authority adapter"]

    L --> M["Local and API-key models"]
    L --> T["MCP / OpenAPI / GraphQL / Google / websites"]
    E --> C["Enclavis hosted owners"]
```

The Desktop and CLI are clients. `connectd` is the only local domain writer and the only process that resolves durable credential references. An explicitly approved supervised transport may receive only its declared, invocation-bound credential fields through the bounded lease contract. Agents receive a fixed local surface even when upstream resources change.

### 5.1 Product operating model

The product has one simple flow:

```text
add models + connect apps/data + enable Skills + install Packages -> attach agents -> use the same capabilities everywhere
```

| User action | Owning module | Durable result |
|---|---|---|
| **Add models** | `Connections` | one typed model-connection generation and catalogue publication |
| **Connect apps & data** | `Connections` | one typed tool-source generation and catalogue publication |
| **Enable Skills** | `Packages` | one install-and-enable transition for a new Skill source, or one enable transition for an installed disabled revision |
| **Install Packages** | `Packages` | one immutable Package revision plus one explicit enabled or disabled installation generation |
| Search for or invoke a model/tool | `Catalogue` | one authority-qualified result or continuation |
| Create or edit a restricted tool view | `Toolkits` from C3 | one immutable Toolkit generation containing selectors and policy rules; no copied catalogue rows or credentials |
| **Install/attach agents**, verify, repair, detach, upgrade or uninstall | `AgentAccess` | one Connect-owned installation receipt where applicable plus one independent attachment generation, managed-config digest and certified capability set |
| **Bind or use a Channel** | typed Channel seam over `Connections`, `AgentAccess`, `Toolkits` and invocation | approved conversation binding, bounded cursor/deduplication and routed delivery receipts; no second session or evidence owner |
| **Enable financial purchasing** | `Connections` plus a restricted `Toolkits` policy over the hosted AgentCard adapter | user-scoped external custody reference, explicit purchase permission and reconciled purchase invocation; no raw card data |
| Open, focus or compatibly resume a local agent pane | internal host composition delegates to Herdr and checks `AgentAccess` | Herdr-owned live workspace/pane/session state; no Connect row or cache |
| Open or reload Desktop | internal product projection | current snapshots from the four owners through C2 and five through C3; no copied UI truth |
| Read, search, paginate or inspect authoritative domain data | `connect.control.v1` `owner.query`, then the owning module | one generation-bound authoritative snapshot or typed prerequisite continuation; no mutation receipt |
| Prepare or perform a durable action | `connect.control.v1` `owner.command`, then the owning module | one content-bound action ticket, existing-owner decision/effect and canonical durable result or continuation |
| Change or restore a draft, selected view, filter, sort, meaningful expansion or semantic reading anchor | `connect.control.v1` `owner.command`, then internal `ProductState` | one append-only product-state generation, shared by Desktop/browser and surviving daemon restart |
| Activate, focus or reveal already-authorized state in a live Connect surface | `connect.control.v1` `presentation.intent`, then the explicitly selected surface session | one ephemeral applied/stale/unsupported acknowledgement; no durable state change, business mutation or durable receipt |

The Home surface presents exactly five primary actions in this order: **Add models**, **Attach agents**, **Enable Skills**, **Connect apps & data**, **Install Packages**. “Models & inference” may label the advanced inventory, but the primary action remains the plain-language **Add models**.

Adding a model or tool changes the catalogue behind the fixed localhost surface. It does not rewrite an attached agent. Adding an agent reuses existing Connections and Catalogue truth. Enabling a Skill or installing a Package creates no provider, connector, credential, invocation or native-session system.

## 6. Deep modules and interfaces

C0/C1 define three product-owner modules, C2 adds `Packages`, and C3 adds `Toolkits`. Their interfaces are architectural and in-process composition contracts, not separately transport-exposed client APIs; only the Product Control dispatcher may invoke them for an external caller. Protocol parsers, agent formats, package importers, storage repositories, credential/OAuth mechanics, Product Control/UAL, durable `ProductState`, product projection and host composition are internal seams. They may be substantial implementations, but they are not additional public products. `ProductState` is the sole narrow authority for durable Connect presentation context; it owns no public domain lifecycle.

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
- `configure_model_route`;
- `reauthorize`;
- `enable`;
- `disable`; and
- `disconnect`.

The module hides source detection, OAuth, credential custody, health checks, refresh, route scheduling, schema normalization, catalogue publication, generation changes and disconnect cleanup. Interactive mutations use `prepare` and a content-bound owner confirmation; scheduled health, refresh and cooldown expiry are private maintenance transitions over the same connection lifecycle, not fabricated user approvals. `apply` is content-bound to an unexpired plan and expected source/route generation. It returns the accepted current result after response loss instead of repeating an ambiguous effect.

There is no universal connection table or generic mutation router. The interface is shared; local model and tool connections retain typed internal owners.

#### Channel transport seam

A Channel is a first-class product capability layered over a typed Connection, not an ordinary MCP operation. The internal Channel adapter interface is deliberately small: `receive(cursor | verifiedWebhook)`, `normalize(event)`, `send(target, message)`, `checkpoint(eventId)` and `capabilities()`. It returns canonical `ChannelMessageV1` and `ChannelDeliveryReceiptV1` values containing only authority-qualified account/conversation/message identities, sender identity, plain text, validated attachment references, routing target and provider status. It never returns a raw provider token or card field.

The private `ChannelDelivery` module is the sole owner of channel-specific delivery state. It owns transport normalization, approved conversation/sender bindings, bounded cursor or webhook deduplication, deterministic `@agent` routing and provider delivery status; it is an internal seam under the existing host composition, not a sixth public module or product authority. `Connections` owns transport authorization and connection generations; `AgentAccess` owns the certified agent start/resume seam; `Catalogue` owns tool/model invocation; `Toolkits` and the existing policy context govern every resulting operation; the canonical invocation spine owns run identity and recovery. A Channel cannot create a second session, transcript, policy, credential, catalogue or evidence ledger.

iMessage uses a pinned local executable integration that reads the approved Messages database and sends through Messages.app after explicit macOS Messages-database/Full Disk Access (where required) and Automation/Apple Events permission. Telegram uses the official Bot API with long polling or a verified webhook. WhatsApp uses only an official Business API/webhook path; consumer-account scraping and WhatsApp Web automation are unsupported. Permission denial or revocation makes the iMessage Channel non-ready and recoverable. The same Channel routing outcome is available to each Channel-wake-certified agent/version leaf, even though the native Claude wake hook remains Claude-only.

#### 6.1.1 Model targets and routes

A model credential/account/end-point is a `ModelTargetV1` owned by one `model_connections` generation. A caller never addresses that physical target directly. It addresses a `ModelRouteV1`, whose immutable generation contains:

- one stable route id, display label and exact caller-visible model contract;
- an ordered set of eligible `(connection_id, connection_generation, upstream_model_id)` targets with user labels;
- `direct | round_robin | weighted_round_robin | fill_first` scheduling and any weights/priorities;
- optional affinity behavior and bounded affinity expiry;
- quota/cooldown eligibility rules and a maximum physical-attempt budget; and
- an explicit substitution contract. By default every target must be the same exact upstream model; cross-model fallback exists only when the user creates and names that route deliberately.

There is no primary-model setting inside Connect. The agent or calling surface supplies the route/model for each request. One agent may use several routes in one task. A newly added target may create a new direct route, join an existing same-provider/exact-model route after explicit approval, or remain separately addressable. Equal display names are never hidden. Exact same-provider/model targets may be presented as one pool with account-labelled members; semantically different providers/endpoints receive authority-qualified ids until the user explicitly aliases them.

Route selection is deterministic over the frozen route generation and current eligible target state. In the same SQLite transaction that accepts a model invocation, Connect allocates that route's next sequence from canonical accepted-invocation facts, selects attempt zero and persists its exact target generation before dispatch. Round-robin and weighted fairness derive from those durable sequence/attempt facts; there is no mutable scheduler cursor or service. Session affinity is an optional modifier, not a separate scheduler: Connect accepts a bounded opaque affinity key where a certified client can supply one, hashes it, and keeps it scoped to the attachment and route. Without such a key it uses the configured base strategy. Affinity prefers the same eligible target to preserve provider prompt-cache locality, but quota exhaustion, cooldown or an unavailable target may move the next request.

A retry may select another eligible target only for a provider-classified transient failure before the first model output byte becomes visible and within the frozen attempt budget. Under the same invocation dispatch lease, Connect first settles the prior attempt's failure classification and then atomically appends the next exact target reservation before redispatch. After any output byte, ambiguous provider effect or non-retryable authentication/billing failure, Connect returns the truthful partial/failure state and never silently restarts the model call. Credential rotation therefore means selecting another approved target; secret bytes are never copied or rotated between accounts.

The parent `invocations` row remains the one model-call truth. It records bounded ordered physical-attempt facts—target generation, timestamps, provider request id when available, eligibility reason, terminal class, token/cache/price metadata reported by that account and whether output began. This supports per-account usage and billing display without a second attempts ledger. Unknown quota, price or cache facts remain unknown rather than inferred.

### 6.2 Catalogue

```ts
interface Catalogue {
  search(query: SearchQuery): Promise<SearchPage>;
  describe(address: CatalogueAddress, revision: Revision): Promise<ResourceDescription>;
  invoke(request: InvocationRequest): Promise<InvocationResult | Continuation>;
  resume(request: ResumeRequest): Promise<InvocationResult>;
}
```

`CatalogueAddress` is a closed union. `ModelRouteAddressV1` contains authority, route id, route generation and caller-visible model contract. `ToolResourceAddressV1` contains authority, connection id, connection generation and operation key. `ArtifactAddressV1` contains authority, lineage id and either `current` or an exact immutable version plus digest. Neither a model route nor an artifact receives a synthetic tool connection merely to fit another address shape. The canonical union bytes enter describe, invoke and replay identity.

The catalogue federates current local and Enclavis projections at read time. Every model identity includes its authority and route generation; every tool identity includes its authority, connection generation and operation identity. Every artifact identity includes its authority and lineage/version identity. A remote row is not copied into SQLite as domain truth. Agent-facing tool `search`, `describe`, `invoke` and `resume` also carry an attachment identity plus a Toolkit identity/generation after C3; human administration may request an explicitly labelled include-blocked view.

The same interface is the only lawful public path to the existing internal artifact owner. `search` accepts `resource_kind = artifact` and returns current user-visible lineages only. `describe` accepts a current-lineage address or an exact immutable version address and may mint a short-lived, user-session-bound localhost render/download capability for that exact digest. `invoke` accepts host-only first-party artifact operations such as `delete_current`, and `resume` carries their explicit confirmations through the same invocation spine. These control operations never enter agent-facing discovery or a Toolkit. A delete includes the expected current version and atomically inserts one tombstone plus the terminal invocation result, so a stale UI cannot delete a newer version and response loss replays the same tombstone.

`invoke` re-resolves the current authority, route/connection generation, attachment credential generation and policy context before any effect. A stale address, revision or attachment generation fails before dispatch. At C1/C2 the policy context must be the frozen `NoToolkitPolicyContextV1` source minimum; from C3 a stale Toolkit generation also fails before dispatch. A model invocation freezes its route generation and physical-attempt budget; a tool invocation freezes its resolved policy-context union with its input. `resume` continues the same invocation and content-compares prior settled calls. At C1/C2 it re-resolves the current source minimum before a not-yet-dispatched tool effect; from C3 it also re-resolves the current Toolkit, and a newly blocked or more restrictive current rule yields `policy_changed` instead of spending an older approval. It does not create a second invocation.

### 6.3 Toolkits

```ts
interface Toolkits {
  snapshot(query: ToolkitQuery): Promise<ToolkitSnapshot>;
  prepare(command: ToolkitCommand): Promise<ToolkitPlan>;
  apply(planId: PlanId, confirmation: OwnerConfirmation): Promise<ToolkitResult>;
}
```

`ToolkitCommand` is `create | update | delete`. One append-only Toolkit generation, keyed by `(toolkit_id, generation)`, contains a stable Toolkit id and slug, display metadata, a layer default and an ordered set of `allow | require_approval | block` rules over `ToolkitSelectorV1`. A selector contains stable `(authority_id, connection_id, resource_kind, exact_or_patterned_operation_key)` only; it never stores connection generation, catalogue revision or a full invocation `ResourceAddress`. Update and rename insert a new generation; delete inserts a tombstone generation. The built-in Default Toolkit is created by the same owner and referenced by ordinary attachments. An attachment may select another Toolkit during the ordinary `AgentAccess` transition; the stable path `/mcp/toolkits/<toolkit_id>` does not change when the Toolkit generation changes. Deletion is blocked while an attachment references the Toolkit and the prepared plan identifies the required reassign-or-detach actions rather than coordinating them invisibly.

Policy resolution is deterministic and explainable:

1. within one Toolkit generation, the matching rule with greatest specificity wins: exact stable connection and operation selector > connection plus operation pattern > category/tag/resource-kind pattern > wildcard/default;
2. equal-specificity matches use the later explicit rule position; rule id is only a corruption-safe deterministic tie-break when invalid duplicated positions are encountered;
3. absence of a matching rule uses the Toolkit generation's explicit default;
4. the one resolved Toolkit action is combined with every independent immutable source or hosted safety layer, and the more restrictive action wins across layers: `block > require_approval > allow`; and
5. no UI or model may infer policy from a read/write label.

From C3, at discovery and invocation, `Catalogue` resolves stable Toolkit selectors against the current ready connection generation and catalogue revision. Only then does it freeze that connection generation, catalogue revision and `ToolkitPolicyContextV1` into the invocation. At C1/C2, it instead freezes `NoToolkitPolicyContextV1`; it does not resolve or persist a Toolkit identity. A source refresh can change readiness or invalidate stale invocations but cannot silently erase Toolkit membership merely by incrementing a generation.

This lets a narrow user rule override a broad user default while preventing it from weakening a protocol/provider safety floor. Blocked operations are omitted from every agent-facing list/search/describe response and are rejected again at invoke. Human administration can still inspect the hidden operation and the exact rule/source reason. Approval binds the invocation id, canonical arguments, connection generation and exact policy-context union; response loss resumes the same invocation.

`Toolkits` earns a fifth public module because deleting it would force durable selection and policy lifecycle into `Catalogue`, attachment credential bindings into `AgentAccess`, and mutation/recovery coordination into the UI. It remains deep: callers know only snapshot/prepare/apply. It owns no operation schema, invocation, credential, Package contribution, Skill, script, plugin, artifact, MCP process or agent process. `Catalogue` remains the sole discovery and invocation owner and consumes only the immutable resolved Toolkit generation.

Each Toolkit has one scoped localhost MCP path, not its own listener or daemon. The existing `AgentAccess` attachment generation binds its downstream credential to one Toolkit id; each request re-resolves the current generation and freezes it only when an invocation is accepted. There is no durable Toolkit bearer, copied catalogue or second policy evaluator.

C1/C2 attachments use the stable Default MCP alias without persisted Toolkit state. The C3 migration creates the first Default Toolkit generation and atomically binds every existing attachment to its stable id without rewriting native agent configuration. Historical pre-C3 invocations retain an explicit `no_toolkit` policy-context version; they are never retroactively rewritten as if the Default Toolkit had governed them.

### 6.4 Agent Access

```ts
interface AgentAccess {
  snapshot(query: AgentQuery): Promise<AgentSnapshot>;
  prepare(command: HostAgentCommand | SealedPackageProjectionCommand): Promise<AgentPlan>;
  apply(planId: PlanId, authorization: OwnerConfirmation | SealedPackageAuthorization): Promise<AgentResult>;
}
```

`HostAgentCommand` is exactly `install_agent | attach | repair_attachment | detach | repair_agent_installation | update_agent | uninstall_agent`. `install_agent` and `update_agent` may set `desired_attachment = attached` so one owner-approved plan performs the ordinary attachment transition after the binary is verified; they do not create a UI-owned install-then-attach sequence. `SealedPackageProjectionCommand` is `install_package_fragment | remove_package_fragment | inspect_package_fragment` and contains the content-bound Package plan/generation, `CanonicalProjectionTargetV1`, complete consumer attachment-generation set, contribution identity, `ProjectionIntentV1` identity and expected native source digest. It is an opaque in-process variant: the public client, CLI, Tauri/browser command decoders and serialized contracts neither export nor accept it. Only `Packages` may construct it while applying or recovering a durable staged Package generation. `SealedPackageAuthorization` binds the derived Agent plan to that already owner-approved Package plan, generation and durably recorded target intent; it cannot authorize any other agent file change.

Both host and Package effects therefore use the one declared `AgentAccess.prepare/apply` interface and the same content comparison, atomic managed-fragment write, receipt and rollback implementation. There is no hidden projection method, direct Package-to-adapter call or second Agent Access interface. Discovery, precedence inspection, redaction, minimal editing, rollback and real-binary verification stay behind the interface. The previous seven-method public lifecycle is rejected as shallow: it made callers coordinate internal phases.

For a host command, `apply` performs the complete approved binary and/or attachment transition and returns separate publisher/binary, model and tool verification. For a sealed Package command, it returns a content-bound projection receipt or exact conflict without changing installation or attachment lifecycle state. Failed verification or projection rolls back only the exact Connect-owned install or managed fragment. Drift is visible through `snapshot` and never repaired automatically.

An agent adapter may detect a supported installation, describe one exact official acquisition/removal method, inspect its publisher/signature/digest, compile and apply Connect-owned configuration, project a Package-owned Skill or engine extension into a certified native discovery path, and run real-binary canaries. It may not persist installation, attachment or Package state, issue or refresh model-provider credentials, decide scopes, call an upstream provider, retry ambiguous effects or define lifecycle status. Those responsibilities remain in `AgentAccess`, `Packages` and the daemon.

Package projection is a sealed variant inside that one interface, not a host-callable action. `Packages` supplies the immutable contribution identity, bytes/digest, canonical physical projection target, exact active consumer attachment generations and expected native source generation. `AgentAccess` either returns the already-settled receipt for that target intent or content-compares and applies, inspects or rolls back the exact managed fragment. The certified leaf makes the effect identity recoverably observable inside the atomically managed object: an agent-safe ownership marker in a managed directory or an ignored/comment marker in a managed fragment binds the effect identity, preimage/absence, desired digest and rollback identity. A leaf that cannot carry and reconcile that evidence without changing native behavior is not Package-projection compatible. Host callers and the UI cannot mint or serialize the variant or authorization, and `AgentAccess` never chooses which Package revision should be enabled.

### 6.5 Packages

```ts
interface Packages {
  snapshot(query: PackageQuery): Promise<PackageSnapshot>;
  prepare(command: PackageCommand): Promise<PackagePlan>;
  apply(planId: PlanId, confirmation: OwnerConfirmation): Promise<PackageResult>;
}
```

`PackageCommand` is a closed union:

- `install`;
- `enable`;
- `disable`;
- `update`; and
- `retarget`;
- `recover`; and
- `uninstall`.

`install` accepts a reviewed local directory/archive, a source-pinned registry/repository locator, an agent-authored integration workspace or a generated directory descriptor. A loose `SKILL.md` directory is normalized during preparation into the same immutable one-Skill Package format; it does not enter a separate Skills store or lifecycle. `prepare` resolves and validates the complete Package, hashes every file, checks licence/provenance, classifies every contribution, computes the exact affected agents, managed paths and requested executable authority, and returns a content-bound preview. `apply` accepts only that unexpired plan against the expected Package and target generations.

Remote sources require HTTPS plus an immutable commit/version and expected digest from the directory or user confirmation; mutable branch heads and unpinned redirects are not installation identity. Import runs in a private Connect staging directory with bounded archive bytes, expanded bytes, file count, depth and path length. Absolute paths, `..`, device nodes, sockets, hard-link/symlink escapes, duplicate canonical paths and case-fold collisions are rejected before hashing. Import never executes an install script, package-manager lifecycle, build step or discovered binary. Beta accepts executable integrations only as dependency-closed prebuilt bundles with a lock digest and SBOM. The user's coding environment—including an attached agent when asked—authors, builds and bundles the integration before handing it to Connect; Connect only validates, hashes, previews, approves and later runs the exact admitted bundle.

Every `install` plan contains `desired_state = enabled | disabled`. Home **Enable Skills** prepares `install + enabled` as one transition for a new Skill source; `enable` applies only to an already installed disabled revision. Home **Install Packages** makes the desired state explicit in the approval action: **Install & enable** or **Install disabled**. There is no UI-owned install-then-enable sequence and no second approval hidden after installation.

`Packages` owns immutable revision identity, source and licence provenance, compatibility declarations, installation generation, `PackageTrustGrantV1`, enabled state, update and uninstall. It does not own connection authorization, credentials, normalized operations, invocation, policy, attachment state, agent sessions or terminal processes.

The closed contribution union is:

- `skill`: one Agent Skills-compatible directory containing `SKILL.md` and optional referenced files or helpers;
- `connection_recipe`: inert declarative model/tool setup metadata for MCP/OpenAPI/GraphQL/Google/website/custom-manifest sources; selecting it starts an ordinary `Connections.prepare(add_model | add_tool_source)` flow; and
- `executable_integration`: one declared integration driver with a versioned host protocol, exact entry point/runtime/dependency graph and requested authority; after Package approval it is registered through the ordinary `Connections` lifecycle and invoked only through `Catalogue`; and
- `engine_extension`: files for one named agent/version and one certified native extension path; and
- `channel_adapter`: a typed transport contribution attached to an existing Connection, with inbound event, binding, routing and delivery capabilities; it may reference a separately approved executable integration but never owns agent sessions or wake semantics.

An iMessage Package may therefore contain a `skill`, an MCP `connection_recipe`, a trusted-local executable integration and a `channel_adapter` in one immutable revision. Its Claude-specific “incoming message starts a Claude session” behavior is an `engine_extension`; the generic Connect Channel path is the portable capability and is certified per agent.

The user is the local root of trust. Approving an executable integration creates `PackageTrustGrantV1`, bound to the exact Package/revision/content digest, dependency lock/SBOM digest, entry point, runtime identity, allowed outbound hosts, filesystem/storage needs, declared credential fields, OAuth callback needs and any requested raw-secret access. Beta has exactly one execution mode: `trusted_local`. The UI states plainly that this is unsandboxed local code running with the user's OS authority; the declared authority controls what Connect itself supplies and records, but is not represented as containment of everything the process could do. An update, dependency change, new host, new credential field or authority expansion creates a new grant and cannot inherit approval silently. A future `confined` mode is forbidden until a named sandbox boundary and its denial behavior pass their own live proof.

There is no arbitrary in-process `connectd` plugin hook. Approved executable integrations run through one private `PackageExecutionHostV1` as supervised, digest-verified child processes. The host is an operational fault/upgrade boundary, not a second product runtime or a claimed security sandbox for trusted-local code. It speaks the complete bounded `ExecutableIntegrationProtocolV1`, including discovery, authorization-assistance, credential-lease request/response, health, operation delivery, result/error and compatibility-negotiation envelopes. It owns no durable state: `Packages` owns the revision/grant, `Connections` owns connection and credential references, `Catalogue` owns normalized operations and invocation, `Toolkits` owns policy and `artifacts` owns durable bytes. Background daemons, privileged UI injection and direct database access remain unsupported in beta; a long operation stays a child of the existing invocation lease rather than registering another scheduler.

For host-mediated work, the child resolves declared credentials through a per-invocation lease; secret values are not inherited wholesale unless the user explicitly approved a named raw-secret handoff. The host protocol exposes no operation to mint an owner confirmation or mutate a trust grant, and Connect governs and records calls made through that protocol. Because `trusted_local` is unsandboxed, Connect does not claim it can prevent direct local tampering, additional effects, undeclared network access or discovery of other user-readable material; observable tampering is rejected or treated as corruption rather than silently adopted. Executable integrations are local-only in this plan; hosted execution requires a separate authority, Package-admission and isolated-compute contract and may never load Package code into a shared control-plane process. The code does not become Connect's canonical credential/policy/invocation owner. A Package helper referenced only by a Skill or engine extension runs in that native agent's existing environment rather than this host.

One canonical Package revision may produce several disposable managed projections. `Packages` owns one crash-recoverable installation transition; the existing owner performs each bounded effect:

- `AgentAccess` applies idempotent Skill and exact engine-extension effects into certified native paths, content-compares precedence and returns a receipt that can verify or roll back only that managed fragment;
- `Connections` prepares and applies a selected inert connection recipe or approved executable-integration registration through a separate content-bound confirmation and the ordinary authorization and health lifecycle; and
- `Catalogue` publishes only the resulting ready connection generation and invokes it through the existing invocation spine.

`Packages.apply` first creates one durable staged installation generation. The adapter manifests normalize logical consumers into `CanonicalProjectionTargetV1 { canonical_parent_identity, normalized_relative_path, filesystem_case_mode, materialization_mode, managed_object_kind }` before any write. The canonical parent is bound to the real filesystem object, not a path string alone; symlink, parent replacement and case-fold checks repeat immediately before mutation. When several certified agents share `~/.agents/skills`, they are one target with one consumer set, not several writers to the same path. Logical consumers coalesce only when canonical target, desired content digest, format, scope and precedence domain are identical. A second Package installation targeting the same physical object is rejected during preparation with `projection_target_conflict`, even when its bytes happen to match; aliases are accepted only for the same contribution inside the same installation. Package targets may not overlap attachment-owned provider/MCP fragments, and one per-target lock/fence serializes every Connect-managed host or Package mutation. Each selected physical contribution has the idempotent identity `(package_id, package_revision, installation_generation, contribution_id, canonical_projection_target_id)`, while the durably recorded target intent carries the full consumer attachment-generation set as admission preconditions rather than physical write identity.

Bytes are completely staged outside every native discovery path and fsynced before activation. Before calling `AgentAccess.apply`, `Packages` durably records `ProjectionIntentV1` in the same `package_installations` generation with effect identity, canonical target, expected preimage digest or expected absence, desired digest, immutable rollback artifact or delete identity, Package revision, installation generation, contribution identity, consumer preconditions and `state = prepared`. `AgentAccess` then repeats target identity/collision checks, content-compares and atomically installs that exact managed object plus ownership marker where the certified target permits. It returns a content-bound receipt, which `Packages` settles against the existing intent before proceeding.

The filesystem and SQLite are not falsely treated as one transaction. After a response loss or crash, `inspect_package_fragment` returns only `not_applied`, `settled_exact(effect_identity, preimage_digest, desired_digest)` or `conflict(observed_identity, observed_digest)`. `Packages` may adopt a receipt only from `settled_exact`; desired bytes without the exact ownership marker are foreign and conflict even when their digest matches. `not_applied` is safely retried from the durable preimage/absence and rollback reference. A conflict becomes `recovery_required`. Thus a crash after the filesystem effect but before receipt persistence cannot orphan an unowned projection, adopt a foreign fragment or cause a blind duplicate write.

No filesystem primitive can make several independent native agent roots globally atomic, so the plan does not claim that. A new installation becomes `active` only after every physical target intent settles with a verified receipt. Until then the UI reports `activating`, never `enabled`, and exposes the per-target pending/settled result plus its logical consumers. A crash resumes the same generation by inspecting every unsettled intent before performing new work: unchanged preconditions complete or retry the remaining idempotent effects; otherwise the generation rolls back every settled or reconciled exact effect. A failed rollback becomes `recovery_required`, blocks ordinary update/disable/uninstall and reports the exact possibly visible targets instead of fabricating success. It never creates a second generation to hide partial settlement.

Connection recipes and executable-integration registrations are durable Package contributions, not connection receipts and not part of the native-projection activation commit. Selecting either later creates an independent content-bound Connections plan and connection generation; the executable form additionally binds that connection to the approved Package trust-grant digest. Package disable/update/uninstall is blocked while a live Connection references the affected executable revision and returns the explicit disconnect-or-migrate actions. It never leaves a ready Connection pointing at absent code, nor silently disconnects a user-authorized Connection.

Update first stages and fsyncs all new bytes, then enters `updating` with one durable old-to-new intent per physical target before switching it. Each target switches atomically where its certified native path permits, but different targets may temporarily use different revisions; the UI exposes that mixed state and the affected logical consumers. The installation's current revision changes only after every target intent settles on the new revision. Recovery reconciles an unsettled switch against its declared ownership identity and old/new digests before retry or rollback. Failure rolls switched targets back to the recorded old receipts; a foreign marker, third digest or rollback conflict becomes `recovery_required` with the exact mixed state. Disable and uninstall use the same intent-first reconciliation and remove each physical projection exactly once after the installation's final logical consumer is removed. A detached or repaired consumer does not itself delete the Package-owned object, and cleanup remains lawful through the receipt's original canonical target even when the admitting attachment generation is no longer active. Disable retains canonical bytes. Uninstall then deletes unreferenced Package bytes after restrictive references clear. Projection intents and receipts cite the Package revision and generation but never become another Package authority.

`retarget` is an owner-approved staged Package generation for moving an enabled contribution to a newly certified attachment leaf or changing its logical consumer set. Additions and new targets require current exact-version-certified attachments; old-target inspection, rollback and removal use the original receipt. `retarget` never becomes an AgentAccess lifecycle operation or an automatic adapter rewrite.

`recover` references the existing installation and exact failed generation; it never creates a compensating generation. `Packages.prepare(recover)` re-inspects every physical target and offers only `complete_original_generation` or `rollback_original_generation`. It may additionally offer `release_ownership` only when `AgentAccess` proves no Connect-owned fragment, ownership marker or rollback object remains at any target. Applying the choice retries the original effect identities and reaches `active`, `disabled` or another exact `recovery_required`. No force-delete, row deletion, receipt erasure or artifact garbage collection may hide possibly visible native state. Once recovery proves zero owned projections, ordinary uninstall releases markers, rollback material and unreferenced Package bytes.

Claude-style plugin import is decomposition, not wholesale runtime adoption. Skills become portable `skill` contributions. MCP definitions become unauthorised `connection_recipe` contributions. Commands, agents or extensions remain explicitly targeted `engine_extension` contributions where the exact Claude version is certified. A hook that can be expressed as one ordinary user-approved `executable_integration` may be normalized into that contribution with its requested authority visible; background daemons, opaque installers and privileged UI remain unsupported. Connect never runs a Claude plugin host wholesale.

### 6.6 Internal control and authority seams

#### Product Control protocol and User Action Layer (UAL)

`connect.control.v1` is the one transport-neutral Product Control contract. UAL is its internal implementation inside the existing Connect host, not a sixth public product module, durable fact owner, hosted runtime or generic computer-control system. Removing UAL must remove only shared discovery, canonicalization, routing and cross-surface choreography; every domain lifecycle and durable result must remain with its existing deep owner.

One authoritative registry publishes owner-contributed action descriptors. UI, product projection, CLI, SDK, agent and test adapters derive from or validate against that registry rather than copying schemas or calling a deep owner directly. Every descriptor declares a stable action id/version, exactly one effect class and deep owner, canonical input/canonicalizer version, public input/validation/result schemas, a default-deny draft-persistence schema, privacy classification, prerequisites, continuation kinds, idempotency/replay semantics and any package/provider or target-surface generation. Action ids retain semantic owner namespaces such as `connections.add`, `catalogue.inspect`, `catalogue.resume`, `catalogue.retry`, `packages.install` and `agent_access.grant_product_control`; the reserved `presentation.*` family contains only Connect presentation intents. No id contains a caller surface, transport, localized label, native view class, selector or coordinate.

The three effect classes are fixed:

- `owner.query` performs one authoritative, business-state-non-mutating read through the named deep owner and returns a typed generation-bound snapshot, pagination/redaction provenance or typed prerequisite continuation. It never creates a command ticket or mutation receipt.
- `owner.command` performs an effectful owner operation. It alone uses effect-free preparation, exact policy/approval disposition and `commit(ticket)`, and returns the owner's durable receipt/result or owner-owned continuation.
- `presentation.intent` declaratively changes one explicitly selected live Connect Desktop/browser presentation session and returns `applied | stale_target | unsupported_target | no_target_surface`. It cannot cross an owner mutation boundary and is never durable business or ledger truth.

The shared protocol exposes `discover` and `describe` for all effect classes; `query` for `owner.query`; side-effect-free `validate` plus `prepare` and `commit` for `owner.command`; `inspect`, `resume`, `cancel` and `retry` for owner continuations; and `present` for `presentation.intent`. `validate(action_id, input)` applies the registered canonicalizer and public schema, then asks only the named deep owner for current field diagnostics and prerequisites. It creates no plan, ticket, approval, credential ceremony, durable draft or external effect and is the only public dynamic-validation path. Dispatch rejects a descriptor invoked through the wrong path. Discovery separately reports visibility, current prerequisite readiness, authorization/approval posture and compatible target-surface availability; it is only a snapshot, so describe/query/validate/prepare/commit/present and every continuation transition independently reauthorize.

For an `owner.command`, `prepare` canonicalizes the exact public input, asks the deep owner to construct its normal immutable plan/invocation and returns an exact public effect manifest plus `denied | continuation_required | ready`. `continuation_required` names an owner-issued approval or human-presence continuation and returns no commit-capable ticket. Preparation performs no requested vendor/business mutation, begins no unapproved human ceremony and reserves no authority that survives denial. Approval or other human presence settles only that continuation: `resume(continuation)` reauthorizes and either returns another continuation, denial or a newly issued ready ticket bound to the current approval decision and generations. Approval, OAuth return, dialog completion and continuation resume never dispatch the requested command. Only `commit(ticket)` may do that.

A ready `ProductControlTicketV1` is opaque, tamper-evident and non-secret-bearing. It binds action/contract/canonicalizer versions, canonical input or immutable content digest, effect-manifest digest, deep owner and owner-plan identity/digest, provider/package generation, authority/tenant/workspace/resource/attachment scope, initiating actor/delegation chain/caller class, approval/continuation decision digest where applicable, optional target surface, owner preconditions/permitted transitions, expiry and one idempotency identity. Mutable paths, names or caller-asserted authority never substitute for immutable identity.

`commit(ticket)` reauthorizes and revalidates every binding, then dispatches only the existing owner's apply/invocation continuation. The deep owner atomically claims the idempotency identity at its own effect boundary; UAL has no consumed-ticket memory. Concurrent commit, response loss and restart therefore return the same canonical receipt/result, the same pending continuation or a precise `already_committed | stale | expired` outcome and never duplicate an ambiguous external effect.

Every continuation is an opaque owner-issued lifecycle handle with current typed state, initiator/permitted responder, scope, expiry, allowed transitions, restart posture and honest cancellation semantics. Connect may open or foreground OAuth, vendor sign-in, OS permission/accessibility, reauthentication, external approval or financial confirmation only through a certified host adapter; it cannot synthesize consent or infer completion from a redirect, dialog closure, callback or client success flag. If a human journey reveals a materially different account, tenant, scope, amount, package/content digest or restricted resource, the owner returns `reprepare_required` or `reconfirmation_required`, binds a new effect digest and reruns policy/approval. Cancellation never implies rollback without owner proof.

Every meaningful Connect interaction maps to exactly one registered owner action or presentation intent, with a reviewed explicit exemption for an intentional omission. Meaningful includes owner reads/search/filter/sort/pagination/inspection; navigation/view/focus; durable drafting and validation; mutations; approvals/denial/cancellation/retry/recovery; settings/permissions; import/export/diagnostics; empty/blocked/expired/conflict/failure controls; and keyboard/context-menu alternatives for the same semantic operation. A user interaction that changes restart-safe view or draft state is exactly one `ProductState` owner command; the surface renders the resulting projection without emitting a second presentation action. A presentation intent may focus or reveal that already-authorized state but cannot create a competing durable selection, navigation or draft mutation. Raw pointer coordinates, individual keystrokes, hover/animation, DOM/accessibility selectors, arbitrary URLs, scripts, shell commands and native paths into another application are never actions.

The same authenticated envelope is used by Desktop, browser, CLI, the public SDK, production acceptance clients and attachment-scoped agents. Trusted host adapters supply actor/delegation, authority, local-session and attachment facts; callers cannot assert them. `AgentAccess` owns `ProductControlGrantV1` inside the existing attachment generation: it is an explicit user-approved allowlist of action ids/versions, effect classes, authority/resource scopes and delegation limits. It is separate from the Toolkit policy that governs Catalogue tools. The default attached-agent grant is read-only and contains no owner command, grant-management or presentation authority. A **Full Connect control** preset expands at approval time to every currently registered delegable action under the user's authority and binds that exact registry digest; later actions are not inherited silently. An agent may prepare grant-management changes only when its grant explicitly includes that action and only within its delegation ceiling; adding or widening its own authority, crossing that ceiling or granting a non-delegable human-presence capability always requires the current local user's approval. Detach, grant replacement or attachment-generation change revokes it immediately. Agents receive only the intersection of this grant, current attachment, Toolkit/policy where the target is a Catalogue tool, credentials, action visibility and any target-surface grant. Test fixtures may replace an external upstream adapter but may not bypass Product Control, the deep owner, policy, approval, credential, persistence, invocation/result or ledger paths.

Headless CLI and authorized agent callers may control a live Connect surface, but only after listing explicitly user-shareable targets and naming the exact `surface_session_id` plus generation on every `present` call. The private in-host `SurfaceSessionAuthority` is the sole owner of these ephemeral sessions and grants; it is part of Product Control choreography and owns no database row. A target surface creates a generation when it connects. Only `presentation.share_surface`, invoked from that exact target by an authenticated local-user session with visible consent, may mint a grant; it is the sole `present` operation that does not consume an existing surface grant and is unreachable to a headless caller. `presentation.revoke_surface` is likewise local-user/target-only. The grant binds exact caller/delegation identity, target id/generation, permitted presentation action ids, resource scope and expiry. The target surface or local user may revoke it at any time; caller disconnect, surface close/replacement, attachment/grant generation change, expiry or daemon restart revokes it automatically. Grants are neither renewable nor widenable by the headless caller. Every other `present` call reauthorizes both `ProductControlGrantV1` and the surface grant immediately before delivery. There is no ambient or implicit “current window”; stale, closed, replaced or unauthorized targets fail before presentation.

Presentation intents address stable `view_id`, `form_id`, `field_id`, `control_id` and resource identities. They may activate the target window, focus or reveal the view/control selected by current `ProductState`, open/close a non-durable panel and ask a surface to render an already-authorized draft. They cannot change active view/subview, selection, filters, expansion, reading anchor or draft values; those are `ProductState` owner commands whose committed projection drives the surface. `presentation.copy` may copy only a named, redacted Connect value through the selected surface. Paste is represented as a semantic durable draft update; Product Control never reads or writes an arbitrary system clipboard. Pixel scroll is replaced by a semantic resource/control reveal or durable reading anchor.

#### Durable ProductState

Because drafts and product context must survive daemon, Desktop and browser restart, one narrow internal `ProductState` owner persists them in the same SQLite database. It is not UAL, product projection or a sixth public module. It owns only generation-bound Connect presentation context: active view/subview, stable selected resource, search/filter/sort state, meaningful expanded sections, semantic reading anchors and versioned action drafts. It owns no connection, catalogue, package, Toolkit, attachment, credential, policy, approval, invocation, result or external-session truth.

`product_state.get` is an `owner.query`; `product_state.patch`, `product_state.clear` and version migration are `owner.command` operations using the same Product Control contract. A draft binds its action id, contract/canonicalizer version, authority scope and immutable referenced-resource generations. Every action descriptor supplies a separate default-deny `DraftPersistenceSchemaV1`: each input field is classified as `persist_safe | memory_only | credential_reference | forbidden`, and undeclared fields are forbidden. `ProductState` accepts only the canonical `persist_safe` projection plus stable credential-reference identity where the owning Connections contract explicitly allows it. Secret values, OAuth material, API keys, passwords, tokens, PAN/CVV, raw clipboard, uploaded bytes and fields classified `memory_only` or `forbidden` are rejected before SQLite. Restored secret fields are empty and return a typed re-entry/unlock prerequisite.

`ProductState` never copies domain validation rules or treats old validation output as truth. Restore runs the public side-effect-free `validate` path through the current registered action descriptor and deep owner, surfaces stale or missing fields explicitly and never auto-prepares or commits. Desktop and browser consume the same local state generation, while live focus/reveal remains surface-local.

Secondary state is admitted only when it changes the next semantic operation, accessibility, recovery or debugging. Stable selection and meaningful expansion are durable. Raw pixel scroll, cursor/hover, transient text selection, animation and tooltip state are excluded; a long result may persist only a stable semantic reading anchor. A future requirement to roam this state across machines must extend `ProductState` through one released authority contract rather than adding a browser cache or UAL store.

There are two real authority adapters, so the seam is justified:

- `LocalAuthorityAdapter`: local SQLite owners, OS credentials and local invocation.
- `EnclavisAuthorityAdapter`: released remote contracts and one account session.

The composition root selects the adapter from the resource address, not from a global mode. A command targets exactly one authority. A Conductor Action Program may call resources from both, but every child invocation settles with its own owner.

### 6.7 Internal protocol, package and agent seams

Protocol adapters implement only `discover`, `normalize` and `deliver`. Package import adapters implement only `detect`, `readManifest` and `normalizeContributions`. Agent adapters implement `detect`, exact-version `acquisitionPlan`/`inspectInstallation` where installation is certified, `compileManagedFragment`, `applyManagedFragment` and `runCanary`. They are internal directories, not separately published packages. Acquisition methods are data-backed official manifests, not arbitrary adapter shell scripts.

The deletion test is mandatory: deleting a proposed adapter abstraction must cause protocol- or agent-specific complexity to reappear in at least two implementations. Otherwise the abstraction is rejected as indirection.

The current Clavis connector and harness facades are migration inputs, not the target module structure. When a public module absorbs their behavior, callers and tests move to the public interface and the displaced facade is deleted in the same slice. The product never layers a new module permanently over the old lifecycle.

### 6.8 Internal product projection

One internal product-projection module derives Desktop, browser and CLI read models only by issuing registered Product Control `owner.query` actions, including `product_state.get`; the Product Control dispatcher alone invokes `Connections.snapshot`, `Catalogue.search/describe`, `Packages.snapshot`, `AgentAccess.snapshot` and, from C3, `Toolkits.snapshot`. Projection may join safe returned facts, choose display wording and combine durable product context with authoritative domain snapshots, but it owns no mutation, database row, lifecycle state, direct owner reference or cache that survives daemon restart. Its action affordances come from Product Control discovery/description; it does not reconstruct availability from raw owner rows.

The UI renders this projection and sends the same `connect.control.v1` envelope used by CLI, SDK, automated tests and agents. `owner.query` and `owner.command` route to the named deep owner; `presentation.intent` routes to the selected live surface. No client joins raw model, connector, tool or attachment records, keeps private durable drafts/filters/views, keeps optimistic `connected` state or infers success from configuration file contents.

### 6.9 Internal host composition

One internal host-composition module constructs, validates, starts and stops the four public modules through C2 and five through C3, plus UAL, `ProductState`, product projection, storage and adapters. Desktop, browser UI and CLI never construct these implementations. The daemon executable is a thin entrypoint over this composition.

The UI has exactly one semantic host seam: `connect.control.v1`. Product-state reads/writes, lifecycle actions, product projection queries, validation, approvals/recovery and presentation all enter through that contract; there is no separate C0 lifecycle, ProductState or projection control API. The Tauri adapter reaches it through Tauri IPC; the browser adapter reaches it through the daemon's authenticated same-origin loopback HTTP transport. `connectd` issues a short-lived one-use ticket over the authenticated Unix control socket, the CLI places it only in the URL fragment, and the shared UI immediately removes that fragment before exchanging it for a short-lived in-memory session. The browser listener binds only to `127.0.0.1`, validates the exact Host and Origin, applies bounded request limits and CSP, and never exposes an unauthenticated admin operation. A missing, wrong, expired or replayed ticket/session is rejected. Browser-session bootstrap tickets, Product Control command tickets and explicit surface-session grants are three distinct closed types and can never be substituted for one another.

The local and Enclavis authority adapters are the two real variants at the authority seam. Tests may use in-memory storage and credential adapters, but production has only one composition path. A packaging experiment that loses C0 is deleted; it does not survive as a second daemon assembly.

The required Workbench deepens this same internal module; it does not add another public product module. One concrete internal `HerdrHost` may:

- detect one pinned, source-verified Herdr compatibility leaf and start its ordinary local server/UI;
- validate a native-picker folder capability, canonicalize the local path and request Herdr workspace/tab/pane operations through Herdr's documented structured API;
- query Herdr's current projection to focus an existing compatible pane or create one;
- ask Herdr to start the canonical native agent kind with typed native arguments through its documented control surface; and
- reconcile the observed process identity, folder and live pane against the active `AgentAccess` attachment before returning `started` or `resumed`.

It may not persist Herdr workspace, tab, pane, process, terminal output or native-session identifiers; write Herdr plugins or integrations; edit Herdr's database; parse terminal output as product truth; accept a browser-supplied arbitrary filesystem path; interpolate a shell command; mutate global PATH; or expose a Connect credential to Herdr. The certified compatibility leaf proves Herdr's canonical kind resolves the exact active attachment installation; an ambiguous or different executable fails visibly rather than being adopted. The bridge returns transient observed facts with Herdr version and compatibility status. On restart it re-queries both Herdr and `AgentAccess` and fails closed when either owner is unavailable, ambiguous or drifted.

The only non-public host operation is `openAgentPane({ folderHandle, agentKind })`. The Tauri native picker issues a short-lived daemon-bound memory-only folder handle; daemon restart expires it. Browser UI may show Workbench and hand off to Desktop, but its loopback host returns `unsupported_host` and accepts no raw local path or process command. The operation consumes an already-active attachment generation and returns `focused | started | resumed | fresh_start | unavailable | unsupported | unknown`; it never runs `AgentAccess.prepare/apply` merely to open a pane. An uncertain Herdr response is reconciled against Herdr authority before another launch and otherwise returns `unknown`.

Required fail-closed outcomes include `folder_handle_expired`, `folder_missing_or_replaced`, `folder_not_directory`, `folder_access_denied`, `herdr_not_installed`, `herdr_incompatible`, `herdr_protocol_unsupported`, `attachment_not_active`, `workspace_or_pane_ambiguous`, `native_session_absent`, `native_session_incompatible`, `native_session_ambiguous`, `agent_or_herdr_version_drift`, `focus_failed` and `open_outcome_unknown`. Connect never closes or deletes independent Herdr panes, sessions or workspaces, and exiting Connect does not terminate Herdr.

The adapter earns its seam because canonical Herdr is the only local Workbench host in this plan. There is no generic terminal-host interface, fallback tmux implementation or second pane UI. Deleting Herdr support deletes the bridge and Workbench UI together and leaves the ordinary public modules, daemon schema, native agent configuration and agent access unchanged.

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
- authenticates generation-bound downstream attachment credentials without storing upstream material in an agent.

Desktop exit does not stop active agent access. Uninstall stops the daemon, revokes local attachment generations and offers removal of Connect-owned config and state.

### 7.2 Agent-facing endpoints

- OpenAI-compatible `/v1/models`, `/v1/responses` and `/v1/chat/completions`;
- Anthropic-compatible `/v1/messages` and `/v1/messages/count_tokens` where required by a certified adapter;
- native Gemini model listing, generate/stream and count-tokens routes where required by a certified adapter; Gemini Interactions is added only for an exact certified client requirement;
- one MCP implementation on one listener, with one configured MCP resource per attachment: the Default Toolkit alias or `/mcp/toolkits/<toolkit_id>`; and
- one attachment-scoped UAL control resource for certified agents that support Connect control actions; it exposes the same UAL action envelope and never grants root operator actions or bypasses the selected Toolkit/policy; and
- one signed credential-helper command for agents whose documented native credential seam is command-backed; other certified leaves use their native secure store or restrictive managed credential file.

An adapter configures the same localhost origin for every authority. An attachment selects one stable Toolkit path, with the Default Toolkit used when the user makes no choice. Upstream URLs never enter agent config.

`ModelClientCapabilityMatrixV1` is the sole source of truth for which agent/version needs which downstream model protocol. For the scoped macOS local parity claim, legacy completions, image generation/editing, video, realtime/live and Responses WebSocket are explicit `deliberate_non_goal` outcomes because no certified starter client requires them. Gemini Interactions is likewise `deliberate_non_goal` unless the frozen certified-client matrix proves an exact requirement. Promoting any such outcome requires a plan amendment that assigns one owner, phase, same-cutover deletion list and complete live journey before implementation. Upstream route breadth alone never creates an unsupported public endpoint.

### 7.3 Authentication

The daemon creates one local signing key in the OS credential store. Each attachment generation also receives one independent random downstream credential and one verifier bound to that exact attachment, agent identity, capability scope and Toolkit selection. The secret is delivered only through the agent leaf's certified native credential seam: `auth_command`, `key_helper`, `native_credential_store` or, only when the official format has no helper/store, a restrictive Connect-owned managed credential file. The attachment row stores the verifier, delivery mode, managed-effect digest and generation—not an upstream provider credential and not a reusable global proxy key.

The same downstream credential authenticates that agent's model and MCP requests whether the user launches it directly, Herdr starts it, or Herdr resumes its native session. Every request re-resolves the active attachment generation and current Toolkit/policy; stopping a process does not create or destroy durable authority, while detach, repair, credential rotation or generation change invalidates the old credential immediately. Daemon restart preserves valid active attachments and does not require a wrapper to remint process state.

The local security boundary is one signed-in OS user. Connect protects upstream secrets from agent configuration, prompts, logs and accidental cross-agent reuse; it does not claim isolation from malware already executing as that same user. A compromised running agent can use its own scoped credential, so budgets, Toolkit policy, revocation and per-attachment attribution remain authoritative. Strong hostile-process isolation requires a different OS account or sandbox and is not implied by moving the same credential through a short-lived environment variable.

This is one attachment-credential lifecycle, not a second auth system beside process grants. The cutover changes the existing `AgentAccess` attachment generation in place: stage the credential and its native delivery effect, run the real-agent canary through that exact native path, commit the generation only after both settle, and remove both on rollback or detach. After the last certified adapter migrates, delete the universal `ENCLAVIS_CONNECT_TOKEN` launcher contract, `connect run <agent>` runtime path, launch-environment translation, process-grant registry, packaged Workbench dispatcher and all released/spike PATH-shim logic. A compatibility wrapper may not survive the cutover.

## 8. Local persistence

Local beta uses one SQLite database in WAL mode with foreign keys and defensive settings enabled. There is one migration chain. Before opening SQLite, `connectd` verifies that the data directory is on a local filesystem and refuses NFS, SMB, AFP, WebDAV and unsafe FUSE mounts. It never opens WAL on a remote mount or silently creates a second per-host database.

C3H adds no `projects`, `workspaces`, `panes`, `processes`, `native_sessions`, `workbench_runs` or `herdr_integrations` table. Herdr owns those facts. The existing attachment generation deepens with its downstream-credential verifier/delivery mode and the exact installation locator, executable/bundle identity, supported version and verification/code-signing digest needed to certify direct and Herdr-native launch. Folder handles and Herdr operation identifiers are transient memory-only values and disappear on daemon restart.

The implemented owner database already has fifteen normalized tables. Historical milestone evidence retains the schema inventory it actually proved; this plan does not rewrite that history. The target adds `model_route_generations`, `channel_deliveries` and `product_state_generations`: model routes version caller-visible selection over credential targets, Channel delivery owns durable binding/cursor/deduplication/receipt state, and `ProductState` owns restart-safe Connect drafts and semantic view context. `connect_installation` holds the one opaque installation identity that hosted registrations carry. The resulting target inventory is nineteen tables. Table count is not an architecture goal: the invariant is one canonical owner per durable fact, normalized recovery facts where cardinality requires them, and no duplicate lifecycle/ledger.

| Table | Sole purpose | Forbidden content |
|---|---|---|
| `model_connections` | one credential/account/end-point target lifecycle, provider health/quota signals and safe user label | secret bytes, caller-visible route policy, tool schemas |
| `tool_connections` | tool-source lifecycle, protocol and safe metadata | secret bytes, copied remote Enclavis rows |
| `oauth_operations` | restart-safe local authorize/refresh/revoke state | access/refresh token bytes |
| `model_catalogue` | revisioned upstream models discovered per local-owned target | caller-visible route policy, remote authority truth |
| `model_route_generations` (C1) | append-only stable route identity, exact caller-visible model contract, ordered target-generation set, scheduling/affinity/retry policy and deletion tombstone | credentials, copied catalogue rows, mutable attempt state, tool policy or global primary-model setting |
| `tool_catalogue` | revisioned normalized operations and source digests | credentials, approval decisions |
| `package_revisions` | immutable Package manifests, provenance, compatibility and content-addressed root artifact | credentials, enabled state, mutable bytes, native-agent state |
| `package_installations` | selected revision, desired/current state, generation and content-bound trust-grant digest | copied Package bytes, projection-intent/receipt sets, upstream authorization, invocation or native-session state |
| `package_revision_files` | immutable normalized contribution files and digests for one Package revision | mutable source paths, credentials, enabled state or projection truth |
| `package_projection_intents` | normalized per-target pre-effect identity and desired state for crash reconciliation | copied Package authority, credentials, invocation or terminal receipt truth |
| `package_projection_receipts` | normalized per-target applied/removed/rollback receipt and exact digests | Package revision authority, credentials, invocation or optimistic lifecycle state |
| `toolkit_generations` (C3) | append-only `(toolkit_id, generation)` identity, selectors, ordered policy rules, explicit default and deletion tombstone | copied catalogue rows, credentials, Package contributions, artifacts, invocations or agent state |
| `channel_deliveries` (C3) | ChannelDelivery-owned account/conversation/sender bindings, bounded ingress cursor/event deduplication, routing target and provider-safe delivery receipt/recovery state | raw transport tokens, message transcript, card fields, agent session state, policy, credentials or invocation truth |
| `product_state_generations` (C0) | append-only local-user/authority-scoped durable Connect view context and versioned action drafts used by every surface | domain truth, credentials, policy/approval, invocation/results, validation-rule copies, raw clipboard, coordinates/selectors/events or another application's state |
| `connect_installation` | exactly one random opaque installation identity, written once, that every hosted registration carries so Enclavis can bind a grant to this installation by digest | paths, binary or config identity, inode, host or machine detail, credentials, per agent state |
| `agent_installations` (C1) | Connect-owned official binary source manifest, version/digest/publisher identity, installation generation, exact receipt, recovery and removal state | pre-existing user installs, attachment config, model credentials, native sessions or Package bytes |
| `attachments` | local agent desired state, managed-fragment digest, attachment generation, scoped downstream-credential verifier/delivery mode and installation verification | whole config files, downstream secret bytes, upstream tokens or process-session state |
| `invocations` | idempotency, dispatch state, approval continuation, bounded ordered physical model-attempt facts and terminal result bytes/reference | a second event/attempt ledger or copied remote authority truth |
| `artifacts` | immutable content-addressed versions for large/binary results, user artifacts and MCP App assets | credentials, in-place byte mutation, remote Enclavis evidence |

`invocations` also represents Conductor child calls with `(parent_invocation_id, ordinal)` uniqueness and stores a bounded ordered model-attempt document inside the same row. No separate `model_attempts`, `policies`, `toolkit_connections`, `toolkit_grants`, `skills`, `plugins`, `plugin_grants`, `program_runs`, `approvals`, `events`, `jobs`, `audit`, `workflow`, Product Control ticket or surface-session table is added for beta. Route target sets and scheduling policy are one canonical generation document in `model_route_generations`; Package trust-grant identity remains on the Package installation while the already implemented normalized file/intent/receipt tables preserve one-to-many crash truth; Toolkit selectors and ordered rules are one canonical generation document in `toolkit_generations`; restart-safe semantic UI context is one canonical append-only document family in `product_state_generations`; Skills are Package contributions; engine-native projections are managed attachment effects rather than durable Package twins.

An attachment references either the exact `(installation_id, installation_generation)` of a Connect-owned binary or the exact verified executable locator/identity of a detected external installation. External installations never receive a Connect ownership receipt and are never eligible for `uninstall_agent`.

Raw bounded OpenAPI/GraphQL/Discovery source bytes may be held as SQLite BLOBs under the connection row's generation. Inline credentials are rejected before persistence. Normalized operations are rebuilt transactionally and become visible only as one complete revision.

Remote Enclavis projections are fetched through revisioned contracts and may be held only as bounded in-memory read caches. Restart discards them. The only durable hosted facts locally are safe deployment routing metadata and the account-session credential reference.

### 8.1 Local invocation spine

One `invocations` row is the complete local execution lifecycle. Its content identity is a closed caller union rather than a flat partly-null tuple:

- an agent model invocation binds `(attachment_id, attachment_generation, client_request_id, model_route_address, route_generation, optional_affinity_digest, input_digest)`;
- an agent tool invocation binds `(attachment_id, attachment_generation, client_request_id, tool_resource_address, catalogue_revision, policy_context, input_digest)`; or
  - a host-control invocation binds `(local_operator_principal, local_session_generation, client_request_id, host_control_operation, artifact_address_or_control_target, target_revision, host_control_policy_digest, input_digest)`.

Product Control actions create no separate action, approval, continuation, replay or ledger table. `owner.query` reads the authoritative deep owner; `owner.command` binds its Product Control ticket to the existing owner plan/invocation and settles through that owner's atomic idempotency boundary; `presentation.intent` targets a transient authorized surface session and creates no durable receipt. `product_state_generations` is not a UAL table: it is the sole narrow owner of durable drafts/view context. Every durable command result still resolves to one owner receipt, one canonical invocation/result or one owner-owned typed continuation.

An agent tool invocation may also carry one closed provider-effect context, stored in the same
`invocations` row rather than a financial ledger:

```ts
type ProviderEffectContextV1 =
  | { kind: "none" }
  | {
      kind: "agentcard_purchase";
      provider_contract_digest: Digest;
      conversation_id: string;
      cart_hash: Digest;
      order_id?: string;
      status: "instruction" | "approval_pending" | "confirmed" | "effect_unknown" | "succeeded" | "failed";
      charge_status?: string;
    };
```

`Connections/AgentCard` translates and validates provider responses into this context; the
canonical `Catalogue` invocation spine persists it, owns approval continuation and invokes
provider reconciliation before an uncertain retry. `conversation_id`, `cart_hash`, `order_id`,
status and `charge_status` are provider-safe receipt metadata, not card data or a second owner.
The context is immutable once the corresponding effect is settled except for the same invocation's
typed reconciliation transition.

`policy_context` is exactly one closed, versioned union:

```ts
type ToolPolicyContextV1 =
  | {
      kind: "no_toolkit";
      source_minimum_digest: Digest;
    }
  | {
      kind: "toolkit";
      toolkit_id: ToolkitId;
      toolkit_generation: number;
      resolved_policy_digest: Digest;
    };
```

C1/C2 tool invocations carry only the `no_toolkit` variant. From C3, newly accepted agent tool invocations carry only the `toolkit` variant. The C3 migration does not rewrite historical invocation identity. The signed-in local OS-user operator can invoke only declared host-control operations such as artifact administration. That path has no Toolkit fields and cannot address or bypass an ordinary model/tool operation. Reusing a request id with different union content fails before dispatch. A terminal result is either canonical JSON of at most 256 KiB stored inline or exactly one `artifact_id + sha256 + media_type + size`; it is never an ownerless locator. For a model invocation, the same row carries the bounded ordered attempt records and aggregated usage/cost provenance; the externally visible stream/result still settles once.

| Stage | Durable meaning | Allowed next stage |
|---|---|---|
| `accepted` | caller identity/input plus current route/connection/schema revision are frozen; a model call already contains its exact attempt-zero target reservation | `approval_pending`, `dispatching`, `cancelled` |
| `approval_pending` | the same invocation is waiting for a content-bound decision | `dispatching`, `denied`, `cancelled` |
| `dispatching` | one process owns the bounded dispatch lease | `succeeded`, `failed`, `effect_unknown` |
| `effect_unknown` | an external effect may have happened but cannot yet be proved | explicit provider reconciliation to `succeeded` or `failed` only |
| terminal | result/error reference and timestamps are immutable | none; replay returns the same terminal result |

Model streaming and tool calls use this same row. A process crash before `dispatching` can safely redrive. During model dispatch, only the lease owner may settle a provider-classified pre-output retryable failure and append the next target reservation; a crash first reconciles the last durable attempt and may continue only from that exact state. An unknown provider effect or any observed output forbids another attempt. Code-mode child calls use the same spine with a unique `(parent_invocation_id, ordinal)` and therefore add no workflow system.

Large, binary, MCP App and canonical Package bytes are written to an application-data content store at `sha256/<digest>` through temp-file, hash, fsync and atomic-rename before the transaction inserts the immutable `artifacts` row and owning reference. A crash before the transaction can leave only an unreferenced file, which startup reconciliation deletes; a committed row with missing or wrong bytes is corruption and never returns success. `invocations.result_artifact_id`, `tool_catalogue.app_artifact_id` and `package_revisions.root_artifact_id` are restrictive foreign keys.

Create, update/rename and delete use the same table as an append-only lineage: `(lineage_id, version)` is unique; an update inserts a new immutable version citing `prior_artifact_id`; delete inserts a content-free tombstone version. Current lookup, listing and search first select the highest lineage version; when that version is a tombstone the lineage is deleted and returns `not_found/deleted`. They never filter tombstones before selecting the maximum or resurrect an earlier version. Only an explicit immutable version reference or invocation replay may resolve an earlier non-tombstoned version. Bytes are physically deletable only after every restrictive reference and retention obligation clears. Replay rehashes the bytes and returns the same inline result or artifact identity. This is one artifact owner, not a document database plus a blob system.

## 9. Credentials and OAuth

Credential custody and OAuth are internal implementation of `Connections`, not separately callable product modules. There is one local credential-reference namespace and one lifecycle for API keys, OAuth grants and local endpoint secrets. A private `CredentialProvider` seam is justified by two real adapters: the OS credential store and optional 1Password. Provider and protocol adapters consume bounded internal leases; they do not store, refresh, revoke or retry credentials themselves.

### 9.1 One local credential namespace

The default OS credential-store adapter uses one application namespace and opaque identifiers derived from connection id, credential kind and generation. `CredentialReferenceV1` names only provider kind, opaque provider locator and generation. SQLite stores that reference, safe account label, granted scopes and lifecycle state, never secret bytes.

The optional 1Password adapter stores only stable account/vault/item/field identifiers. Desktop-app mode uses the official local integration and user presence/biometric unlock; service-account mode stores its service token in the OS credential store, never SQLite. If the supported integration requires an external 1Password executable, `Connections` pins and re-verifies its absolute executable/code-signing identity, uses structured argv with no shell or ambient PATH, supplies a fixed working directory and minimal environment, bounds/cancels output and never places the resolved secret in argv or logs. This is a private credential-provider adapter, not a general subprocess product. A locked, removed, permission-reduced or changed item makes the connection non-ready until health succeeds; Connect never falls back to a copied value. Paste and local-file import are one-time ingestion into the OS credential store. Connect never watches a secret file or treats a path as a runtime credential provider.

The daemon is the only resolver. Desktop, CLI, agents, prompts, config and logs never receive an upstream credential. An explicitly approved upstream transport may receive only the credential fields declared by that connection for the lifetime of the request or supervised local-stdio child; the lease is neither cached nor inherited wholesale. This narrow handoff is not described as “daemon-only reading,” because the trusted upstream process must actually authenticate.

UAL never changes this custody rule. Credential availability is described as a requirement or continuation, never returned as a secret. A browser OAuth flow, vendor sign-in, OS credential-store unlock or permission prompt is an explicit human-presence continuation bound to the same action ticket and owner generation. The user or an approved client resumes it through UAL after the external step settles; UAL cannot accept a pasted provider token as proof that the provider or OS action completed.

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

`CatalogueAddress` has three typed identities:

```text
model:   authority_id + route_id + route_generation + model_contract
tool:    authority_id + connection_id + connection_generation + operation_key
artifact: authority_id + lineage_id + current_or_exact_version + digest
```

Display name is never identity. Different connections may expose `search`, `create`, the same model label or any other duplicate name. The UI never suppresses an address collision: it shows account/provider labels, an explicit pooled route or distinct authority-qualified resources.

Every connection publishes one monotonic catalogue revision and digest. Search cursors bind the authority revision set and query. A stale cursor returns `catalogue_changed`; it never invokes against a different schema.

### 10.2 Complete-or-non-ready normalization

A source is either completely normalized or non-ready. There is no operation cap or prefix publication. Source-byte, parser-complexity, operation-count and result-size quotas reject the whole revision with exact counts.

Required adapters:

- remote MCP using the official SDK and current protocol, plus pinned compatibility versions required by supported agents;
- when and only when an exact admitted source requires it, local-stdio MCP as a `Connections` transport over one supervised child: absolute content-verified executable, structured argv, canonical approved working directory, clean bounded environment, declared credential leases only, no shell, ambient PATH lookup, package-manager download-on-run or detached background process;
- OpenAPI 3.0 and 3.1;
- GraphQL introspection with bounded generated operations, never arbitrary model-written queries;
- Google Discovery;
- governed websites with explicit origin and read/write policy; and
- portable custom tool manifests.

The website adapter is not a generic server-side fetch. Its first release is read-only, origin-bound and SSRF-denying. Browser automation or authenticated writes require a later explicitly approved adapter capability.

A local-stdio connection persists only its declared launch identity and ordinary connection generation. On restart `Connections` re-verifies the executable identity before spawning one replacement child; drift makes the source non-ready. Process PID, stdout/stderr and liveness are runtime observations, not new durable owners. Bounded logs are redacted and never evidence of a successful invocation. A directory record that requires an ephemeral `npx`/`curl | sh`, mutable package head or unverified executable remains **Setup required** or **Unsupported** rather than weakening this rule. If no exact claimed-Ready corpus entry requires stdio, the transport is not implemented merely for parity theatre.

### 10.3 Executor directory

The reviewed source baseline is Executor commit `d572658d74097917412256f10a3ea2e3974f44dd`, matching `sources/upstream-pins.json` and the generated manifests. The older `9c67fd54e2ade308a925e5b956d99b132b4df98a` review is historical and cannot silently supply current parity evidence. A source change creates a new source-set version and cannot silently inherit an old parity claim.

Executor is a source and behavior reference, not a runtime dependency or authority. Connect absorbs the useful capability at the owner that already exists:

| Executor behavior | Connect owner and implementation rule |
|---|---|
| integration and connection definitions | generated source-pinned Package descriptors; every selected item enters the same Package normalizer and emits one inert connection recipe or one reviewable executable-integration contribution |
| protocol discovery and schema normalization | existing MCP/OpenAPI/GraphQL/Google/website/custom-manifest adapters inside `Connections` |
| tool search and schema description | `Catalogue.search/describe` |
| tool delivery | `Catalogue.invoke/resume` through the one invocation spine |
| authorization and approval continuation | C3 `Toolkits` supplies one immutable user-policy generation; `Catalogue` applies it through the existing invocation continuation; never an Executor policy store or second evaluator |
| Conductor composition | the sole source-pinned confined interpreter in `@enclavis/connect-sdk/conductor`; the Connect-owned Catalogue callback adapter sends every child through existing `Catalogue.invoke/resume` |
| artifacts and MCP Apps | the one immutable artifact owner and sandboxed Desktop view |
| CLI/Desktop/host surfaces | existing Connect CLI, shared UI and one daemon composition |
| reusable integration bundles | closed Connect Packages contributing declarations or user-approved executable integrations through the one Package host; never Executor's runtime/plugin owner |

Where a pinned Executor protocol package contains useful MIT-licensed parsing or transport code, C2 may port the smallest source-pinned implementation behind the existing Connect adapter seam with attribution, or use the maintained official protocol library when it already provides the behavior. It may not depend on `@executor-js/sdk`, Executor Effect runtime conventions, daemon, database, vault, OAuth owner, policy store, execution history, workflow scheduler or host application. A port is accepted only when deleting Executor from the build leaves the shipped Connect behavior and its live proof intact.

Executor and any later source-admitted Codex-plugin breadth uses the same Package normalizer. A manifest-declared remote or local MCP server becomes an inert `connection_recipe`; a local driver that needs executable code becomes a `trusted_local` `executable_integration` only after exact dependency-closed digest, authority, OS-permission and user-approval checks; a native-only plugin surface becomes an exact-version `engine_extension`. iMessage and Computer Use are candidate examples, not blanket portability claims: each must be admitted only when the pinned source proves its protocol, platform permissions, installation and harmless live operation. Connect never adopts a Codex plugin runtime, plugin registry, credential store or native session owner.

At this pin the static candidate source contains 84 records. That number is an observed source fact, not a product-feature count or permanent architecture constant:

- 17 OpenAPI;
- 5 GraphQL;
- 13 base MCP;
- 22 Google; and
- 27 Microsoft Graph scope presets.

Five proposed Codex-plugin discovery candidates and pageable integrations.sh discovery are separate source leaves; they are not folded into the static count and none is an accepted source-pinned candidate until its exact public source admission succeeds. `Packages` owns static candidate browsing and explicit-user dynamic search. There is no foreign registry mirror, background refresh loop, disk cache or second directory database. A dynamic result is not installable from search metadata: selection refetches the exact source, validates provenance and content-compares it with what the user selected before creating one immutable Package revision.

A generator—not a hand-maintained list—produces `PackageSourceCandidateManifestV1` and the closed Package descriptors from the accepted source set. Every candidate is visible as derived status `ready | setup_required | unsupported`, with exact prerequisite, source locator and source digest; no status is a second stored lifecycle. Selecting a supported candidate passes its descriptor through the same `Packages.prepare(install)` normalizer used by an external Package and yields either one inert `connection_recipe` or, only when declarations cannot express the admitted source, one reviewable `executable_integration`. Activation then crosses the ordinary content-bound `Connections.prepare(add_model | add_tool_source)` boundary. There is no direct directory-to-Connections installer or Executor runtime path.

Provider convenience never hides OAuth prerequisites. Connect may ship a provider-approved public desktop client id only with system browser/device authorization and PKCE, after provider terms and verification permit distribution; it ships no shared client secret. Otherwise the candidate is **Setup required** and accepts a user-owned public client id through the ordinary Connections plan. Google/Microsoft scope presets and local-stdio MCP candidates remain visible before those prerequisites are met; they are never silently omitted or counted as ready.

“Thousands of tools” requires at least 3,300 distinct reachable operations with duplicate names and no truncation. It does not mean 3,300 cards or schemas in an agent prompt.

Directory count is not capability parity. The historical 498-row manifest is an unreconciled fail-closed leaf inventory: its rows are neither 498 product features nor proof of 498 independent gaps. C0 replaces it at the same cutover with one generated outcome ledger:

```text
ParityOutcomeLedgerV1 {
  connect_commit,
  sources[]: {
    repository,
    commit,
    license_digest
  },
  outcomes[]: {
    outcome_id,
    user_outcome,
    source_leaves[]: { source, locators[], source_digest },
    status = equivalent_proven | equivalent_unproven | partial | genuine_gap | deliberate_non_goal,
    connect_owner,
    implementation_package,
    delivery_phase,
    same_cutover_deletions[],
    live_assertion,
    evidence_refs[]
  },
  ledger_digest
}
```

Repeated source leaves are clustered only when they prove the same user-visible outcome; every locator remains preserved. One outcome has exactly one fact/lifecycle owner, one implementation package, one phase, one deletion list and one live assertion. `equivalent_proven` is emitted only after the applicable complete `C*-LIVE` journey passes against the exact release artifact. Existing behavior without that reconciliation remains `equivalent_unproven`, never silently promoted.

The generator's explicit corpus boundary is the shipped surface that can be named without interpreting arbitrary implementation helpers: the static source registries, curated Codex-plugin discovery, explicit integrations.sh search contract, CLI command registry, MCP server tool/App registry, declared app/package/deployment entrypoints and pinned-upstream live/e2e suite identities. It does not claim that every exported function or source file is a product capability. Each parser verifies registry shape and exact locator, and generated-diff CI fails on an added, deleted, duplicated or unclassified leaf or changed locator. Required user-outcome clusters include:

- protocol and preset discovery;
- qualified catalogue search, describe and invocation;
- policy, elicitation/approval and authorization continuation;
- confined Conductor execution, dynamic catalogue projection and deterministic resume;
- durable artifact create/show/update/delete and MCP Apps;
- large-catalogue and real-agent behavior; and
- CLI and Desktop local packaging surfaces;
- provider/account authorization, discovered models, health and routing; and
- explicit deliberate non-goals for hosted/self-hosted deployment surfaces outside the local product claim.

Claims are explicit and generated from the reconciled ledger rather than record counts:

- “Executor local integration outcome parity” requires every in-scope connection, catalogue, invocation, continuation, bounded-composition, artifact, MCP App and local-client outcome to be `equivalent_proven` after C2/C3 live proof.
- “CLIProxyAPI local model/account outcome parity” requires every admitted local provider/account/catalogue/routing outcome to be `equivalent_proven` after C1/C2 live proof.
- “Combined Connect local parity” requires both named claims to pass on one exact release artifact.
- Docker, Cloudflare/cloud deployment, Windows/Linux packaging, multi-user hosting and broad upstream management CLI/TUI surfaces are explicit `deliberate_non_goal` outcomes. They cannot be described as shipped parity and do not block the narrower macOS local claims.

Each outcome has one exact delivery gate: model accounts, direct/pool routing and first agent attachment are `C1/C1-LIVE`; provider breadth, connection discovery, static/dynamic Package candidates, protocol adapters, qualified catalogue pagination, ordinary invocation and artifact/MCP-App lifecycle are `C2/C2-LIVE`; external MCP clients, Toolkit-governed discovery/invocation, approval continuation and bounded composition are `C3/C3-LIVE`; explicitly hosted behavior is `C4/C4-LIVE`; signed local packaging is `C5/C5-LIVE`; and the named protocol/deployment/platform non-goals remain `deliberate_non_goal` outside the local parity claim. Mixed ownership or a missing classification fails generation.

The outcome ledger and Package-source candidate manifest are separate generated artifacts: the ledger proves parity; the candidate manifest powers Package browsing. Neither is a runtime authority. The same source-admission command atomically replaces the stale generator, fixtures, checked-in assets, runtime lookup and CI expectations; no legacy Executor-only manifest or reader survives as a fallback. Before C2 implementation is frozen, `pnpm run sources:fetch` reviews the then-current accepted commits and regenerates both artifacts. That deliberate admission step does not silently repin an already accepted release artifact.

### 10.3.1 CLIProxyAPI model/account reference

The reviewed source baseline is CLIProxyAPI commit `d757063c967426eaf78a71b1980ebdef5c2299eb`. CLIProxyAPI is a behavior reference, not a proxy, scheduler, credential-file store or runtime dependency.

`Connections` absorbs provider/account authorization, labelled account identity, discovered model inventory, health, quota/cooldown eligibility and immutable route policy. `Catalogue` absorbs exact-target reservation, bounded pre-output retry and per-attempt provenance inside the existing canonical model invocation. The agent-facing endpoint remains a protocol/authentication adapter and may not choose accounts, own retries or settle invocations.

C1 admits OpenAI/Codex, Anthropic/Claude and Custom provider cards. C2 admits source-proved Antigravity/Gemini, Kimi, xAI/Grok and Vertex cards after each card has an exact authorization method, safe credential custody, model discovery, account health, disconnect and live-client proof. These cards are presentation/procedure projections over `Connections`, not a provider registry or second account lifecycle.

At the C1 cutover, delete the direct-only route rejection, same-endpoint uniqueness assumption, `directRouteTarget`, single-serving-connection selection and endpoint-owned retry/settlement code plus tests that preserve them. The replacement must permit several labelled accounts at one endpoint and exercise direct, round-robin, weighted-round-robin and fill-first routes, bounded affinity, cooldown/quota eligibility and maximum-attempt exhaustion through one canonical invocation. No scheduler service, mutable cursor table, proxy pool or parallel attempt ledger is introduced.

### Current-main parity reconciliation — 2026-09-07

The delivery baseline is current `main` at `d7fbb052851021a75d23c81a95fa633a6dc51e90` plus this approved plan amendment. Existing P0.2/C1/C2/C3/C3H code and narrow packaged evidence are inherited implementation facts, not full milestone verdicts. The required parity ledger is absent; the Package candidate manifest has 36 ported and 50 unsupported records, while a runtime reader still consumes the legacy Executor directory. Checked-in exact C2-LIVE/C3-LIVE/C3H-LIVE/C4-LIVE/C5-LIVE bundles remain open. The retained C3.15 DMG requires fresh inventory binding before further claims.

The following remaining-work graph extends the existing owners on that baseline. It supersedes no milestone assertion and does not reopen inherited foundation implementations. Dependencies order remaining code and integration; named milestone live prerequisites still apply independently. Use one sequential writer worktree; create final integration isolation when required. No unit-test development or loops: implement cohesive slices, package, drive Computer Use plus equivalent ProductControl/UAL, diagnose witnessed failures, repair the owning seam and repeat. Active Codex and Claude installations are forbidden; use isolated safe agents. Missing certification on a protected agent remains unproven, never waived.

| ID | Dependency | Work |
| --- | --- | --- |
| P7.0 | None | HostComposition live-binding prerequisite: expose exact packaged build and live process identity through the existing host diagnostics/ProductControl surface, with a strict optional fixed loopback port for reproducible launch; no identity proxy, new service, durable state or credential authority |
| P7.1 | P7.0 | Source-admission owner cutover: generate the exact ParityOutcomeLedgerV1 and PackageSourceCandidateManifestV1; reconcile pinned source leaves and migrate legacy runtime/build/CI readers in one cutover; preserve blocked claims and source/licence provenance |
| P7.2 | P7.1 | Connections/Packages source breadth: close admitted static/dynamic recipe and protocol gaps through existing prepare/apply and Package normalization; no hosted Composio runtime |
| P7.3 | P7.2 | Connections provider breadth: remaining admitted Antigravity/Gemini, native Gemini, Kimi, xAI/Grok and Vertex account/model/auth lifecycle gaps; preserve canonical routes and invocation settlement |
| P7.4 | P7.3 | AgentAccess acquisition and native Skills: extend existing registry, attachment continuations and projection leaves for the full approved matrix; preserve vendor install ownership and active-user isolation |
| P7.5 | P7.4 | ChannelDelivery: complete existing Channel seam, bindings, official transports, certified wake routing and same-invocation deduplication/recovery without a parallel session owner |
| P7.6 | P7.5 | Connections AgentCard: complete approved optional user-scoped financial contract over ordinary MCP and restricted Toolkit, cart/approval/charge reconciliation; hosted wallet retains financial authority |
| P7.7 | P7.6 | Catalogue/Toolkits: close remaining public cancellation and governed external-client/composition gaps through existing invocation and attachment owners |
| P7.8 | P7.7 | Integration and live acceptance: exact current C2/C3/C3H bundles, isolated native agents, complete applicable Computer Use/UAL matrices and parity reconciliation; repair only through owning lanes |
| P7.9 | P7.8 | C5 local public release: exact inventory, signing/notarization/updater/install/rollback and final artifact-bound regression; retain exact external account/certificate blockers |

### Website/npm distribution and click-driven updates — 2026-09-15

The user selected website downloads and npm as the active distribution channels
and explicitly declined Apple Developer ID enrollment and notarization. The C5
definition remains an honest signed/notarized gate and is not claimed by this
lineage. Its unavailable Apple inputs do not block an ad-hoc macOS release whose
status, checksums and Gatekeeper limitations are visible before download.

The user also replaced the frozen Herdr 0.8.2 assumption with the latest stable
Herdr release and required Herdr and supported-agent upgrades to be ordinary
click-driven product actions. Connect therefore consumes Herdr's official stable
release manifest and its platform SHA-256, binds update approval to the exact
observed and target releases, invokes only the vendor's structured updater, and
re-inspects the activated executable and API capabilities. Connect does not own
Herdr's workspace, pane, process or session state and does not carry a Herdr fork.
An incompatible protocol or missing endpoint capability disables Workbench while
leaving the verified update action available.

Agent updates remain owned by `AgentAccess`. The acquisition registry describes
the next verified Connect-managed release or the vendor-owned update journey as
data. `AgentAccess` stages an explicit `update_agent` generation, preserves the
previous Connect-owned installation until activation and reattachment settle,
and rolls back only bytes covered by its receipt. A pre-existing or vendor-owned
agent is never overwritten or removed by Connect; its Update action opens the
official vendor journey and then re-runs the existing deterministic inspection.
Adding a supported release updates registry/provenance data and adapter
certification rather than introducing a new lifecycle or UI workflow.

This amendment starts from current `main` at
`7e54c7f55e9f43ef37626acd2eb2d9e49ab0a529`. Earlier exact live evidence remains
historical evidence. Only the affected update, Workbench resume and distribution
journeys are rerun against the new exact package. No unit-test or routine review
loop is admitted: a reproduced packaged live failure may trigger one fresh Sol
xhigh investigation, the smallest owner repair, and an immediate return to the
same Computer Use plus ProductControl/UAL journey.

| ID | Dependency | Work |
| --- | --- | --- |
| P8.0 | None | Update ownership cutover: add one typed, approval-bound update lifecycle for Herdr through the existing Herdr host and for agents through `AgentAccess`; expose the same explicit Update action in the shared browser/Tauri UI; retain vendor ownership, exact manifest/digest verification, atomic activation, rollback and active-user isolation |
| P8.1 | P8.0 | Latest-Herdr C3H certification: admit the latest stable Herdr manifest, artifact, protocol capabilities and OpenCode intersection; prove isolated start, focus, server-restart native resume, update availability/settlement, attachment generation, executable identity, no copied session truth and complete teardown |
| P8.2 | P8.1 | Website/npm ad-hoc release: create exact DMG, npm tarball, checksums, provenance and download/install guidance; prove clean public install, update UI, Workbench and uninstall through packaged Computer Use plus ProductControl/UAL; publish no C5, warning-free Gatekeeper or App Store claim |

### Remaining-plan completion without C5 — 2026-09-15

The user explicitly deferred C5 and authorized completion of every other open
plan outcome. This lineage therefore implements and proves the remaining C3,
C3H and C4 behavior, but makes no Developer ID, notarization, App Store,
warning-free Gatekeeper or signed-publication claim. C4 may consume the exact
ad-hoc release and deployed Enclavis contract during beta acceptance; replacing
that artifact with a signed C2/C4 release remains future C5 work and does not
change the C4 authority or transport implementation.

Codex CLI and Claude Code CLI are protected active-user clients for this run.
Their adapters and passive detection may remain in the product, but this
lineage does not launch, mutate, acquire, update or live-test either client.
They remain visibly `supported_unproven` for native acquisition, Channel wake,
Skills and Workbench claims. The completed C3/C3H claim is generated only from
the exact safe-client rows actually exercised by packaged Computer Use and
ProductControl/UAL. No protected row is promoted to `equivalent_proven`, and no
aggregate count may imply that it was tested.

The remaining work runs through one sequential writer lane. Static compilation,
architecture guards, package inspection and source scans are diagnostics; no
unit-test suite is run. Routine slice reviews are waived by the user. If a
packaged live UAL journey fails, one fresh Sol xhigh investigator reviews the
exact failure evidence, the owning seam receives the smallest repair, and the
failed live journey is rerun before progression.

| ID | Dependency | Work |
| --- | --- | --- |
| P9.0 | P8.2 | Freeze the no-C5 claim matrix, protected-client exclusions, exact remaining parity outcomes, C3/C3H/C4 ProductControl journeys and deployed-runtime compatibility inputs |
| P9.1 | P9.0 | Complete the C3 SDK root Product Control client, isolated consumer contract, semantic parity registry and artifact-bound client mapping without exposing owner facets or ambient lifecycle |
| P9.2 | P9.1 | Complete C3 local capability gaps across provider/package admission, advanced external MCP attachment, Toolkit/Catalogue composition, bounded Channel fan-out/quiet hours/recovery, AgentCard and the safe AgentAccess certification matrix |
| P9.3 | P9.2 | Build the exact packaged C3 candidate, run the safe-client Computer Use plus ProductControl/UAL matrix, bind evidence to the parity ledger and leave every unavailable or protected outcome honestly unproven |
| P9.4 | P9.3 | Complete C3H compatibility generation and packaged Workbench acceptance for the certified Herdr/safe-agent intersection, including focus, restart resume, update, adversarial path handling and teardown |
| P9.5 | P9.4 | Implement the C4 Enclavis authority adapter, released contracts, OS-held account session, generation-fenced multiplexed RemoteChannel, hosted catalogue/invocation/continuation/artifact streaming and deletion guards |
| P9.6 | P9.5 | Prove C4 against the deployed release-compatible Enclavis environment through public browser sign-in and packaged Computer Use plus ProductControl/UAL, including recovery, isolation, token expiry, sign-out and no local remote-domain mirror |
| P9.7 | P9.6 | Integrate accepted C3/C3H/C4 work to main, publish exact non-C5 status and clean only this delivery lane and its temporary runtime state |

### Shared Connect UI and Journeys 1–12 cutover — 2026-09-21

The user authorized replacing the current minimal Desktop/browser presentation with the recovered
Connect UI and proving all twelve supplied user journeys end to end. The frozen journey source is
`docs/design/connect-mock-journeys-1-12.md`. Its recovered implementation source is the preserved
`feat/connect-web` commit `42d27c0bac5a263134972467b4c723a003647f76`; it is design and presentation
source material, not runtime authority. Current `main` at
`966c1e6ce56e70f36ddd42ce32e3699c534dbdd9` is the product/runtime baseline.

The production UI stores no copied Connections, Catalogue, AgentAccess, Packages, Toolkits,
ChannelDelivery, Enclavis, Workbench, invocation, usage or lifecycle truth. Every visible value and
mutation comes from `connect.control.v1`, an explicit Desktop host capability, or a derived read
model over the existing canonical owner. The recovered `src/data` and scenario flows may guide
wording and visual states, but simulated records, timers and success transitions are excluded from
the production entrypoint. A flow completes only after the canonical owner settles and a fresh
query returns the resulting generation.

Desktop and browser use one React/Vite build. Production assets are compiled and embedded into the
existing authenticated same-origin browser server and the Tauri bundle. Development uses port
5173 through an explicit loopback-only development bridge while retaining ticket exchange,
session binding, request bounds and origin checks; production never accepts a development origin
or remote asset server. Browser host limitations remain truthful. Only Desktop may acquire a
native folder capability, start or restart the daemon, reveal files, launch Herdr or perform other
native host actions.

Journey ownership remains within the existing deep modules:

- Skills are Package contributions and AgentAccess projections. There is no Skills database,
  credential store, runtime or second lifecycle.
- The user-facing **Agent access** view is a projection and command facade over the existing
  Toolkits/Catalogue policy truth. It never exposes Toolkit terminology, stores a parallel matrix
  or copies credentials into an agent.
- Usage is derived from canonical invocation/attempt/settlement records plus explicitly sourced
  provider-limit observations. Provider-reported, Connect-measured and estimated values remain
  distinguishable; an unavailable limit never becomes an invented number.
- Connect lifecycle and diagnostics deepen the existing Desktop host composition and Product
  Control diagnostic projection. Stopping the daemon cannot make the stopped daemon responsible
  for starting itself. Update and rollback continue through the existing reviewed update owners.
- Workbench remains the existing Tauri capability and Herdr composition path. Browser requests
  return `unsupported_host` and never carry raw filesystem paths.

The recovered `Connect.tsx` is 998 lines and cannot enter production unchanged. The cutover splits
it along existing shell, navigation, flow and owner-projection seams so every production source
file satisfies the configured structural guard. The current plain-JavaScript Desktop UI is deleted
from production after the React build supplies the same host actions; no compatibility UI or second
asset pipeline survives.

Implementation uses one sequential writer lane. Codex CLI and Claude Code CLI remain protected:
they may be passively displayed but are never launched, attached, updated, reconfigured or used for
live proof. No unit-test suite or routine slice-review loop is admitted. Build, typecheck,
architecture and package inspection are diagnostics. After implementation, one packaged Computer
Use run plus equivalent ProductControl/UAL assertions exercises Journeys 1–12. A reproduced live
failure triggers one fresh Sol xhigh read-only investigation, the smallest owner repair and an
immediate rerun of that exact journey.

| ID | Dependency | Work |
| --- | --- | --- |
| P10.0 | None | Freeze the recovered UI source and tracked Journeys 1–12 acceptance spec against current `main`; define the shared UI host/control contract, production simulation-deletion boundary, protected-client exclusions and exact browser/Desktop equivalence assertions |
| P10.1 | P10.0 | Shared UI build and host cutover: admit the React/Vite source, split the oversized root component, compile one production asset tree into browser and Tauri, add the loopback-only port-5173 development bridge, and delete the displaced plain-JavaScript production UI/build path |
| P10.2 | P10.1 | Product-projection/UI adapter cutover for Journeys 1–3, 5, 10 and 12: replace simulated Home, model, labelled-account, Connection, agent, approval, Enclavis-account and Workbench state with generation-bound `connect.control.v1` queries/actions and explicit native-host capability results; change no deep-owner lifecycle |
| P10.3a | P10.2 | Connections detail projection: expose exact account/workspace identity, certified setup/authorization fields, health and model/tool detail required by Journeys 2 and 5 through the existing Connections snapshot/query owner; introduce no account registry or copied UI truth |
| P10.3b | P10.3a | Enclavis authority detail projection: expose available account profile metadata and exact active hosted-resource impact for reauthentication/sign-out in Journey 10 through the existing Enclavis authority adapter; retain local operation and store no remote-domain mirror |
| P10.4 | P10.3b | Agent access facade for Journey 7: project and update per-agent/per-Connection access and action policy through existing Toolkits/Catalogue generations while presenting plain Agent access language; preserve mixed selections, approval identity and immediate revocation without a second policy store |
| P10.5a | P10.4 | Packages-owned Skills and Package detail for Journeys 4 and 6 plus project-local Skill discovery in Journey 12: expose canonical revision, contribution, source, desired-state and recovery detail through the existing Package lifecycle without a second Skills store or importer |
| P10.5b | P10.5a | AgentAccess-owned Skill projection detail: expose certified eligible targets, managed-copy state, update/withdrawal outcomes and project scope for the Package revisions selected in P10.5a without copying Package truth or introducing an MCP/UAL Skills fallback |
| P10.6 | P10.5b | Invocation-owned Usage completion for Journey 8: derive one canonical usage projection from invocation settlement and provider-limit observations, support shared time windows, attribution, latency/failure drill-down and redacted CSV/JSON export through the existing control/host boundary |
| P10.7 | P10.6 | Host-composition lifecycle and diagnostics for Journey 9: expose truthful host/daemon health, stop/start/restart, reviewed application update/rollback, recovery diagnostics and redacted export while preserving setup/removal semantics and browser host limitations |
| P10.8 | P10.7 | Assemble one exact ad-hoc website/npm/Tauri candidate and run Journeys 1–12 through packaged Computer Use plus equivalent ProductControl/UAL, including required alternative/failure states, accessibility/reduced-motion review, restart recovery and teardown; repair only witnessed failures at their owning seam and make no C5 claim |

P10 acceptance requires every visible row to be attributable to a current owner projection and
every action to return an owner-settled result. The live record includes a journey-by-journey matrix
with the exact UI action, ProductControl/UAL twin, resulting generation, negative branch and final
cleanup. Journey 11 is a cross-product consistency/accessibility verdict, not another product
feature. A green frontend build, scenario screen or simulated export is never journey acceptance.

P7.0 closes an observed internal live-admission gap: the current host status omits exact build identity and its browser listener always selects a dynamic port. The package must bind its source commit to shipped bytes; a proof launch must verify the running executable against its immutable launch manifest and report the actual PID. The same read-only identity is available through ProductControl and a narrow diagnostic GET on the declared loopback origin. This diagnostic GET is an explicit read-only host exemption, never a second product API or authority. Normal launches retain dynamic-port behavior; a configured proof port fails on collision rather than moving silently. No absolute build path is embedded into distributed binaries, no secret is included in identity, and missing or mismatched binding returns an explicit unavailable/failure outcome. Prove matching Desktop/UAL diagnostics plus stale executable, changed binding and occupied-port denial before treating P7.0 as complete. The already reviewed P7.1 source patch may be retained while this prerequisite is delivered; it grants no prior live acceptance.

C4 remains optional hosted Enclavis scope and cannot block a local-only public release. AgentCard remains approved optional financial capability; unavailable sandbox/account proof blocks that financial claim and is recorded explicitly without suspending unrelated local work. No external blocker or protected-agent restriction is converted into equivalent_proven, and combined local parity cannot be claimed while a required outcome remains open.

### 10.4 Connection breadth through admitted sources and Connect protocols

Connection breadth is the required outcome. Deliver it through Connect-owned protocol adapters, source-admitted inert Package descriptors and the ordinary Connections/Catalogue path. Composio is a pinned source-harvest reference only; its hosted adapter, runtime and release claims are removed from approved scope. No Composio account or hosted call is a release requirement. Reconsider an external breadth adapter only after concrete evidence proves it uniquely necessary and materially simpler for an otherwise unavailable required outcome, followed by an explicit product decision; do not implement one by default.

The current source evidence records Composio commit `711e609a71b23adfd9e53aa0361ff1a4a9668656` with MIT licence metadata and toolkit source locations for HubSpot, Attio and Tavily. These are candidate breadth examples: they are not supported Connect integrations until their source, licence, dependencies, auth requirements and live user outcomes pass the C2 admission and proof gates. The current pinned Executor directory contains no HubSpot, Attio or Tavily preset. TradingView is unverified and is explicitly excluded from the parity ledger, generated candidates, acceptance assertions and product claims until a pinned source proves it.

The source-harvest adapter is internal and implements only `detect`, `readManifest` and `normalizeContributions`. It records the exact source commit or schema revision, source and licence-file digests, source locator, fetched-content digest, transformation version, dependency/SBOM evidence and any rejected scope. It never executes source during import, installs dependencies, copies a foreign registry or creates a second catalogue. A source-derived descriptor becomes an immutable Package revision and emits only an inert `connection_recipe`, a reviewable `trusted_local` `executable_integration` or an exact-version `engine_extension`. Selecting a recipe starts the ordinary `Connections.prepare/apply` lifecycle; Package bytes never authorize or connect themselves. Codex-plugin candidates are not part of the accepted source set until a concrete public repository/commit, licence digest, transformation and rejected-scope record is added and verified; the plan cannot claim Codex-plugin breadth from a product label alone.

Every admitted recipe uses the existing Connections authorization and health lifecycle and Catalogue invocation path. Execution-provider, credential-custody, network-egress, account and pricing provenance remain explicit for the actual protocol provider. Source-harvest attribution never implies a hosted Composio runtime or account dependency.

Each source refresh is a new candidate revision, never an in-place mutation. Schema or source drift, withdrawal, incompatible licensing, incomplete normalization, duplicate identity or missing auth makes only the affected candidate `Setup required`, `Unsupported` or visibly stale. A source repin atomically regenerates descriptors, notices, parity outcomes and evidence expectations. Native and user-authored integrations remain first-class and separately qualified; no marketing count is treated as a shipped capability count.

### 10.4.1 AgentCard financial capability

AgentCard is an optional hosted financial provider, not a source-harvest candidate and not a Connect-owned wallet. Its provider contract is admitted from the explicitly referenced documentation/API surfaces below, with the retrieved contract revision and schema digests captured in the C3 evidence bundle; it is intentionally not a git checkout in `sources/upstream-pins.json`. Connect integrates the user-scoped AgentCard MCP endpoint `https://mcp.agentcard.sh/mcp` through the ordinary `Connections` adapter. The user’s AgentCard connection token is stored and refreshed through Connect’s existing OS credential-store lifecycle; it is never placed in an agent configuration, Package, Channel message, log, diagnostic or SDK result. Organization credentials are never used for a personal purchase surface.

The hosted wallet remains the sole authority for card enrollment, KYC, funding, card issuance, merchant checkout, bank approvals and purchase settlement. Connect never collects or exposes PAN, CVV or bank credentials. The user completes card setup in AgentCard’s hosted wallet; the agent receives only the normalized, user-scoped capabilities returned by `tools/list`, with `buy` and required status/instruction tools admitted through an explicitly enabled Financial Toolkit. Card-management, funding, KYC and purchase operations are high-risk capabilities and are disabled from the Default Toolkit until the user grants them deliberately.

Connect must preserve AgentCard’s conversational purchase contract: relay the user’s turns on the same `conversation_id`, show the machine-readable cart and exact total, confirm only the returned cart hash, preserve `approval_url` pauses, branch on typed `status` and `charge_status`, and reconcile an uncertain confirm through the provider conversation and `order_id` before any retry. AgentCard’s approval and budget layers remain active; Connect may impose stricter local Toolkit rules but may not weaken or replace them. A provider outage, expired token, unavailable approval or uncertain charge is visible and recoverable rather than silently retried.

AgentCard webhooks are optional asynchronous evidence for the hosted adapter and must be verified against the raw request bytes, endpoint-specific secret and timestamp, then deduplicated on event id. A local-only release must not require a public inbound webhook endpoint to make a purchase; synchronous MCP responses plus explicit conversation reconciliation remain the minimum path. If webhook delivery is enabled, it uses the existing hosted/remote ingress seam and never creates a second local financial ledger.

AgentCard contract references: <https://docs.agentcard.sh/tools/mcp>, <https://docs.agentcard.sh/wallet/how-the-wallet-works>, <https://docs.agentcard.sh/purchase/mcp-for-agents>, <https://docs.agentcard.sh/purchase/purchase-api> and <https://docs.agentcard.sh/ship/webhooks>. These hosted references prove integration shape and provider custody only; they do not prove a live purchase or create a source-pinned Package claim.

### 10.5 Conductor and dynamic model context

**Conductor** is the Enclavis product, SDK and public-contract name for bounded capability discovery and composition. It is an optional internal adapter over `Catalogue`, exposed only after ordinary search, describe, invoke and resume are stable. It is not a sixth public module, a second catalogue, a second policy evaluator, a session store or an agent harness. The accepted implementation baseline is the MIT `@opencode-ai/codemode` package at version `1.18.4`, source commit `8bcc24514288140e4a0fdad56cacba287c83e247`. C3 dependency admission pins the exact package/source digest, licence and SBOM and may upgrade only through an explicit source review. That upstream name appears only in provenance, dependency manifests and native-OpenCode compatibility evidence. Connect does not retain the older QuickJS design alongside it.

Before the first public C3 release, every Connect-owned `CodeMode*`, `code-mode-*`, `connect_execute` and `native_codemode` identifier is cut over in the same package to `Conductor*`, `conductor-*`, `conductor.run` and `native_composition` respectively. Because none of those Connect-owned names is an accepted public contract yet, no compatibility alias, duplicate export, second evidence schema or parallel runtime survives. Historical evidence may retain its original immutable field values; new evidence names Conductor and cites the source-pinned dependency separately.

The confined interpreter implements only its declared JavaScript-like subset. It receives no direct network, filesystem, process, environment, import, module, timer, clock, random or credential capability. Connect supplies schema-described callbacks from one admitted `Catalogue` projection. The outer `execute` freezes that projection before evaluating any code. Every admitted child call then re-enters `Catalogue.invoke/resume`, where current connection readiness, authority scope generation, Toolkit generation, source minimum, approval, credential lease and replay rules remain authoritative. Current authority may narrow or deny the frozen set; it can never widen that program with a newly connected or newly granted operation. The package's defaults are deliberately not used: Connect sets explicit total-time, admitted-call, retained-output, nesting and concurrency limits plus the existing per-operation budgets. Each child keeps the ordinary `(parent_invocation_id, ordinal, canonical_input_digest, admitted_projection_digest)` identity, so approval, response loss or restart returns already settled results and never redispatches an ambiguous effect or changes the program's tool universe.

`ConductorProjectionV1` is a disposable, content-digested model-context projection, not a table:

```text
resolved_authority_identity
resolved_authority_scope_ref + generation + digest
nullable toolkit_id + toolkit_generation
authority_revision_set + catalogue_digest
stable_execute_contract_digest
total_visible_operations
bounded_namespace_summary
bounded_selected_descriptors[]
projection_digest
```

The projection compiler is host-neutral. It accepts only one immutable,
JSON-compatible `ResolvedAuthoritySnapshotV1`: an opaque authority identity, scope reference,
generation and digest already resolved by the host. `local_attachment` and `hosted_caller` are
adapter-internal classifications, never public Conductor types. The local adapter resolves the
current Agent Access attachment plus Toolkit through their canonical local owners; the hosted
adapter resolves an authenticated Eve/chat/attached-agent caller and optional hosted grant plus
Workspace/UAL policy through the host's canonical owners. Neither adapter fabricates the other
host's identity, and the projection compiler never resolves Account, Workspace, policy, attachment
or credential state itself.

`ConductorProjectionV1` is derived on demand from one `Catalogue` snapshot after that authority-scope and Toolkit filtering. It contains exact callable paths, descriptions and generated signatures only for a bounded selection; it always makes every operation eligible at admission discoverable and includes no credential, token, local path or hidden/blocked operation. The initial inline budget is at most 2,000 approximate tokens and is configurable downward, never upward without C3 model-context evidence. `search` performs deterministic local discovery over the complete admitted projection and returns only the requested exact signatures with bounded pagination. There is no prompt-time expansion of thousands of schemas and no durable Conductor index; an in-memory index is a rebuildable cache keyed by `projection_digest`.

`conductor.run` persists the exact `projection_digest`, eligible qualified-address/revision set and interpreter limits in the existing parent invocation before Action Program evaluation. Search, describe, child admission and replay use that frozen set for the lifetime of that outer invocation. A current authority recheck may return `policy_changed | catalogue_changed | connection_unavailable` for a member of the frozen set, but neither a fresh source nor a widened grant becomes visible until a later outer run. Restart reconstructs the same projection from the content-bound parent evidence or fails closed; it never substitutes the latest projection. A client claiming native composition must prove equivalent per-program snapshot/replay semantics while Connect still revision-binds every call; otherwise that release receives `conductor.run` rather than `native_composition`.

The agent-facing contract has two certified forms over the same projection:

1. `conductor.run`: clients without certified native composition receive one stable `conductor.run({program})` tool. Its invariant description teaches the confined language, exact-path use, `search`, explicit return, awaiting and bounded parallel composition. The current bounded namespace summary may accompany the tool descriptor, but correctness never depends on that summary being fresh: admission freezes the exact projection and every search/execution in that program resolves only that projection.
2. `native_composition`: a client such as a certified OpenCode release receives the ordinary Connect search/describe/invoke/resume tools and composes them in its own native Code Mode. Connect does not expose `conductor.run` to that leaf, preventing nested interpreters and duplicated context.

A connection, readiness, Toolkit, authority-scope or schema change creates a new projection digest for the next outer program. Connect emits the standard MCP tool-list-changed notification and serves the new descriptor/catalogue to clients that certify dynamic refresh, without altering a program already admitted. Clients that do not certify refresh still retain the stable `conductor.run` recovery path; a stale path, revision or signature fails with `catalogue_changed | policy_changed | connection_unavailable`, never fallback or dispatch. Connect cannot and does not mutate an external agent's native conversation history. For an Enclavis-owned caller, Connect returns only deterministic projection/delta material and its digests; the canonical Gateway prompt compiler alone decides whether to append that delta chronologically or begin a new prompt epoch, and persists the resulting instruction/cache evidence in its existing session owner. Connect owns no prompt epoch or session state.

The model-visible instruction split is fixed:

- invariant execution rules live in the stable `conductor.run` tool description;
- the bounded current namespace/signature summary is derived from `ConductorProjectionV1`;
- exact additional signatures appear only in `search` results; and
- optional Skills may teach higher-level workflows or examples but are never required for discovery, correctness or authorization.

Removal and revocation are enforced immediately by current `Catalogue` resolution even when stale model history still mentions an old tool. No model-visible instruction, cached projection or previously returned signature grants authority.

#### 10.4.1 `@enclavis/connect-sdk` embedding contract

Connect publishes one OS- and CPU-neutral TypeScript SDK, `@enclavis/connect-sdk`, separately from the `enclavis-connect` CLI/daemon/Desktop distribution. It is one additive package, not a C2 authoring kit followed by a different C3 client. C2 first publishes exactly the two paths needed to author and validate executable integrations; C3 adds the root client and Conductor path, reaching exactly four:

```text
C2 @enclavis/connect-sdk/contracts # Package manifest, ExecutableIntegrationProtocolV1 codecs and version negotiation
C2 @enclavis/connect-sdk/testing   # executable-integration conformance kit; no product fake
C3 @enclavis/connect-sdk           # createConnectClient and public result/error types
C3 @enclavis/connect-sdk/conductor # authority-free in-process Conductor runtime
```

`ExecutableIntegrationProtocolV1` is the sole public authoring contract. It defines the dependency-closed manifest plus the exact discovery, authorization-assistance, credential-lease request/response, health, delivery, bounded result/error and compatibility-negotiation envelopes. Lease material travels only in its typed, bounded delivery envelopes; the private host cannot extend the protocol with undocumented messages. `testing` drives an author's prebuilt bundle against those exact codecs and supplies no fake Connect owner. `PackageExecutionHostV1` remains private implementation: Packages owns revision, trust grant and host lifecycle; one internal Connections adapter owns registration, credential leases, health and delivery over the public protocol; Catalogue remains generic and never imports Packages or the private host.

The credential-lease codec is closed. `CredentialLeaseRequestV1` contains exactly `protocol_version`, `host_session_id`, `child_process_identity_digest`, `invocation_id`, `package_revision_digest`, `trust_grant_digest`, `connection_id`, `connection_generation`, an ordered non-empty `requested_field_names`, one bounded `purpose`, a unique `request_nonce` and `requested_ttl_ms`. Connections accepts it only when the current invocation, supervised child identity, exact Package revision/grant, ready connection generation and approved credential-field subset all match. `CredentialLeaseGrantV1` contains exactly the canonical request digest, a unique `lease_id`, the same host session/invocation/connection bindings, the exact requested field-name/value pairs, `issued_at`, `expires_at` and `max_reads = 1`. It is delivered only to that supervised child over the existing authenticated host channel, is consumed once and is never persisted. `CredentialLeaseDenialV1` contains only the request digest and one closed safe code: `stale_generation | undeclared_field | grant_mismatch | child_mismatch | replayed | expired | connection_not_ready | policy_denied`. Diagnostics, logs, invocation evidence and public errors may record envelope digests, field names, bindings, timing and the denial code, but never field values. A repeated nonce/lease, expired envelope, broader field request or changed generation fails closed before any secret value is resolved.

From C3, `createConnectClient({transport})` negotiates compatibility once and exposes exactly one
lazy `control()` accessor implementing `connect.control.v1`: `discover`, `describe`, `query`,
`validate`, `prepare`, `commit`, `inspect`, `resume`, `cancel`, `retry` and `present`. It exports
owner-qualified action/result types but no owner-shaped remote facet and no direct
`connections()`, `catalogue()`, `toolkits()`, `agentAccess()`, `packages()`, `invocations` or
`artifacts` path. Domain ownership remains visible in action descriptors and results; transport
clients cannot bypass Product Control to reach it. The client never creates an in-process
credential store, OAuth owner, policy database, catalogue, invocation ledger, Package lifecycle,
agent installer, ProductState store, surface authority or artifact repository.

From C3, the `conductor` export is the only in-process execution implementation. It contains the confined
interpreter, `ResolvedAuthoritySnapshotV1`, `ConductorProjectionV1`, deterministic projection
codec/compiler and one host-callback contract for current-authority recheck, parent-invocation
evidence, search, describe, invoke and resume. The host supplies the resolved snapshot and callbacks
from its canonical owners. Conductor owns no durable fact and receives no ambient network,
filesystem, process, environment, clock, randomness or credential capability.

The SDK never silently starts `connectd`, chooses a port, reads environment variables, opens OAuth,
performs secret entry, runs migrations or owns background work. Every transport session first fetches
and validates one immutable `ConnectCompatibilityManifestV1` body containing the release identifier
and digest, contract epoch and digest, Conductor and callback ABI digests, capability set and
supported runtime matrix. The SDK release embeds the expected digest of those canonical body bytes;
the authority returns the body and its external digest, and both must match before use. Beta
compatibility is an exact paired release, not semver guessing or fallback: no authorization,
mutation or external side effect may begin before agreement.
An application that wants the complete local product explicitly starts the exact signed `connectd`
artifact bound by that manifest, then uses `ConnectClient`. A polyglot host uses the same versioned
HTTP/MCP contracts; generated language clients may be added from those contracts without another
implementation. Independent "matching release" or compatibility identities are forbidden.

The SDK public interface contains only JSON-compatible domain types, explicit transport injection, abort/deadline support, stable typed errors, capability/version negotiation and host-supplied diagnostics. It exposes no React, Tauri, Effect, SQLite, credential-provider, daemon-internal or `internal/*` type. Its package metadata has no macOS/Apple-Silicon restriction and carries no daemon binary, UI, database migration or fixed-port assumption. Each export declares and proves its exact runtime matrix; an unproved browser, Node version, operating system or architecture remains unsupported rather than inferred.

The packed-SDK release proof installs only the tarball into three isolated consumers: a Product
Control client using a real packaged `connectd`, a local adapter host and a hosted adapter host
with no daemon/local-owner imports. It proves an unused client creates no state or process, sentinel
credentials never cross the SDK result/error/log surface, approval and restart resume the same
canonical invocation, and an incompatible manifest fails before authorization or mutation. Given
the same resolved admitted descriptors, interpreter limits and deterministic callback transcript,
the two adapter fixtures produce byte-identical projection/program semantics. Their authority
identity, generations, admission receipts and evidence remain host-specific and are compared
separately, never normalized into fake equality. Scans reject an OS/CPU package restriction, hidden
singleton, ambient configuration, internal import, copied owner, second interpreter, public
`local_attachment | hosted_caller` type or framework-specific type.

### 10.6 Artifacts and MCP Apps

Tool results may create immutable artifact versions through the one local artifact owner. Agents receive typed artifact metadata and an authenticated localhost URL, never a filesystem path or daemon credential. Create, show, update/rename and delete operate on one versioned lineage; the same immutable version/digest is returned on replay.

MCP App resources are stored as artifacts and opened only in a dedicated sandboxed webview origin with a deny-by-default CSP. The app receives no Node/Tauri bridge, OS filesystem, ambient network, cookies, local storage or Connect bearer. Its narrow message bridge can read its declared artifact bundle and invoke only the parent invocation's already-authorized tool continuations. Closing the view grants no durable authority. A malformed bundle, digest mismatch, undeclared external resource or bridge request outside the parent scope fails visibly.

Desktop exposes the same owner through an Artifact browser: list/search current lineages, inspect provenance and immutable version history, reopen/download a verified version, render supported MCP Apps in the sandbox, rename by creating a new version and delete by inserting the ordinary tombstone. The UI owns no artifact cache or alternate delete state. Reopen rehashes bytes; a missing/corrupt object fails visibly instead of rendering stale UI data.

## 11. Agent Access

### 11.1 One stable agent configuration

Each supported agent receives exactly:

- one Connect model provider/base URL;
- one configured Connect MCP resource: the Default Toolkit alias or one named Toolkit endpoint after C3;
- a command helper or launcher path; and
- no upstream or Enclavis credential.

Adding a provider, MCP server or Enclavis account does not rewrite agent config.

### 11.2 Trusted acquisition and ownership

Acquisition support is certified independently from attachment. Every exact agent/platform/version leaf is `connect_managed_install | vendor_managed_acquisition | attach_only | unavailable`, with the reason visible. A `connect_managed_install` leaf pins the official immutable source, archive and installed-executable digests, publisher/code-signing/notarization identity where available, licence/provenance, installation format, canonical Connect-owned target, expanded-size/file-count/executable limits, inspection, activation, rollback, uninstall, optional native-sign-in behavior, resulting attachment plan including Toolkit, and real model/MCP canaries. It requires deterministic inspection, safe activation and exact uninstall ownership. A `vendor_managed_acquisition` leaf instead pins the exact official installer, store, licence or sign-in journey plus the expected external executable identity and deterministic detection/verification/attachment continuation; it never claims Connect ownership or removal authority. A distributable leaf that satisfies neither contract remains `attach_only` or `unavailable`. Connect never runs a shell string, `curl | sh`, mutable branch, unpinned package-manager head or executable selected from ambient PATH.

For `vendor_managed_acquisition`, `AgentAccess.prepare(install_agent)` binds the exact official journey, expected external executable identity and desired attachment transition. `apply` records a pending acquisition-and-attachment transition in the existing `attachments` generation, launches that exact vendor journey and returns one continuation. Resume re-detects and verifies the vendor-owned binary, then completes the same attachment generation and real canaries. It creates no `agent_installations` row, ownership marker or Connect uninstall authority. `uninstall_agent` rejects it. A vendor-managed update is another explicit, content-bound vendor journey whose plan has the current attachment generation as its precondition and creates exactly one new staged attachment generation before launch. Every retry, sign-in return and detection continuation remains inside that staged generation until it activates or settles truthfully failed; it is never a Connect-owned binary update or background action.

For `connect_managed_install`, `AgentAccess.prepare(install_agent | update_agent)` downloads into a private bounded staging directory, verifies before execution, and shows the complete source/version/publisher/permissions/removal plan. `apply` records one installation generation before the first external effect, invokes an approved installer through structured argv or atomically activates a verified app/binary, then independently re-resolves and verifies the installed executable. Only a Connect-created exact receipt plus ownership marker is Connect-owned; desired bytes alone never prove ownership. A detected pre-existing installation remains user-owned and `uninstall_agent` cannot remove it.

Installation and attachment are separate durable facts under the same deep module. An installed binary can remain after detach; an attachment can target a pre-existing binary. For one-click **Install agent**, `desired_attachment = attached` continues into the ordinary attachment generation only after installation verification. If attachment/canary fails, Connect rolls back its managed config and removes the new binary only when the certified receipt proves exact safe removal and no user data would be lost; otherwise it reports `installed_unattached` and offers the same-generation recover or explicit uninstall. It never fabricates cross-filesystem atomicity.

`uninstall_agent` fails while any active attachment references the installation unless the one content-bound uninstall plan explicitly includes every required detach and its exact rollback/removal effects; the UI never coordinates a hidden detach-then-uninstall sequence. Partial settlement stays truthful: attachments may be detached while binary removal remains `recovery_required`. If installation or attachment needs an official native sign-in, `apply` returns `native_sign_in_required` as a continuation of the same accepted operation. Resuming it re-inspects the documented vendor-owned completion state and continues the same plan; it never creates a second approval, reads the vendor credential or treats sign-in as a Connections credential.

After crash or response loss, inspection yields only `not_applied`, `installed_exact(installation_identity, executable_identity, ownership_marker, receipt)` or `conflict(observed_identity)`. Only `installed_exact` may be adopted. `not_applied` may retry an idempotent certified activation; ambiguous installer effects become `recovery_required` until exact inspection proves completion or rollback. `repair_agent_installation` restores the same pinned version. `update_agent` stages and verifies a new installation generation before activation, retains the old Connect-owned rollback identity until the new version and optional attachment canaries settle, and never runs without a new content-bound owner approval. There are no automatic or silent upgrades. A foreign replacement or changed signature is never adopted or deleted automatically.

Connect model-provider credentials remain upstream of every agent through the fixed localhost model endpoint. An adapter may initiate an official system-browser/device sign-in only when the executable itself requires a separate product entitlement or control identity. That native credential remains in the agent/vendor's own official store, is never imported into Connect or projected to another agent, and cannot be mislabeled as model-provider authorization.

### 11.3 Safe mutation

For every agent/version, the adapter manifest pins:

- executable/bundle identity;
- acquisition capability (`connect_managed_install | vendor_managed_acquisition | attach_only | unavailable`) and its exact Connect-managed source/removal contract or vendor-owned journey/detection contract;
- official global and project config paths;
- precedence rules;
- model protocol;
- MCP protocol;
- safe credential mechanism;
- mutation method;
- managed keys;
- rollback method; and
- real-binary canaries.

Native Agent Skills is an independent version-certified capability on the same adapter manifest. A `NativeSkillsLeafV1` pins:

- accepted Agent Skills format and frontmatter subset;
- exact global discovery path and precedence;
- whether a shared `~/.agents/skills` path is authoritative or a native path is required;
- symlink support or required content-addressed materialization;
- supporting-file and executable-helper behavior;
- reload/new-session requirements;
- exact native command or model-visible proof that the Skill was discovered and invoked; and
- uninstall/restart behavior.

Unknown or unproved versions remain attachable for their separately certified model/tool capabilities but receive no Skills projection or Skills badge. There is no generic prompt injection, MCP tool or UAL resolver fallback. One canonical Package revision is projected through the adapter into the native path only after this leaf passes.

Each model/tool-capable leaf also pins one `AttachmentCredentialLeafV1`: exact native delivery mode, managed target and permissions, refresh/cache behavior, removal behavior, direct-launch proof, daemon-restart behavior and revocation result. `environment_only` is not a completed native-launch leaf. Unknown, drifted or partial leaves remain visible but cannot claim native Connect routing.

For a C3H-certified leaf the same static manifest pins the active installation locator, executable/bundle identity and verification/code-signing digest plus `HerdrIntegrationLeafV1`: exact Herdr binary/version/control protocol, atomic or idempotently reconcilable open/focus behavior, canonical kind-to-installation resolution, cwd/argv preservation and native-resume support using the same `AttachmentCredentialLeafV1`. Unknown, drifted or partial leaves remain ordinary attached agents and are never Workbench-compatible by inference.

The adapter reads only documented sources, redacts unrelated values and plans exact managed-key changes. It prefers an official idempotent CLI. Otherwise it uses a comment-preserving format editor, content-compares the source, writes beside the target with restrictive permissions and atomically renames.

Unknown versions remain visible but unsupported. There is no generic fallback writer.

### 11.4 One attachment lifecycle

Every supported agent uses the same transition:

1. detect the binary/version and effective configuration sources;
2. snapshot and digest the exact source generation;
3. prepare a redacted, content-bound plan showing only Connect-owned changes: C1/C2 select the stable Default MCP alias plus `NoToolkitPolicyContextV1` without resolving or persisting a Toolkit id; from C3 the same step resolves the selected Toolkit id (Default when omitted) and freezes `ToolkitPolicyContextV1`;
4. after owner approval, stage a new attachment generation and apply only the managed fragment;
5. run one real model canary and one real MCP canary through `connectd`;
6. activate the generation only when both canaries pass; otherwise revoke it and roll back the exact managed fragment; and
7. on detach, revoke the attachment generation and remove only the managed fragment.

`repair` is the same owner-approved transition against a drifted source generation or changed Toolkit selection. The stable Toolkit path means updating Toolkit rules never rewrites agent config. Repair is never an automatic rewrite. The adapter supplies format/version knowledge; `AgentAccess` owns the transition, state and outcome.

The `attachments` row records the staged transition, source digest, attachment generation and downstream-credential verifier/delivery intent before configuration changes. After restart, `AgentAccess` resumes verification or revokes the staged generation, invalidates its credential and rolls back the exact managed fragment; it never guesses that attachment succeeded.

### 11.5 Delivery sequence

The first slice certifies Codex and Claude Code attachment because they exercise the OpenAI Responses and Anthropic Messages dialects. Pi and OpenCode follow. Hermes and OpenClaw complete the original six-client base. Grok, Kimi Code, Kilo Code, Cursor CLI and Droid complete the ten starter coding-agent target while OpenClaw remains an additional general-agent client. C3 certifies one acquisition outcome for every starter macOS leaf: Connect-managed verified installation when the official distribution meets §11.2, or a Connect-launched official vendor journey followed by automatic detection, verification and attachment when entitlement or installer ownership must remain with the vendor. Attach-only is a temporary development status or an explicit unsupported-platform outcome, not the completed claim for an officially distributable starter agent.

Skills certification follows the same delivery order but is not inferred from attachment certification. Current primary sources establish native `SKILL.md` behavior for Codex, Claude Code, Pi, OpenCode, Hermes, Grok, Kimi Code, Kilo Code and Droid. Cursor CLI remains unclaimed until the exact shipped version proves native Skills discovery rather than only rules/MCP support. A future source change updates the matrix; it never activates the forbidden fallback runtime.

The base C1-C3 release never claims native session control, resume, filesystem mediation or Workspace containment for these attached agents. C3H may separately claim a convenient Herdr-owned pane and native-resume journey only for exact version-certified leaves that pass C3H-LIVE. `AgentAccess` still owns attachment and credential-generation validity; it does not absorb Herdr session state.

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

Clavis exposes one versioned remote-authority contract for the hosted Connections/Catalogue/AgentAccess facts it actually supplies. `Packages` remains local authority in this plan and is never mirrored from Clavis. A compatibility matrix binds public release, remote contract version and minimum Clavis release.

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
│   ├── connect/          # the public local product package and CLI
│   │   └── src/
│   │       ├── connections/
│   │       ├── catalogue/
│   │       ├── packages/
│   │       ├── agent-access/
│   │       └── internal/
│   │           ├── adapters/     # protocol, agent, local and Enclavis adapters
│   │           ├── composition/  # sole construction/start/stop path
│   │           ├── credentials/  # one local namespace and durable OAuth
│   │           └── projection/   # read-only Desktop/CLI product view
│   └── connect-sdk/      # the sole public portable SDK source package
│       └── src/
│           ├── contracts/        # C2 public codecs and version negotiation
│           ├── testing/          # C2 author conformance kit
│           ├── client/           # C3 root client
│           └── conductor/        # C3 authority-free runtime/compiler
├── fixtures/
│   ├── protocols/
│   ├── agents/
│   ├── packages/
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

The public JavaScript distribution contains two packages with different jobs. `enclavis-connect`
owns only the CLI plus packaged `connectd` lifecycle and may remain platform-specific while the
local product is in Developer Preview. Its historical public client exports, types, tests and docs
are deleted in the same C3 cutover; no wrapper, alias or forwarding compatibility package survives.
`@enclavis/connect-sdk` is the separately packed OS/CPU-neutral package defined in section 10.4.1:
its C2 `contracts`/`testing` paths are the sole executable-integration authoring seam, and its C3
root client becomes the sole embedding seam.

One acyclic source graph begins at C2 and is completed additively at C3:

```text
@enclavis/connect-sdk/contracts ──> @enclavis/connect-sdk/testing
@enclavis/connect-sdk/contracts ──> C3 root client + @enclavis/connect-sdk/conductor
@enclavis/connect-sdk/conductor ──> Connect local adapter + Enclavis hosted adapter
@enclavis/connect-sdk root client ──> enclavis-connect CLI lifecycle client + external hosts
```

`packages/connect-sdk/src` is the physical and sole source of public contract codecs, test-kit
code, root client and the Conductor interpreter/compiler. `packages/connect` imports those workspace
SDK exports and implements or adapts them, while the SDK never imports a Connect product
implementation. `packages/connect/src/contracts`, `packages/connect/src/conductor`, copied
projection compilers, generated compatibility twins and reverse internal imports are forbidden.
CI import/export guards reject SDK imports from `enclavis-connect/internal/*`, public imports of
removed npm-client paths and any second source definition.

The final SDK export map exposes only root client, `contracts`, `conductor` and `testing`; C2 exposes only `contracts` and `testing`. From C3, `ConnectClient` supplies only the `connect.control.v1` remote client and owner-qualified action/result types without exporting local owner implementations or direct owner facets. Protocol, Package-import and agent adapters remain internal. Executable integrations implement only the public protocol and are launched by Connect's private host; no general in-process JavaScript extension interface is exported. This supplies portable capability without creating a parallel plugin platform or a second control path.

`@enclavis/connect-sdk/conductor` is the lawful second-host seam, not a sixth product module or
plugin runtime. Its closed export contains the exact source-pinned confined interpreter,
`ResolvedAuthoritySnapshotV1`, `ConductorProjectionV1` codec/compiler and one host-callback contract
for current-authority recheck, parent-invocation evidence, search, describe, invoke and resume. It
imports no SQLite, credential, connection, attachment, Toolkit, daemon, Desktop, Account,
Workspace, policy, UAL or Audit implementation. Adapter-internal caller kinds never cross this
boundary. A host supplies the snapshot and callbacks from its canonical owners and receives
deterministic projection/execution results; the export owns no durable fact. The one
`ConnectCompatibilityManifestV1` binds the exact release, contracts, code, schema, dependency,
capability, runtime-matrix and callback-contract digests. An unexported internal import, copied
source or host reimplementation cannot satisfy C3.

The implementation language is TypeScript. The Desktop shell is Tauri and the browser host is served by the same `connectd` process. Both hosts consume the exact same built UI source and the same daemon-owned SQLite state; neither host constructs a product graph or becomes a second daemon.

The selected C0 sidecar path is a Node 24.19.0 SEA built from the official darwin-arm64 distribution, whose archive and LICENSE bytes are pinned and verified in `sources/runtime-pins.json`. The signed macOS app runs its Node sidecar JIT-less with no JIT entitlement; C3 Conductor is ordinary packaged TypeScript and introduces no QuickJS/WebAssembly runtime or second executable. It bundles SQLite and the credential adapter, requires no system runtime, and is staged once in Tauri's external-binary slot and once in a versioned Connect-owned application-data runtime location for npm lifecycle installation. The preview release command builds one daemon payload, builds the shared UI once, creates an ad-hoc signed `.app` and `.dmg`, then copies the exact final sidecar bytes into the npm tarball. No second daemon packaging path survives.

C0 ships `enclavis-connect-<version>.tgz` and `Enclavis-Connect-<version>-macos-arm64.dmg` as local developer-preview artifacts. The release inventory records `Developer Preview — not notarized`, `ad-hoc`, `not_run` notarization, exact artifact hashes, the daemon sidecar digest and shared UI digest. Developer ID signing, notarization, stapling and warning-free public Gatekeeper distribution are deferred to the repeatable C5 release gate. Intel and other operating systems remain explicit post-beta gaps.

The Tauri host is intentionally thin and idle-efficient. It has no tray, updater, telemetry, watcher, background window, framework runtime or unnecessary plugin. Its stable release profile is `codegen-units = 1`, `lto = true`, `opt-level = "s"`, `panic = "abort"`, `strip = true`, with unused commands removed. The exact shared UI is dependency-free and copied as files into both the npm UI payload and Tauri frontend; the five files are `index.html`, `app.js`, `render.js`, `styles.css` and `refresh-controller.js`, with one content digest and no duplicate UI authority.

The shared UI refresh is change-aware at the host seam: one immediate refresh, no overlapping request, no timer while hidden or unfocused, immediate refresh on visibility/focus, then a visible-and-active-only 15-second interval with bounded 60-second failure backoff. The deterministic guard and C0-LIVE evidence must prove hidden and backgrounded polling stops, one foreground refresh occurs and state remains correct for the real Chrome observer and installed Tauri host. This follows the Tauri size guidance and Apple's timer/App Nap guidance: use a small release, avoid periodic work when idle, and do not rely on App Nap to hide work.

The C0 artifact inventory and live proof record exact `.app`, `.dmg`, Tauri executable, daemon sidecar and shared-UI byte sizes. The installed release artifact is measured over a five-second quiescent window across the Tauri parent, every newly owned WebKit child process and `connectd`, recording process count, RSS/footprint, CPU sample/wakeups where available, network connections and file activity. A versioned `docs/live-proof/resource-profile-v*.json` is hashed into the release inventory and artifact set; validation resolves that exact digest so historical evidence retains its measured contract while a newly measured platform baseline may use a new immutable profile. Its ceilings are variance-based headroom over the observed clean baseline, and any available measurement violation fails C0-LIVE.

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

Every Product-Control-bearing milestone bundle also contains one `ProductControlParityEvidenceV1` bound to that same `artifact_set_sha256`, release commit and installed daemon/UI/CLI/SDK hashes. It records the canonical registry and descriptor digests, action/canonicalizer versions, `DraftPersistenceSchemaV1` and ProductState schema/migration digests, and a generated `SemanticInteractionInventoryV1` covering every shipped Desktop, browser, CLI, public test-client, SDK and attached-agent interaction applicable at that milestone. Each inventory row names exactly one action/version/effect class or a reviewed exemption with owner and expiry; every shipped control and keyboard/context-menu equivalent must be covered. A runtime dispatch trace and static import/route scan jointly prove that every public query, validation, command, continuation and presentation request entered the one Product Control dispatcher and that no client or product projection called a deep owner directly. A client not yet shipped is recorded as phase-inapplicable with its closing milestone, never silently omitted. C1 closes the first attached-agent row; C3 regenerates and reruns the complete final client/action inventory. Partial-client, predecessor-artifact or hand-authored coverage cannot satisfy the schema.

Parallel lanes may merge after their own merge-safety gates, but they do not independently complete a milestone. Milestone acceptance runs once against the integrated release-candidate commit. A failed live journey reopens the owning lane and the entire journey reruns from a fresh environment after repair; a partial rerun cannot turn the milestone green.

### C0 — Repository and contract spine

Artifacts:

- public repository and MIT licence;
- `CONTEXT.md` defining Connection, Resource Address, Attachment, Managed Fragment, Generation, Authority and Artifact;
- `packages/connect`, Desktop and daemon skeletons;
- the original three C0 module interfaces and canonical JSON fixtures; the additive `Packages` interface is introduced at C2 without rewriting C0 evidence;
- the versioned live proof schemas, redaction rules and `docs/live-proof/` validator;
- the one internal composition path and read-only product-projection fixture fed only through Product Control owner queries;
- the `connect.control.v1` envelope, one owner-contributed action registry, fixed query/command/presentation effect classes, one post-authentication dispatcher, the `ProductState` contract plus its C0 `product_state_generations` migration, and semantic-interaction parity fixtures for the first host controls;
- authority-qualified resource identities;
- source-generated `ParityOutcomeLedgerV1` covering the accepted CLIProxyAPI and Executor pins with every source leaf reconciled to one user outcome, owner, phase, deletion list and live assertion;
- source-generated `PackageSourceCandidateManifestV1` for static Package browsing and explicit-user dynamic-source admission, separate from parity truth;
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

The C0 contract also freezes the `connect.control.v1` namespace, descriptor/effect classes, action identity/version, canonicalizer version, complete ticket binding, caller/delegation scope, typed decision/continuation envelopes, explicit surface-session target/grant and the rule that every meaningful C0 interaction maps to exactly one registered action or reviewed exemption. C0 also introduces the append-only `ProductState` generation contract and its migration. C0-LIVE exercises discovery, description, owner queries, side-effect-free validation, an explicitly targeted presentation intent and durable draft/view restore through the installed browser, CLI, Desktop and production acceptance client. It proves default-deny draft persistence by rejecting sentinel API-key, OAuth-token, password, PAN/CVV, raw-clipboard and uploaded-byte fields before SQLite. The attached-agent and public-SDK inventory rows are explicitly phase-inapplicable until C1 and C3 respectively; C1-LIVE adds the first effectful domain command and attached-agent grant.

### C1 — First useful local vertical

Artifacts:

- SQLite migration chain and OS credential adapter;
- the one durable Connections-owned OAuth lifecycle for the first OpenAI/Codex and Anthropic/Claude account paths, including restart-safe authorization, refresh, reauthorization and disconnect without a shared token-file subsystem;
- the `agent_installations` aggregate, shared trusted-acquisition state machine and at least one exact `connect_managed_install` leaf proved against its official distribution;
- local model targets, model catalogue and `model_route_generations` covering direct, round-robin, weighted round-robin and fill-first strategies, bounded affinity with expiry, quota/cooldown eligibility and bounded pre-output retry;
- OpenAI/Codex, Anthropic/Claude and Custom provider cards over the one Connections lifecycle, with account-labelled targets, discovered models, readiness, reauthorization and disconnect;
- `ModelClientCapabilityMatrixV1` for the exact downstream protocols required by the two first certified clients;
- outbound MCP connection and tool catalogue;
- local model/MCP endpoints, one downstream attachment-credential authenticator and the certified native credential helper/store/file effects for the first two agents;
- one read-only product projection fed only by Product Control owner queries for the Connections, Catalogue and Agent Access UI;
- Product-Control-backed Add models, Connect apps & data and Attach agents actions through the shared post-authenticated dispatcher;
- one shared attachment transition used by both first agent adapters;
- Codex and Claude Code adapters; and
- disconnect, restart and response-loss recovery.

The model-routing correction is part of C1, not a successor subsystem. Deepen the existing owners in this dependency order:

1. remove the same-endpoint uniqueness constraint so several labelled account targets can coexist without hiding or merging them;
2. make `Connections` own immutable route policy plus target health, quota and cooldown eligibility;
3. make `Catalogue` reserve the exact target and record bounded physical attempts under the one canonical model invocation before dispatch;
4. reduce the agent-facing model endpoint to attachment authentication, certified wire translation and streaming only;
5. expose provider cards and discovered models as projections over those same Connections facts; and
6. in the same cutover delete the direct-only strategy rejection, `directRouteTarget`, single-serving-connection selection, endpoint-owned retry/settlement and tests or fixtures that preserve those paths.

No scheduler daemon, mutable route cursor, provider-profile database, proxy account pool or second attempt ledger may be introduced. Route fairness derives from durable accepted-invocation facts already owned by the canonical invocation path.

The native credential correction is part of C1, not a successor subsystem. Implement it in this dependency order before any further C1 acceptance claim:

1. deepen the existing attachment generation and row with the downstream verifier, delivery mode and managed-effect identity; add no credential table, process owner or second lifecycle;
2. change the one endpoint authenticator to resolve that verifier to the current active attachment generation and recheck its current policy context on every request;
3. replace the adapter's global token/launch-environment contract with `AttachmentCredentialLeafV1` planning, application, inspection and removal through the existing managed-fragment transition;
4. migrate Codex and Claude Code first through their documented command-backed native credential seams, then migrate each remaining certified adapter through its exact native helper, secure-store or restrictive managed-file leaf;
5. prove direct native start, daemon restart, credential rotation, repair and detach for each migrated leaf; a canary uses the staged credential through the same native path that production uses, not a private launcher path;
6. in that same cutover delete the old global token environment, launch-environment translation, process-grant registry, `connect run <agent>` path, Workbench dispatcher, PATH-shim experiments, their public types/exports/commands and tests that encode the displaced design. Add negative source/import/CLI guards so none can return as a fallback. Herdr start/resume compatibility is deliberately absent from C1 and is proved only by C3H against an accepted C3 attachment.

The cutover is complete only when the repository has one attachment credential lifecycle and every release-claimed adapter has a live-proved native delivery leaf. A partially migrated build may exist only inside the owner worktree; it is not a releasable compatibility mode, and `environment_only` never satisfies C1-LIVE.

Production-live acceptance (`C1-LIVE`):

Install the C1 release-candidate artifacts in a new clean environment with no Connect-owned agent installation. Through Desktop—not seeded state or internal calls—complete one real OpenAI/Codex account authorization, one real Anthropic/Claude account authorization and one Custom endpoint flow. Prove each provider card discovers its real models, shows the correct account label and readiness, survives restart/refresh, and disconnects without affecting the others. Connect two real accounts/endpoints at the same normalized endpoint that expose the same exact model plus one real MCP server. Prove both account-labelled targets remain visible and create caller-visible direct and pooled routes. Run one deterministic bounded route matrix: each direct route reaches its exact labelled account; round-robin produces one exact finite sequence that continues correctly after daemon restart; weighted round-robin with a small `2:1` configuration produces its specified durable cycle; fill-first stays on the preferred account until a real or deterministic provider-derived quota/cooldown signal makes it ineligible, then selects the next account; bounded affinity remains on its eligible target, moves truthfully when that target becomes ineligible, a short configured affinity TTL expires into the specified base-strategy selection, and cooldown expiry makes the target eligible again under the configured rule. Every physical attempt must show its exact target generation, eligibility reason, output-start state and provider-reported usage/billing provenance without exposing credentials. Force one pre-output retryable target failure and prove bounded failover. For a route with maximum physical-attempt budget `N`, configure at least one additional eligible failing target beyond the budget, cause exactly `N` dispatched attempts to fail before output, and prove terminal exhaustion occurs without reserving or calling the otherwise eligible `N + 1` target. Force a failure after output begins and prove Connect does not restart the call. Add a semantically different model with the same display label and prove it remains separately authority-qualified rather than hidden or pooled. Select one exact `connect_managed_install` first agent, preview its immutable source/version/publisher/digest/footprint/target/sign-in/removal facts, install it, verify it and continue the same approved operation into attachment and real model/MCP canaries. If that certified leaf requires native product sign-in, prove `native_sign_in_required` resumes the same operation after the official vendor-owned flow without a second approval or Connect credential copy; otherwise prove no native sign-in is requested. Detect and attach the other real supported Codex or Claude Code binary as a pre-existing user-owned installation through the same `AgentAccess` owner. In each native agent, explicitly select the route, perform one visible model exchange and invoke one harmless tool, then add a second real MCP source through Desktop and show that both agents can use it without either agent configuration being rewritten.

The same C1 journey must exercise all three `connect.control.v1` effect classes. Desktop, the shared browser UI, the packaged CLI, the public test client and one authenticated attached agent perform the same harmless `owner.query` and protected `owner.command`; they must use the same descriptor/version, canonical input, deep owner, effect manifest and result schema, with authority differences expressed only as policy outcomes. Run the same draft through `validate` from every client and prove it creates no owner plan, ticket, approval, persisted draft or external effect. Prepare a write, change its bound input, actor/attachment, action/canonicalizer/provider version, connection or policy generation and prove `commit(ticket)` fails closed before any source effect. Exercise `allow`, `require_approval` and `deny`; prove approval/resume returns a newly bound ready ticket but causes no source effect until `commit`; attempt concurrent commit from several production clients, drop the response after the external effect, restart `connectd`, and prove exactly one owner effect plus the same invocation/result or continuation. Exercise OAuth/browser return and permission denial, then select a materially different account/scope and prove `reprepare_required | reconfirmation_required` prevents reuse of the original approval.

Begin with the attached agent's default read-only `ProductControlGrantV1` and prove protected owner commands, grant-management and presentation are absent and rejected. Through a local-user Product Control action, approve an exact command/action/resource scope for that attachment; prove a wider action, self-widening attempt and changed attachment generation fail. Approve **Full Connect control**, prove it expands to the exact current delegable registry digest rather than a future wildcard, and prove OAuth/OS/user-presence ceremonies still pause for the user. Separately consent from a target Desktop/browser surface to a bounded presentation grant for the packaged CLI and then for the attached agent; list only explicitly user-shareable targets, select an exact surface session/generation and invoke activation, focus, semantic reveal and validation presentation. Prove only the target's local-user `presentation.share_surface` can mint the grant, and prove revocation, expiry, caller disconnect, surface close/replacement, daemon restart and attachment-generation change invalidate it; an implicit current window, copied broader-user target, stale generation, raw selector/coordinate/event stream, arbitrary URL/path/script/command and unrestricted clipboard request all fail.

Persist a selected view/resource, filters, sorting, meaningful expansion, semantic reading anchor and versioned action draft through one `ProductState` command per semantic change; the surfaces render the resulting projection without a second presentation mutation. Terminate and restart the daemon and both surfaces, then prove Desktop and browser restore the same state generation and revalidate the draft without preparing or committing it. Attempt to persist every forbidden secret-bearing field class and prove rejection before SQLite. The artifact-bound `ProductControlParityEvidenceV1` must cover all five C1 clients, the registry, ProductState migration and direct-bypass instrumentation; presentation produces no business mutation or ledger entry.

Close/reopen Desktop, restart the daemon and reboot the user session. The UI, CLI and both native agents must still agree on the available model/tools without a Connect launcher or newly injected process environment. Rotate one attachment credential and prove the old value is rejected while the native agent resolves the replacement. Detach one agent through Desktop and prove its Connect-owned configuration, native credential effect and verifier are removed without altering unrelated settings or the other agent.

The same live slice terminates `connectd` after an approved managed fragment is atomically installed but before its canaries or activation complete. After restart, `AgentAccess` must deterministically either finish both real-binary canaries and activate the same staged generation, or revoke that generation and roll back the exact managed fragment. It must not issue a second generation, report a partially verified attachment as active or change unrelated agent configuration.

It also terminates `connectd` after native binary activation but before the installation receipt settles. Restart adopts only an exact publisher/digest/ownership-marker match or enters visible same-generation recovery. Attempt `uninstall_agent` while the installation still has an active attachment and prove it fails unless the preview explicitly contains the complete detach set; no UI-coordinated hidden sequence qualifies. Detach leaves the verified Connect-owned binary installed. Tamper followed by `repair_agent_installation` restores only the same pinned version. A newer release causes no background action; explicit `update_agent` is the only version-changing command. Finally, `uninstall_agent` removes only the Connect-owned installation while the independently installed same-kind binary remains untouched.

`C1-LIVE` evidence includes `ProductControlParityEvidenceV1` for all five C1 clients, validation-without-effect, approval-resume-without-dispatch, exact/default/full-control agent grants and complete surface-grant invalidation; the provider-card authorization/model-discovery/readiness/disconnect outcomes; `ModelClientCapabilityMatrixV1`; installer/package hashes; exact agent versions; acquisition leaf/source/publisher/digest and receipt; route generations/policies; the exact direct/round-robin/weighted/fill-first/affinity-TTL/quota/cooldown sequences; account-labelled targets and bounded physical-attempt records without secrets; retry-before-output, maximum-attempt exhaustion and no-retry-after-output outcomes; before/after redacted agent configs; credential-leaf mode and managed-effect digests; direct native-launch/daemon-restart/rotation/revocation outcomes; visible native-agent outcomes; owner snapshot digests; restart/reboot state; mid-installation and mid-attachment recovery; explicit update behavior; detach persistence; negative proof that both the displaced launcher/process-grant symbols and the displaced direct-only routing/endpoint-owned settlement paths are absent; and ownership-safe uninstall cleanup.

No Executor-parity, Package/Skills or multi-client-breadth claim is allowed at C1.

### C2 — Directory and protocol breadth

Artifacts:

- generated `PackageSourceCandidateManifestV1` covering the exact accepted static source set plus only source-admitted Codex-plugin candidates, with explicit-user pageable dynamic search and no mirrored registry or second install path;
- additive `Packages` public contract, its five already normalized durable Package tables and a one-Skill Package normalizer; C0/C1 artifacts and their three-module contract remain historically valid and are not rebuilt or re-adjudicated;
- closed Package manifest, source/digest/licence/authority preview, explicit install/enable/disable/update/uninstall lifecycle, `PackageTrustGrantV1`, one private supervised executable-integration host and exact managed-projection cleanup;
- the first additive `@enclavis/connect-sdk` release containing only `contracts` and `testing`, with `ExecutableIntegrationProtocolV1` codecs plus a real prebuilt-bundle conformance harness; no root client or Conductor export yet;
- native Skills certification and projections for Codex, Claude Code, Pi and OpenCode, without MCP/UAL fallback;
- Claude-style plugin decomposition for portable Skills, unauthorised MCP connection recipes and exact Claude-only extensions, with unsupported hooks/daemons/UI rejected visibly;
- extension of the same C1 durable local OAuth lifecycle to the admitted C2 model providers plus Google/Microsoft tool sources; no second provider or tool OAuth owner;
- OS credential-store custody plus optional 1Password reference resolution and one-time file/paste import, all inside the one Connections lifecycle;
- admitted Antigravity/Gemini, Kimi, xAI/Grok and Vertex provider cards through the existing Connections lifecycle, plus native Gemini model listing, generate/stream and count-tokens required by the certified-client matrix;
- remote MCP including query-bearing URLs, OpenAPI, GraphQL, Google Discovery, governed website and custom-manifest adapters; local-stdio is added only when an exact admitted source needs it and can meet the bounded Connections transport contract;
- useful connection breadth through source-admitted inert recipes and Connect-owned protocols, with exact source reconciliation and actual-provider custody/egress/pricing provenance;
- Product-Control-backed Package, connection and OAuth actions using the same content-bound ticket and continuation contract;
- complete-or-non-ready ingestion;
- qualified pagination and tool scopes;
- durable artifact create/show/update/delete plus authenticated localhost delivery and owner-backed Artifact browse/reopen UX; and
- Pi and OpenCode adapters.

Production-live acceptance (`C2-LIVE`):

- In a fresh environment, install the accepted C1 artifact, reproduce the C1-LIVE connected state through public UI/actions, then upgrade using the packaged C2 release candidate; do not migrate seeded development data.
- Through Desktop, add real admitted Antigravity/Gemini, Kimi, xAI/Grok and Vertex accounts. For each card prove the exact authorization method, account label, model discovery, readiness/health, refresh or reauthorization, disconnect and one certified-client model exchange. For Gemini, prove native model listing, generate/stream and count-tokens; prove Interactions only if the frozen `ModelClientCapabilityMatrixV1` requires it.
- Through Desktop, install one real source of every admitted supported protocol kind: remote MCP, OpenAPI 3.0, OpenAPI 3.1, GraphQL, Google Discovery, governed website and portable custom manifest. Prove one real remote MCP source whose valid URL contains a query string and show the exact query survives planning, persistence, reconnect and invocation. If and only if the generated source set contains an exact candidate whose Ready claim requires local stdio, also run one real reviewed local-stdio server through the bounded Connections transport; otherwise no local-process transport ships and those candidates remain `Unsupported: stdio transport absent`. Any admitted child must use an exact verified executable/argv/environment declaration, recover after daemon restart and fail non-ready after binary drift without a shell or second durable process owner.
- Complete at least one real Google or Microsoft system-browser OAuth flow, restart before token refresh, then prove refresh and disconnect through the same Connections lifecycle without reauthorizing each attached agent.
- Add one secret through the OS credential store and resolve another by reference through a real 1Password desktop or service-account path. Lock/remove the 1Password source and prove the Connection becomes non-ready without a copied fallback; scan SQLite, UI, logs, agent config and agent environment for sentinel values. Import one local secret file once, delete or change the source file and prove Connect uses only the OS-store copy and never watches the path.
- Generate the catalogue from the pinned real source set and reconcile at least 3,300 reachable operations, including duplicate display names, against source counts and digests with zero unclassified or silently dropped operation.
- From a real attached agent, search, describe and harmlessly invoke at least one operation from every protocol adapter. A fixture-only catalogue or direct Catalogue call does not qualify.
- Change one real source revision and prove stale-cursor/stale-invocation rejection. Interrupt real network access and prove the last complete revision remains honest while the affected source is unavailable.
- Attach real Pi and OpenCode binaries and invoke the existing model plus one real tool without rewriting Codex or Claude Code configuration.
- From Home, prove the five primary actions route to the correct owner: **Add models**, **Attach agents**, **Enable Skills**, **Connect apps & data** and **Install Packages**. Reload Desktop and restart `connectd`; the projection must agree with all four owner snapshots and contain no copied UI truth.
- Enable one loose portable Skill. Prove it becomes one immutable one-Skill Package revision, is natively discovered and invoked by real Codex, Claude Code, Pi and OpenCode binaries, and survives daemon/Desktop restart without a second Skills store or fallback runtime.
- Install one source-pinned multi-contribution Package. Show its digest, licence, files, executable helpers, affected agents, requested authority and required connections before approval. Prove its inert recipe remains unauthorised until the separate ordinary Connections flow completes and its resulting operations appear only after the ready generation publishes to Catalogue.
- Install only the packed C2 `@enclavis/connect-sdk` tarball in an isolated author fixture. From an obscure service's real documentation, have an attached agent use its `contracts` and `testing` exports to author, dependency-close, build and validate one executable-integration Package outside Connect. Before approval prove Connect only inspects the prebuilt bundle and cannot run a package manager, build hook or contribution. Review its immutable digest, lock/SBOM, entry point, declared hosts, storage/filesystem needs, OAuth/credential fields and `trusted_local` warning, then approve it. Prove this exact owner sequence: Package approval creates one immutable `PackageTrustGrantV1`; a separate `Connections.prepare(add_tool_source)` plus separate confirmation performs authorization and health; only the resulting ready connection generation publishes operations; an attached agent then invokes one harmless real read through `Catalogue` and the stable Default MCP alias with explicit pre-C3 `no_toolkit` policy context. No Toolkit generation, Toolkit rule, fifth module or Package-owned authorization may exist at C2. Prove authorization assistance and one valid per-invocation credential lease use only the frozen public protocol envelopes. Then prove stale connection generation, changed grant, mismatched child identity, undeclared/overbroad fields, replayed request/lease and expiry each deny before resolution, while SQLite, logs, diagnostics and public errors contain no secret sentinel. The UI must state that Connect governs host-protocol calls but does not sandbox other local effects. Modify one dependency or declared authority and prove the old approval cannot load the new revision. Disable/update/uninstall while referenced must require an explicit Connection migration/disconnect and leave no cooperative child process or ready orphan.
- Show every candidate in the exact generated static source set with derived **Ready**, **Setup required** or **Unsupported** status and exact reason; reconcile the 17 OpenAPI, 5 GraphQL, 13 base MCP, 22 Google and 27 Microsoft leaves plus any separately admitted Codex-plugin candidates against `PackageSourceCandidateManifestV1` with no silent absence or stale extra. Select one real generated Ready candidate through Desktop. Prove its generated descriptor first enters `Packages.prepare(install)`, creates an immutable Package revision and installation generation while its contribution remains inert, then begins a separate content-bound `Connections.prepare(add_model | add_tool_source)` approval before any ready Catalogue publication. Exercise one Google/Microsoft Setup-required candidate and one local-stdio prerequisite without mislabelling either Ready. Perform one explicit pageable integrations.sh search, select a result, mutate or version-shift the remote result before installation and prove the required refetch/content comparison fails rather than installing search metadata; then repeat with a stable result and prove it enters the same immutable Package normalizer. Uninstall the Package and prove an inert-recipe Connection survives; prove an executable-backed Connection instead blocks removal until explicit migration/disconnect. Install an externally supplied equivalent descriptor and prove it enters the same normalizer, duplicate and revision rules. Record the same owner trace for the Claude-style import. The shipped dependency/module inventory must prove no Executor daemon, SDK runtime, registry mirror, cache, vault, database, policy engine or second catalogue is present.
- Import one real Claude-style plugin Package. Prove its portable Skill is usable by every compatible certified agent, its Claude-only extension reaches only the certified Claude path, an expressible hook becomes an explicitly approved executable-integration contribution, unsupported background-daemon/UI items are reported rather than run, and no Package code loads in-process inside `connectd` or the privileged Desktop process.
- Prove one portable Skill whose certified consumers share `~/.agents/skills` produces one physical projection, ownership marker and receipt with all logical consumers. Update without double-switching; remove one consumer without deleting the shared projection; repair or detach an admitting attachment and still clean up through the old receipt; then final Package disable/uninstall removes the target exactly once. Prove symlink, case-fold and parent-replacement aliases reject or coalesce before mutation. Attempt a second Package with the same canonical target and a different digest and prove `projection_target_conflict` occurs before any intent or write.
- Kill `connectd` after target-intent commit but before native mutation, after atomic mutation/ownership-marker write but before AgentAccess response or Package receipt settlement, and after receipt return but before the next target. On restart, prove `inspect_package_fragment` returns the exact `not_applied | settled_exact | conflict` result, adopts only the original effect identity, resumes the same staged generation exactly once and completes or rolls back without a duplicate write, adopted foreign fragment, missing rollback identity, second generation, orphan projection or false enabled state.
- Force a foreign-marker/third-digest rollback conflict and prove `recovery_required` names the possibly visible target and blocks ordinary update/disable/uninstall. Reload Desktop and restart `connectd`, repair the external target condition, invoke public **Recover**, complete or roll back the same generation, then disable and uninstall successfully. Prove no marker, fragment, rollback artifact or installation row remains.
- Change the Package source digest and prove update requires a new content-bound approval. Pause after one agent switches and prove Desktop reports `updating` plus the exact per-target old/new revisions rather than claiming global cutover; then complete every target and declare the new current revision. Repeat with a forced later-target failure and prove switched targets roll back or an exact `recovery_required` mixed state remains visible. Disable and uninstall it; exact managed projections and unreferenced bytes disappear while unrelated native config, authorised Connections and other Packages remain intact. A malicious traversal/symlink/package-script fixture must fail before approval; an approved executable revision may run only through the one Package host under its exact trust grant and never in-process inside Connect.
- Through an attached agent, create one real text artifact and one real binary artifact, then show, update and replay them. Browse and reopen them through packaged Desktop, render one supported artifact/MCP App through the sandbox and download a rehashed immutable version. Delete one current lineage through explicit Desktop confirmation; kill `connectd` after tombstone commit but before the UI receives the result and prove replay returns the same tombstone. Prove a stale delete cannot tombstone a newer version, current show/list/search returns deleted or absent, an explicit historical immutable version still rehashes to the original bytes, invocation replay returns its cited version, and ordinary current lookup never resurrects the prior version. Unknown or executable active content must fail closed rather than render with filesystem, network or daemon authority.

`C2-LIVE` evidence includes the exact-artifact `ProductControlParityEvidenceV1` regenerated for every shipped C2 Desktop/browser/CLI/agent/test interaction and every new Package, connection, OAuth, Artifact and recovery action, with direct-bypass proof and explicit phase-inapplicable SDK-root row; redacted OAuth/browser proof; the source inventory/descriptors/digests; no-loss reconciliation; one visible invocation per protocol; the five-action Home recording; generated/external/Claude/agent-authored owner traces and final dependency inventory; the exact C2 SDK/contracts/testing tarball and author-conformance result; Package revision/install/trust grant/projection intents; Package-host process identity and cleanup; markers, digests and receipts; all three crash boundaries plus public recovery and conflicted-rollback truth; canonical-target coalescing/collision/cleanup; four native Skill discovery/invocation outcomes; Claude-plugin decomposition; honest `trusted_local` disclosure; malicious-package import denial; update/uninstall cleanup; outage/revision behavior; four-agent state; and post-tombstone artifact current/history/replay proof.

Implementation structure keeps one C2 milestone and one C2-LIVE journey. After C1-LIVE, first create the canonical `packages/connect-sdk/src/contracts` and `testing` sources and freeze the four public interfaces, table migrations, shared agent manifests, Package contribution schema, complete `ExecutableIntegrationProtocolV1`, `ProjectionIntentV1`, `CanonicalProjectionTargetV1`, ownership-marker/inspect results, `recover`/`retarget` transitions and exact live journey. That dependency-bound SDK contract step owns only the public codecs, conformance kit, export map and pack checks; it creates no product owner or duplicate implementation. The immutable artifact owner supplies rollback-byte references before the Package and AgentAccess lanes split. Then run four owner-local work packages in parallel where their files do not overlap:

1. `Connections`: OAuth, OS-store/1Password providers, remote MCP plus OpenAPI/GraphQL/Google/website/custom-manifest breadth, source-harvested Package recipes, conditional source-required local stdio, inert connection-recipe consumption and the sole executable-integration adapter over the frozen public protocol.
2. `Packages`: descriptor/Skill/plugin normalization, immutable revisions, content-bound trust grants, the one private supervised execution-host implementation/lifecycle, staged activation receipts, native projection recovery and Home actions; it exposes no host object to Catalogue.
3. `AgentAccess`: Pi/OpenCode attachment plus the internal idempotent projection effect and native-Skills leaves for the first four agents.
4. `Catalogue/Artifacts`: qualified pagination, 3,300-operation reconciliation and durable artifact lifecycle.

These are implementation ownership packages, not new product milestones or public modules. Each returns its exact accepted patch to one C2 integration candidate. The integrated candidate reruns the complete C2-LIVE journey; partial work-package proofs are never combined on paper into acceptance.

### C3 — Full agent, Channel and Conductor claim

Artifacts:

- Hermes, OpenClaw, Grok, Kimi Code, Kilo Code, Cursor CLI and Droid adapters;
- a certified `connect_managed_install` or `vendor_managed_acquisition` leaf for every starter agent; Connect-managed leaves reuse the C1 `agent_installations` owner while vendor-managed leaves use the existing attachment continuation without claiming installation ownership; temporary attach-only gaps remain blockers to the completed ten-agent macOS claim;
- the fifth deep `Toolkits` module, the append-only `toolkit_generations` table, Default Toolkit migration for pre-C3 attachments and restricted localhost MCP paths;
- deterministic user policy resolution, agent-facing block filtering and content-bound policy-change handling through the existing invocation spine;
- source-pinned confined Conductor, one disposable `ConductorProjectionV1` compiler, the additive released `@enclavis/connect-sdk/conductor` seam and capability-aware `conductor.run | native_composition` delivery;
- advanced configurable-client attachment through the same `AgentAccess` lifecycle, closed as `certified_agent | external_mcp_client`, with one attachment generation, selected Toolkit and one-time-delivered generation credential;
- the first-class Channel seam over existing Connections, AgentAccess, Toolkits and invocation owners, with iMessage local polling/automation, Telegram official Bot API and WhatsApp Business webhook adapters;
- an optional hosted AgentCard adapter and explicit Financial Toolkit, preserving user-scoped custody, hosted wallet/KYC/funding authority, cart-hash confirmation, approval pauses and charge reconciliation without exposing card data;
- the C3 `@enclavis/connect-sdk` release adding its one Product Control root client and `conductor` to the existing C2 `contracts`/`testing` subpaths, with no direct owner facets, bundled daemon, UI, database, secret owner or ambient lifecycle;
- local approval and deterministic resume;
- complete `connect.control.v1` semantic coverage for every meaningful C3 Desktop/browser/CLI/SDK/agent/test interaction across owner queries, validation, owner commands, continuations and presentation intents, with explicit reviewed exemptions, durable `ProductState` restoration and artifact-bound per-client parity evidence;
- complete attachment, model/tool and independently sourced native-Skills certification matrices.

Production-live acceptance (`C3-LIVE`):

- In a fresh environment, install the accepted C2 artifact, reproduce its live connected state through public UI/actions, then upgrade with the packaged C3 release candidate and attach real supported Hermes, OpenClaw, Grok, Kimi Code, Kilo Code, Cursor CLI and Droid binaries through the same `AgentAccess` lifecycle.
- Attach one real external MCP-compatible client through the advanced Desktop flow. Select exactly one Toolkit, deliver one random attachment-generation credential once, configure the client's documented scoped URL/header seam, and keep the plaintext absent from SQLite, logs, diagnostics and later UI. Do not activate the attachment until the real client completes MCP initialize and list-tools. Lose the plaintext, prove no reveal/replay path exists, then owner-approve `repair_attachment`; the next generation activates and the old verifier is rejected immediately. A client without a documented exact scoped-URL and supported bearer/header configuration remains visibly unsupported. Prove no anonymous endpoint, global bearer, generic-client registry or second grant table exists.
- In a second clean C3 acceptance environment containing the packaged C3 candidate but none of the ten starter binaries, produce and execute an explicit ten-row starter-agent acquisition matrix. Every starter leaf—including the C1/C2 agents—must complete a clean acquisition leg through packaged Desktop against that exact candidate; no inherited earlier-artifact proof is accepted. For a `connect_managed_install` leaf, show the official source/version/publisher/digest/permissions/removal plan, install it, verify its exact identity, attach it and pass the ordinary real model/MCP canaries. For a `vendor_managed_acquisition` leaf, show and launch the exact official installer/store/licence journey, return one continuation, then automatically detect, verify and attach its vendor-owned output in the same attachment generation without asking the user to locate or configure it manually; prove the row creates zero `agent_installations` records, ownership markers or uninstall authority. Static leaf records and successful attachment alone are not acquisition proof. Prove a pre-existing user-owned binary is attachable but cannot be removed by Connect. Interrupt one Connect-owned installation after external effect and prove restart adopts only `installed_exact` or enters visible same-generation recovery. Interrupt one vendor-managed journey before detection and prove resume completes or truthfully remains pending in the same attachment generation. Approve one update explicitly, force a failing replacement canary and prove the exact Connect-managed rollback or vendor-owned staged-generation failure truth; no background or silent update may occur. Any native product-entitlement sign-in is proved separate from Connect model-provider authorization.
- In all ten starter coding agents and OpenClaw, list the same authority-qualified catalogue revision and complete one real model exchange plus one harmless tool invocation. Comparing configuration files or calling the daemon directly does not qualify.
- Bind one real iMessage conversation, one Telegram bot conversation and one WhatsApp Business conversation through their official/local transport paths. Prove the same canonical inbound message can be routed to each Channel-wake-certified agent/version leaf, that responses return through the originating conversation with clear agent labels, and that a duplicate poll or webhook cannot create a second invocation. Prove chat/sender allowlists, pairing, unknown `@agent` handling, bounded `@all` fan-out, rate limits, quiet-hours behavior, channel-send failure and restart recovery. A Telegram personal-account bridge, WhatsApp consumer/Web automation or unverified webhook is not a passing leaf.
- Prove Connect’s generic Channel wake path with each Channel-wake-certified agent/version leaf whose exact start/resume seam is certified: an inbound `@agent` message creates one governed invocation, a paused tool approval resumes the same invocation, and a response-loss/restart does not duplicate the message or external effect. Record Claude’s native wake behavior only as its exact `engine_extension`; do not require or infer it for the portable Channel claim. Any agent without a certified invocation seam remains visibly unsupported for Channel wake while retaining its ordinary attachment claim.
- Connect one real AgentCard sandbox user through the ordinary hosted Connections lifecycle and expose only the user-scoped MCP toolset through an explicitly enabled Financial Toolkit. Complete the hosted wallet/card setup without Connect receiving PAN or CVV, prove the token is absent from agent configuration, SQLite, logs, diagnostics and Channel messages, run `get_instructions` and one `buy` conversation to an exact cart, then confirm the cart hash and prove the sandbox wall reports no money movement. Prove a stale hash, expired token, approval pause and typed `charge_status` handling; after an interrupted confirm, reconcile the provider conversation and `order_id` before any retry. The Default Toolkit must not expose financial tools, and Connect must not replace AgentCard’s own approval, budget, KYC, funding or settlement authority.
- Migrate every pre-C3 attachment to the built-in Default Toolkit without rewriting native agent config. Create one restricted Toolkit from Desktop, select a subset of two real connections and bind one attached agent to its stable MCP path. Prove blocked operations are absent from native agent discovery and rejected by direct invoke, while the human view explains the hidden operation. Prove a specific allow overrides a broader user require-approval rule, but cannot weaken a source minimum; prove deterministic later-rule precedence at equal specificity. Begin an approval, make the current Toolkit more restrictive, and prove resume returns `policy_changed` without dispatching the effect. Reload Desktop and restart `connectd`; the same Toolkit generation and attachment selection remain, no durable bearer or copied catalogue exists, and delete is blocked until the attachment is reassigned.
- For every exact agent/version leaf that claims native Skills, enable the same harmless portable Skill Package and prove native discovery plus invocation after the agent's documented reload/new-session transition. Any unproved leaf remains visibly unsupported; attachment success cannot substitute for Skills proof.
- With at least 3,300 eligible operations, inspect the actual model-visible request and prove one stable `conductor.run` definition plus a bounded projection rather than expanded schemas. From one real agent without native composition, run a single Action Program containing a real read, an approval-required write and a later read through ordinary Catalogue invocations. Every child inherits the exact parent authority scope, Toolkit generation, admitted catalogue revision set, policy evidence and projection digest; search cannot widen discovery or mint a different Toolkit. Observe and approve the write in Desktop, then prove resume completes the same parent/ordinal sequence without repeating the earlier read or the external effect. In a certified OpenCode leaf, prove equivalent frozen-per-program semantics and the same three-operation composition through OpenCode's native Code Mode over Connect search/describe/invoke without nested Conductor; a release that cannot prove that property receives `conductor.run`.
- While that first program is paused for approval, connect a new harmless source, make the current Toolkit more restrictive and revoke an existing source. The paused program never sees the newly added operation; its current authority recheck may only narrow/deny and the changed write fails `policy_changed` without dispatch. Start a later outer execute and prove it receives the new projection digest and can discover the new source. A dynamic-refresh leaf observes the tool-list change for later programs; a non-refresh leaf rediscovers through the stable search path.
- After the approval-required write is externally committed but before its response is returned, kill `connectd`. Restart it and replay the exact parent invocation. Prove the admitted projection digest and ordinal identities reconstruct unchanged, the settled write returns content-equally with exactly one external effect, the later read completes once, and a changed program/input/order/projection conflicts rather than redispatching or substituting the latest catalogue. No Conductor table, session or second attempt owner exists.
- Install only the packed `@enclavis/connect-sdk` tarball into three isolated fixture hosts: one
  Product Control client against the real packaged `connectd`, one local adapter host and one hosted
  adapter host with no daemon/SQLite/local owner imports. The adapter hosts consume
  `@enclavis/connect-sdk/conductor`; equivalent admitted descriptor snapshots, interpreter limits
  and deterministic callback transcripts produce byte-identical projection/program semantics,
  while authority identities, generations, receipts and evidence remain deliberately host-specific.
  The Product Control client proves the root surface has exactly one `control()` accessor, no direct
  owner facet exists, an unused client starts no process or state, a manifest mismatch fails before authorization or mutation and
  credential sentinels never cross results, errors or diagnostics. An `internal/*` import, removed
  npm-client import, copied contract/interpreter/compiler, hidden singleton, ambient configuration,
  public host-kind union or callback that resolves credential/policy/attachment state inside the
  export fails the release.
- Kill one native agent during work and prove every other client and `connectd` remain healthy. Create real config drift/conflict, run an intentionally failing canary, observe exact rollback, then approve repair and detach.

`C3-LIVE` evidence includes the exact-artifact `ProductControlParityEvidenceV1` regenerated for every shipped Desktop/browser/CLI/SDK/agent/test interaction, with the final registry, descriptor, canonicalizer, grant, ProductState and client-mapping digests plus direct-bypass traces/scans; the explicit ten-row clean-acquisition matrix plus OpenClaw attachment; eleven native-client versions and recordings/transcripts; the external-MCP-client generation/Toolkit/configuration/initialize/list-tools/rotation proof; Connect-managed receipts/recovery; vendor-managed continuations/detection truth; explicit-update rollback/failure truth; separate attachment/model-tool/Skills capability results; Channel transport/binding/routing/deduplication/recovery transcripts for iMessage, Telegram and WhatsApp Business; per-agent Channel wake capability leaves; the AgentCard sandbox wallet/tool-list/cart-hash/approval/reconciliation and no-card-data proof; Toolkit generations/rule explanations/scoped discovery and policy-change denial; catalogue digest agreement; child invocation identities; the external write receipt; approval/resume-without-dispatch proof; confined-interpreter denial proof; all three isolated SDK consumers; the exact `@enclavis/connect-sdk` package/export/runtime-matrix digest; the exact Conductor code/schema/dependency/callback digests; and failure-isolation/config-repair outcomes.

Implementation structure keeps one C3 milestone and one C3-LIVE journey, while keeping each
high-risk capability in its own owner package and evidence leaf. First freeze the one SDK
Product Control client surface, `ConnectCompatibilityManifestV1`, public contract/import graph, additive `Toolkits`
contract, Toolkit generation schema, private immutable `ResolvedToolkitPolicyV1` consumption
contract, `ResolvedAuthoritySnapshotV1`, C1 acquisition-leaf extension rules and updated invocation
identity. Then run these file-disjoint packages in parallel where their files do not overlap:

1. `Toolkits/Catalogue`: one owner lane for the C3 Toolkit lifecycle/resolver and the Catalogue caller-path delta (scoped MCP routing, discovery filtering, stale-policy admission, and Conductor callback approval/resume). It returns immutable `ResolvedToolkitPolicyV1`, keeps the public module seams distinct, and has the only C3 writer authority over Catalogue; it does not reopen the C2 artifact/MCP-App lifecycle or live assertion.
2. `SDK/Conductor`: exclusive ownership of the canonical C3 additions under `packages/connect-sdk/src/client` and `packages/connect-sdk/src/conductor`, including the source-pinned interpreter, projection compiler and portable callback contract; it imports no Connect product implementation and authors no duplicate source under Catalogue.
3. `ChannelDelivery`: exclusive ownership of the private Channel delivery seam, `channel_deliveries` persistence, transport adapters, binding/deduplication/recovery and provider-safe delivery receipts; it consumes `Connections`, `AgentAccess`, `Toolkits` and the invocation spine but owns none of their facts.
4. `Connections/AgentCard`: exclusive ownership of the hosted AgentCard connection adapter, provider-contract revision, user-scoped credential reference and typed purchase-status/reconciliation metadata; it never stores card data or creates a financial ledger, while `Catalogue` and `Toolkits` retain invocation and local-policy authority.
5. `AgentAccess`: remaining adapters plus the complete certified acquisition-leaf matrix reusing C1 Connect-managed install/inspect/update/uninstall and the existing vendor-managed attachment continuation.

After the required outputs freeze, one dependency-bound SDK assembly step packs the exact canonical
`packages/connect-sdk` sources, deletes the historical npm-client seam and adds only package/import/export/conformance
guards. It cannot change a domain interface or introduce product behaviour; any such need returns to
the owning lane. The integrated candidate then runs the complete C3-LIVE journey once. Package-level
checks and partial live demonstrations cannot accept C3 or be combined on paper.

Only after C1-C3 may the product claim source-pinned CLIProxyAPI local model/account outcome parity, source-pinned Executor local integration outcome parity or combined Connect local parity, and then only when every in-scope outcome is `equivalent_proven` against the same exact release artifact. Ten starter coding agents, OpenClaw compatibility and native Skills remain separate exact live claims. Deliberate deployment/platform non-goals cannot be described as shipped parity and cannot be used to conceal a local gap.

### C3H — Local Workbench (required)

Dependency: accepted `C3-LIVE`. A Codex/Claude read-only compatibility spike may begin after C1-LIVE, but none of its code, state or claim reopens C1-C3 or enters their release candidates. C3H is a required successor capability for a complete delivery and receives its own exact-artifact live bundle.

Artifacts:

- one concrete internal `HerdrHost` inside host composition, with no generic terminal-host interface, new public module, daemon, database table or durable Workbench cache;
- a pinned `HerdrIntegrationLeafV1` matrix covering Herdr binary identity/version/control protocol, exact agent version, canonical kind-to-installation resolution, atomic or idempotently reconcilable open/focus behavior, cwd/argv preservation and native-resume capability;
- the already accepted `AttachmentCredentialLeafV1` for each claimed agent, proving direct launch, Herdr first launch and Herdr native resume all reach the same current attachment without a wrapper or credential exposure to Herdr;
- Desktop **Open agent pane** and focused-pane projection derived from current Herdr observations plus current `AgentAccess` state;
- install/detect/update/removal handling that leaves the base Connect product operational when Herdr is absent, rejected, incompatible, stopped or deleted; and
- deletion guards against copied Herdr state, plugin installation, global PATH/config mutation, arbitrary shell strings, dispatcher/shim fallback and Workbench claims outside the certified matrix.

Beta packaging rule: detect a separately installed exact supported Herdr build. Do not bundle, download, update or delete Herdr in beta. Detection content-compares the pinned version, control protocol and executable bytes or code-signing identity; PATH/name-only detection is insufficient. Connect never starts a hidden second Herdr beside an incompatible running instance. A user-approved verified first-use installation is a later capability only after C3H-LIVE proves the integration contract and C5 proves pinned origin/digest/signature, licence/provenance, atomic activation, rollback and removal through the existing release channel.

The current Herdr 0.8.2 reference leaf already exposes structured workspace/tab/pane control, canonical native-agent start and native resume argv for several agents. Its lack of a per-agent executable override is not a Connect-inference blocker: every claimed agent resolves its attachment credential natively and Herdr never handles that credential. C3H therefore certifies the exact kind-to-installation, start/focus and resume intersection available in the pinned Herdr release. A future absolute-executable override may strengthen provenance but is not a release prerequisite. OpenClaw remains outside Workbench until Herdr itself supports and passes that exact leaf.

Production-live acceptance (`C3H-LIVE`):

- From the packaged Desktop and a native folder picker, select a real repository whose path contains spaces and shell metacharacters. Open a certified OpenCode pane without using a terminal, Herdr command, token or native session identifier. Prove the exact canonical folder and real binary are used and no shell expansion occurs.
- From the shared browser UI, attempt the same action and prove the host returns `unsupported_host`, accepts no raw filesystem path and launches no local process. Reload Desktop and restart the daemon to prove no folder handle or fabricated pane-alive state survives.
- Click **Open agent pane** again while the process is live and prove Connect focuses the same Herdr-owned pane rather than creating a duplicate. Create an intentionally ambiguous duplicate in Herdr and prove Connect reports the choice instead of guessing or persisting a preferred twin.
- Through the pane, complete a real model exchange and harmless MCP invocation over the existing Connect attachment. Inspect process environments, Herdr state/config, Connect SQLite, logs and UI evidence to prove that no upstream credential, downstream attachment credential or endpoint secret reached Herdr, argv, shell history or Herdr persistence. The only durable downstream secret is in the agent leaf's already certified native credential target.
- Stop the agent after its native session is established, restart Herdr and Connect independently, and click **Open agent pane**. For each claimed leaf, prove Herdr's exact native resume argv resumes the same native session, the agent independently resolves its current attachment credential, `connectd` attributes calls to the same attachment generation and no wrapper/process-grant state is reconstructed. A new-session fallback is labelled honestly and cannot satisfy resume certification.
- Revoke/detach the agent while its pane is stopped and prove Herdr may still know the native session but every model/MCP request is denied. Restart `connectd`, rotate the attachment generation and prove the old credential remains invalid while the new native launch works; Herdr state alone cannot mint access.
- Exercise missing, moved, symlink-swapped, unreadable and remote-mounted folders; unsupported agent/Herdr versions; missing/corrupt/tampered Herdr; an incompatible Herdr already running; a malicious executable earlier in ambient PATH; binary replacement after attachment; wrong kind-to-installation resolution; forged agent kind/argv; lost Herdr response; browser raw-path launch; and Herdr API unavailability. Every case fails visibly without duplicate process, global PATH mutation, dispatcher/shim fallback, config drift, command injection, secret leakage or copied session truth.
- Remove Herdr and every Connect Workbench integration artifact. Prove ordinary direct native launch, Connections, Catalogue, Packages, invocation, Desktop, CLI and all attached clients remain usable through their pre-C3H paths and that no orphan Workbench row, config fragment, plugin, dispatcher or background process remains. Prove no Herdr process, watcher, poll or network activity occurs before the user clicks **Open agent pane**.

`C3H-LIVE` evidence includes exact Connect/Herdr/agent artifact hashes and versions, native-picker and browser-denial recordings, workspace/pane API transcript, authoritative lost-response reconciliation, real-agent output, start/focus/resume process lineage, executable identity, attachment-credential generation/revocation lifecycle, sentinel-secret scan, adversarial folder/argv matrix, SQLite inspection proving no Project/Workbench truth, restart behavior and deletion proof. Product wording lists only the certified intersection; unsupported attached agents retain ordinary Connect support without an **Open agent pane** claim.

### C4 — Enclavis authority and Clavis cutover

Dependency: a C2 release that has passed `C5-LIVE(C2)`. C4 needs the signed protocol/catalogue/artifact contract for hosted tools; it does not depend on C3 Conductor or the full client matrix.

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

C5 is not a feature phase after C4. It can harden and sign C1 immediately and reruns for any release that adds C2, C3, C3H or C4 capabilities. A local-only public release does not wait for Enclavis.

Artifacts:

- signed/notarized installer and updater as a later upgrade of the same DMG/npm release path;
- rollback and uninstall;
- SBOM, licence and provenance publication;
- SECURITY.md and vulnerability-reporting process;
- bounded telemetry disabled by default; and
- release compatibility matrix.

Production-live acceptance (`C5-LIVE`):

Run C5 against the exact signed/notarized artifacts and release/update channel intended for publication, on the oldest supported macOS/CPU combination and the current supported macOS version. The release path must be the C0–C4 path upgraded with the publication certificate; C0's ad-hoc DMG is not a C5 substitute. Neither acceptance state may contain a source checkout, development runtime dependency or pre-seeded Connect state.

Through public UI/CLI, exercise fresh install, first launch, normal update, deliberately invalid or interrupted update with rollback, daemon crash/restart, actual OS credential-store denial, detected database corruption, offline startup, sign-out, uninstall preserving state, uninstall removing state and reinstall. Then apply one assertion-level inherited-regression contract to every capability included in that release. Preserve each original milestone bundle as the authority for historical phase-shape facts, including C0 ad-hoc packaging, C2's four-module and `contracts`/`testing` SDK surface and pre-C3 `NoToolkitPolicyContextV1` identity. Against the final C5 artifact, rerun every applicable user journey, owner trace, security negative, failure/recovery path and cleanup assertion under that artifact's current signing, SDK, module and policy-context semantics. A C3-capable release covers the applicable C0–C3 assertions, a combined C3+C4 release also covers C4, and a Workbench-capable release also covers C3H rather than only packaging checks. Every C3-bearing release inventory and proof bind the exact `@enclavis/connect-sdk` package/export/runtime-matrix digest plus the Conductor code/schema/dependency/callback digests.

The inherited-regression manifest maps every historical assertion exactly once to either a current-artifact rerun or one declared phase transition. The transition discriminator is closed to exactly three values: C0 ad-hoc verification to C5 Developer ID signing/notarization, C2 `NoToolkitPolicyContextV1` to C3 `ToolkitPolicyContextV1`, and the C2 `contracts`/`testing` SDK surface to the final additive SDK export map. Every other historical assertion must map exactly once to a current-artifact rerun. An unknown transition value or an unmapped, duplicated or silently dropped historical assertion fails C5 validation. Historical phase validators are not rerun literally when their phase-shape premise is incompatible with the final artifact; their preserved bundle plus the explicit transition and current-artifact assertion are the one evidence chain. A prior accepted artifact is otherwise used only where the journey explicitly tests upgrade compatibility.

The release is blocked unless Developer ID signatures/notarization, SBOM/licence/provenance, updater rollback, visible failure messages, cleanup and inherited product behavior all match the exact published artifact hashes. `C5-LIVE` includes the preserved historical milestone bundles and newly generated current-artifact regression bundles by hash. Each current-artifact bundle names the same final C5 target artifacts; any predecessor used for an upgrade leg is separately hashed. An older C0–C4 bundle cannot substitute for the mapped current-artifact regression assertions. C0–C4 local functionality never waits for this paid release credential.

### 14.2 Delivery work-package map

This table is the authoritative dependency projection for delivery tooling. It does not change the
milestones, their live-acceptance dependencies, or the rule that downstream work may be built only
against frozen contracts and cannot support a product claim before its named live predecessor.

| ID | Dependency | Work |
| --- | --- | --- |
| P0.1 | None | C0 repository, contract and packaged-host spine |
| P0.2 | P0.1 | Product Control/UAL seam, `ProductState` owner plus `product_state_generations` migration, shared action envelope and cross-client parity harness |
| P1.1 | P0.1, P0.2 | C1 local model routes, MCP and first agent-access vertical |
| P2.1 | P1.1 | C2 package, credential, OAuth, directory and protocol breadth |
| P3.1.1 | P2.1 | C3 Toolkits lifecycle/policy resolver and Catalogue caller-path delta |
| P3.1.2 | P2.1 | C3 private ChannelDelivery owner and iMessage/Telegram/WhatsApp transport adapters |
| P3.1.3 | P2.1 | C3 hosted AgentCard connection and typed financial reconciliation seam |
| P3.1.4 | P2.1 | C3 SDK/Conductor composition |
| P3.1.5 | P2.1 | C3 AgentAccess acquisition and certified agent matrix |
| P3.1 | P3.1.1, P3.1.2, P3.1.3, P3.1.4, P3.1.5 | C3 integration assembly and complete Toolkits/Channels/financial/full-agent/Conductor live candidate |
| P3.2 | P3.1 | C3H required Herdr local Workbench integration |
| P4.1 | P2.1 | C4 Enclavis authority adapter and Clavis cutover |
| P5.1 | P1.1 | C5 release gate for the C1 capability set |
| P5.2 | P2.1 | C5 release gate for the C2 capability set |
| P5.3 | P3.1 | C5 release gate for the C3 capability set |
| P5.4 | P3.2 | C5 release gate for the C3 plus C3H capability set |
| P5.5 | P4.1 | C5 release gate for the C2 plus C4 capability set |
| P5.6 | P3.1, P4.1 | C5 release gate for the combined C3 plus C4 capability set |

### 14.3 Parity phase closure

#### Approved prospective release-hardening recovery, 2026-09-04

The user approved a fresh release-hardening baseline and public-release outcome
on 2026-09-04. The accepted product/code anchor is
`7fd4a9847a5039f6985f90c841c721b0be8a2f37`, which descends from the admitted
`77ec65fe` recovery baseline and contains the accepted browser-session,
human-panel and Codex Package-import predecessors. The trace records the full
Delivery-baseline SHA after this approved plan amendment is committed. This
section supersedes only the historical work-package dependencies for prospective
admission; it does not supersede section 14's existing-leaf rule, grant historical
acceptance, waive a milestone assertion, or replace the architecture and C5
inherited-regression rules.

The prospective C3H leaf is OpenCode. Accepted P6.2 provenance for the clean
pinned Herdr revision's existing OpenCode start/session/resume behavior is already
present in the Delivery baseline at `18b02d4b`; it is an inherited baseline fact,
not a successor writer. The earlier Codex-only bound-runtime source patch is
abandoned and cannot enter this lineage; no repaired Herdr source binding is
required or claimed for the OpenCode leaf.

Preserve existing C1 bundles, the recorded C2 testing, P0.2 integration evidence,
and the focused C3 Kilo diagnostics and source-label repair. The prior Kilo run did
not execute Code Mode and is not C3 acceptance. Missing historical delivery graphs
must not be fabricated or interpreted as missing implementation. The nodes below
start from the existing code as an unaccepted current release baseline; their
acceptance is new, exact-artifact proof. Original milestone tables remain the
historical dependency projection. Current C3H acceptance still requires complete
current C3 proof, and release acceptance requires all applicable inherited
assertions. Independent fixes may be built and narrowly verified before that
acceptance gate, without claiming C3H or C5 completion.

| ID | Dependency | Work |
| --- | --- | --- |
| P6.0a | None | Owner-local configured-guard/tooling repair only: clear residual findings from the tracked `pnpm run guard` aggregate that are not already owned by P6.4b, P6.4c, P6.5s, P6.5a or P6.5b, and add only modern current SDK-boundary checks in `scripts/architecture-guard.mjs`; no model-endpoint/agent-endpoint, migration, AgentAccess local-owner or Desktop `app.js` ownership |
| P6.1 | None | Inherited baseline fact only: accepted Desktop browser-session recovery is present in `7fd4a984`; open no successor writer, and rerun missing/expired plus valid-session behavior under P6.6 on the final package |
| P6.2 | None | Inherited baseline fact only: accepted clean pinned Herdr/OpenCode compatibility provenance is present in `18b02d4b`; open no successor writer, and prove its native start/session/resume intersection under P6.6 on the final package |
| P6.3 | P6.5b | Connect AgentAccess/HerdrHost integration of the certified OpenCode native start/resume contract, current attachment/profile identity and truthful unsupported state |
| P6.4a | P6.0a | Connections-owned model-route generation and target eligibility/cooldown truth; freeze the route consumed by Catalogue and add no dispatch, invocation or agent-endpoint owner |
| P6.4b | P6.4a | Catalogue and canonical invocation-persistence delivery, bounded pre-output retry, affinity, migration and truthful effect settlement over the frozen route |
| P6.4c | P6.4b | Agent inference and provider-wire boundary: strict fragmented streaming, terminal/failure truth and native response compatibility without route, credential or invocation ownership |
| P6.5s | P6.0a | Behavior-preserving AgentAccess structural cut: extract the existing host attachment-transition state machine into one deep owner so `local-owner.ts` satisfies the configured architecture guard without compression, helper scattering or projection behavior changes |
| P6.5a | P6.0a, P6.5s | Atomic AgentAccess-to-Packages projection cutover: sealed prepare/apply target resolution, removal of the extra target-query method, Packages lifecycle/contracts/persistence/SDK recovery and exact receipts; no Desktop writes |
| P6.5b | P6.5a | Shared Desktop panel/navigation and Package presentation recovery over the inherited browser-session baseline; consume canonical owner state without creating UI-owned lifecycle truth |
| P6.6a | P6.4c | Upstream MCP client transport reliability only: exact JSON-RPC identity, complete-record parsing and bounded non-throwing session cleanup in the existing MCP client owner |
| P6.6 | P6.0a, P6.3, P6.4c, P6.5b, P6.6a | Integration and acceptance only: preserve accepted P0.2/C1/C2 evidence, rerun current applicable non-agent human/UAL/browser-session/MCP regressions, and prove C3/C3H only through isolated Kilo, OpenCode or Pi journeys—never Codex or Claude Code; grant no product writer authority and never mark an unavailable provider, agent or path proven |
| P6.7 | P6.6 | C5 exact signed/notarized public artifacts, inherited regression manifest, install/update/rollback/recovery and compatibility/provenance/security release gates |

These are cohesive owner packages, not new product modules. Split an affected
owner before dispatch if inspection finds independently mutable authorities; do
not give one writer broad overlapping ownership. The supervisor alone updates
this plan and its derived graph. Every repair retains the failed observation,
real routing/review timestamps and exact bytes; existing uncommitted work is
re-admitted without rewriting its original evidence or attributing a historical
WriterPacket that did not exist.

The canonical configured architecture guard aggregate is exactly `pnpm run guard` from the tracked
`package.json`: `node scripts/architecture-guard.mjs && node
scripts/lightweight-guard.mjs && node scripts/source-scan.mjs`. Each owner records
that exact aggregate command, tracked repository scope, exit status and output.
Because its tracked `&&` expansion short-circuits, each configured constituent
skipped by the aggregate is run separately with its tracked scope as diagnostic
evidence so all findings remain visible; separate constituent success is never
aggregate success.
Package review adjudicates only findings attributable to the exact OwnerPatch;
unrelated global findings remain open for their owning P6 package and the final
integration/release gate, so a non-zero aggregate scan is never labelled green.
P6.6 and P6.7 require the aggregate command to exit zero.

P6.2 certifies Herdr's existing closed OpenCode leaf rather than carrying the
earlier Codex-only bound-runtime patch forward. The pinned clean source revision,
protocol, built executable, `herdr:opencode` session identity, initial
`["opencode"]` argv and resume `["opencode", "--session", id]` argv are one
content-bound compatibility claim. The packaged journey launches Herdr itself
inside fresh isolated `HOME`, `XDG_*`, temporary, socket and session roots and
places only the Connect-owned OpenCode installation plus system directories on
that environment's `PATH`; it never mutates or launches through a user's active
Codex or Claude Code installation.

Connect still verifies the exact supported OpenCode binary and active attachment
generation and never owns copied pane/session state. OpenCode resolves the same
restrictive managed credential file used by direct launch; neither Connect nor
Herdr persists a second profile, general environment map, token, credential or
configuration contents. Installed Herdr and active user profiles/processes remain
untouched. No hidden second Herdr, source patch, wrapper, global PATH mutation or
dispatcher is a product solution. Absence of a safe isolated live environment
blocks only C3H live proof, not unrelated owner implementation.

The release-hardening owner boundaries are exact. P6.4a owns only Connections
route-generation and target-eligibility code, stores and their focused tests.
P6.4b owns Catalogue model delivery plus the canonical invocation store/migration,
their composition wiring, Decision Note and focused delivery/replay tests. P6.4c
owns the agent model contract/endpoint, provider response adapters, HTTP wire
reader and focused endpoint/contract tests; it cannot write Connections route or
invocation persistence. P6.4b specifically owns
`packages/connect/src/internal/persistence/migrations.ts`; P6.4c specifically
owns `packages/connect/src/internal/agents/model-endpoint.ts` and
`tests/conformance/agent-endpoint.test.ts`. P6.5s owns the behavior-preserving
split of `packages/connect/src/agent-access/local-owner.ts` into the new deep
`packages/connect/src/agent-access/attachment-transition-owner.ts`; it owns no
Package projection semantics. After that accepted structural predecessor,
P6.5a owns only its required integration edits in
`packages/connect/src/agent-access/local-owner.ts`, the new deep
`packages/connect/src/agent-access/package-projection-owner.ts`, the existing
projection contract/effect owner, Package lifecycle/contracts/persistence and
their focused tests, including `tests/conformance/agent-attachment.test.ts`.
P6.5b specifically owns Desktop `apps/desktop/src/app.js`. P6.6a owns only
`packages/connect/src/internal/upstream/mcp-client.ts` and
`tests/conformance/mcp-client.test.ts`.
P6.0a owns only the remaining tooling/SDK-facing scripts and tests plus scanner
semantics, including current SDK-boundary checks in
`scripts/architecture-guard.mjs`, after those explicit product-owner paths are
reserved. It must not rewrite production OAuth wire keys or immutable historical
traces merely to appease source-scan; Tauri missing-build-prerequisite findings
route to environment bootstrap, never a product or scanner workaround. Every
other P6 owner clears its own modified-path guard findings in its package, while
unrelated global findings remain visible until their owner or the aggregate final
gate resolves them. The existing rule still applies: split an affected owner
before dispatch when inspection finds independently mutable authorities.
P6.0a scanner semantics are fail-closed: preserve or strengthen every existing
blocked class and the current tracked scope. Broad path/pattern exclusions,
allowlists, suppressions, and removal or relaxation of token/path detection to
green the scan are forbidden. Paired adversarial guard tests must allow
legitimate OAuth wire-key/schema literals and immutable historical-trace locator
fixtures without rewriting production or traces, while still rejecting actual
access-token/refresh-token material and private absolute-path leakage across
every currently tracked scope.

P6.5s first moves the existing host attachment-transition state machine—prepared
and pending plans, expiry, serialization, recovery/reconciliation and host
prepare/apply settlement—behind one deep owner without changing observable
behavior. It may not compress control flow, scatter helpers, change Package
projection contracts or retain shared mutable transition maps in
`local-owner.ts`. The package exists because the configured guard cannot be
truthfully cleared by the smaller projection extraction alone.

P6.5a is one deliberately atomic cross-owner interface cutover because the
baseline Packages caller still invokes `packageProjectionTargets?`: deleting the
AgentAccess method before changing that caller breaks the product, while retaining
it after the caller moves leaves the forbidden second interface. One writer owns
only the exact AgentAccess projection seam, public Package plan/target contracts,
Packages command/store/lifecycle, projection receipts and their focused SDK/tests;
it changes both sides together, introduces the deep AgentAccess
`package-projection-owner.ts`, and deletes the losing method in the same patch.
It may not add a host-callable projection action, second store, credential path or
Desktop write. P6.5b alone owns shared Desktop navigation/presentation. P6.3
follows both and may then update the closed OpenCode attachment leaf, restrictive
credential-file effect, Herdr host and Desktop/Tauri Workbench action without
concurrent writers on those paths.

P6.6 has no product writer. It assembles accepted PackageCandidates and drives
fresh packaged Computer Use plus Product Control/UAL. Any reproduced defect opens
a newly numbered owner-local repair node and makes the next P6.6 attempt depend
on that accepted repair; integration never patches around an owner.

P6.6 preserves accepted P0.2/C1/C2 evidence and runs the current applicable
non-agent regressions. Current C3/C3H proof is limited to isolated Kilo, OpenCode
or Pi journeys. P6.6 never tests through Codex or Claude Code. Historical
Codex/Claude and ten-agent assertions remain explicitly `unproven`/`not_claimed`
for this current release lineage unless prior exact accepted evidence applies;
they are not silently substituted or deleted. C5 and outcome-ledger claims may
include only applicable accepted/current evidence and must retain those statuses.

P6.1 is intentionally excluded from the successor run's selected work packages:
its accepted bytes are already part of the Delivery baseline and it has no active
writer. This is not inherited product acceptance. P6.6 reruns the complete
browser-session journey against the final current artifact.

P6.2 is likewise excluded from the successor run's selected work packages: its
accepted content-bound Herdr/OpenCode provenance is already part of the Delivery
baseline at `18b02d4b` and it has no active writer. This is not inherited C3H
product acceptance. P6.6 proves the certified native intersection through the
final packaged OpenCode journey.

P6.1's frozen live assertions are: missing and expired browser sessions render
an actionable fresh-session instruction, unavailable owner/approval projections
and disabled mutation controls; a fresh one-use browser ticket restores a healthy
empty isolated product, real Add models form and ordinary navigation; replayed
ticket/session access is denied without changing owner state. The UAL twin must
show the same authorization boundary and unchanged owner state on denied calls,
then healthy owner projections using an admitted local principal. Never store
tickets or session credentials in the evidence. This is a narrow recovery slice,
not a substitute for full C3 or release proof.

Parity is evaluated from the exact `ParityOutcomeLedgerV1` bound to the integrated candidate. These rows add no second delivery graph; they state which existing milestone owns each parity cut and which obsolete path must be absent when that milestone closes.

| Phase | Outcome-led parity work | Required same-cutover removal | Live acceptance |
| --- | --- | --- | --- |
| C0 | exact Connect, CLIProxyAPI and Executor pins; generated outcome ledger and Package-source candidates | stale Executor-only generator, fixtures, checked-in assets, runtime lookup and CI readers | packaged Diagnostics proves every claim remains blocked, every source leaf is classified and ledger tampering fails |
| C1 | same-endpoint labelled accounts, four route strategies, affinity, quota/cooldown eligibility, bounded retry; OpenAI/Codex, Anthropic/Claude and Custom cards | direct-only rejection, endpoint-uniqueness assumption, `directRouteTarget`, single-serving selection and endpoint-owned settlement | real provider authorization, real Codex/Claude clients and the complete deterministic route/failure matrix |
| C2 | Antigravity/Gemini, Kimi, xAI/Grok and Vertex; native Gemini; query-bearing MCP, source-required supervised stdio, exact static/dynamic Package-source reconciliation, Google/Microsoft onboarding, qualified catalogue pagination, ordinary invocation and artifact/MCP-App lifecycle | URL-query rejection, HTTP-only assumption for admitted stdio leaves and any direct source-to-Connections installer | real provider/protocol/source/catalogue/invocation/artifact/App journeys, exact source/digest reconciliation and no-loss catalogue proof |
| C3 | Toolkits, approval/resume, Conductor, full agents and governed external MCP clients | pre-Toolkit admission branch and any duplicate client, grant, policy, Code Mode or Toolkit-governed invocation paths | real external-client initialize/list-tools, ten-agent matrix, Toolkit policy, approval/resume and composition journeys |
| C3H | Herdr Workbench composition only | any dispatcher, PATH shim, process-grant or copied terminal/session state | exact Herdr/agent/version intersection through the ordinary attachment credential and native configuration |
| C4 | hosted Enclavis authority only | local mirrors or duplicate remote owner state | hosted authority journey; it cannot satisfy a blocked local parity outcome |
| C5 | signed/notarized exact-artifact regression and final outcome-ledger evaluation | stale claims or predecessor-artifact substitutions | all claimed outcomes are `equivalent_proven` against the exact publication artifacts |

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
                                                              C3H build -> C3H-LIVE
                                                                    |
                                                                    v
                                                          C5(C3+C3H) -> C5-LIVE(C3+C3H)
                                      |
                                      v
                            C5(C2) -> C5-LIVE(C2) -> C4 build -> C4-LIVE
                                                                  |
                                                                  v
                                                   C5(C2+C4) -> C5-LIVE(C2+C4)

                      C3-LIVE -----------+
                                          +-> C5(C3+C4) -> C5-LIVE(C3+C4)
                      C4-LIVE -----------+

C5 is a repeatable release gate. `C5-LIVE(capability-set)` applies the assertion-level inherited-regression contract to every included predecessor milestone and reruns all mapped current-artifact assertions against the exact final release candidate.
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
| Deep modules | tests call only the milestone-available public interfaces: three through C1, four through C2 and five through C3 | callers coordinate OAuth/parser/config/package/policy/installation phases directly |
| Connection lifecycle | model and tool sources pass one shared add/reauthorize/enable/disable/disconnect suite plus daemon maintenance/restart proof | an adapter owns credential state, retry, recovery or status |
| Agent Access depth | every certified leaf uses the same install/attach/verify/repair/detach/upgrade/uninstall owner; post-install and post-config crash points prove exact inspection, same-generation recovery and bounded rollback | lifecycle, grants, install ownership or rollback are copied into an agent adapter; restart guesses success, adopts a foreign binary, issues a second generation or leaves partial config active |
| Credential custody | sentinel-secret scan of DB, config, logs, UI and agent environment; an approved local-stdio child receives only its declared bounded lease | upstream credential appears in durable state, UI, agent or an undeclared process/environment field |
| Catalogue completeness | exact source count, revision digest and 3,300-operation live proof | cap, collision, partial-ready import or stale invocation |
| Agent safety | exact diff, content comparison, real-binary canary and managed-fragment rollback | guessed version, whole-file restore or file-readback-only success |
| Replay | same invocation/ordinal returns the settled result | ambiguous request redispatched |
| Result ownership | inline canonical bytes or a rehashed immutable artifact survive restart and replay | ownerless locator, missing/corrupt bytes or mutable artifact |
| Source hygiene | SBOM, licence/provenance and duplicate-source scan | unattributed copy, private import or mirrored Clavis module |
| Product Control semantic parity | an exact-artifact authoritative interaction inventory maps every meaningful Desktop/browser/CLI/SDK/agent/test interaction to exactly one versioned `owner.query`, `owner.command` or `presentation.intent`; every applicable client exercises the same descriptor, validation and owner contract through one dispatcher | mutation-only inventory, omitted browser/SDK/client, predecessor-artifact evidence, per-surface read/write route, copied schema, unreviewed omission, UI-only state machine, direct owner call or caller-type root authority |
| Product Control ticket and continuation safety | effect-free preparation, complete content/scope/version binding, current authorization, approval-resume-without-dispatch, owner-atomic replay, material-fact rebind and explicit OAuth/OS/vendor continuation all settle through existing owners | approval or resume dispatches, stale/transferred ticket commits, approval reuse after material change, continuation completion guessed from a redirect/dialog, duplicate effect, second approval/replay/ledger owner or ticket carrying secrets |
| Durable ProductState | Desktop/browser share one append-only generation for semantic view context and versioned drafts; default-deny field classification rejects secrets/bytes before SQLite; restart restores and revalidates through Product Control without preparing or committing a domain action | localStorage/browser twin, UAL storage, copied domain validation, persisted token/key/password/PAN/CVV/upload/clipboard value, stale draft auto-commit, pixel/hover/event persistence or product context lost on restart |
| Agent Product Control grant | `AgentAccess` attachment generation contains the explicit user-approved action/version/effect/resource/delegation allowlist; default is read-only and detach/replacement revokes it | Toolkit policy used as admin authority, self-grant, implicit root access, stale attachment grant or unscoped action delegation |
| Presentation target safety | the in-host `SurfaceSessionAuthority` mints only local-user-consented ephemeral grants bound to caller, action/resource scope and exact live surface id/generation; expiry, revocation, disconnect, surface/daemon restart and attachment change invalidate them before `present` | implicit current window, headless self-grant/renewal, stale grant after restart, raw selector/coordinate/keystroke/script/path/URL, unrestricted clipboard, cross-attachment target or presentation reaching an owner mutation |
| Executor manifest | every source capability is classified and every claimed dimension has zero gap | preset-count proxy, unclassified source behavior or fixture-only parity |
| Package lifecycle | one immutable revision and staged installation generation use durable `ProjectionIntentV1`, recoverable ownership markers, digest-bound `PackageTrustGrantV1` and content-bound AgentAccess/Package-host receipts; `CanonicalProjectionTargetV1` coalesces compatible logical consumers and rejects cross-install collisions; restart inspects exact effect identity plus preimage/desired digests, while public `recover` resolves the same generation to a truthful state | post-write/pre-receipt gap, desired-bytes-only ownership inference, per-agent duplicate writer, canonical-target collision, dead-end `recovery_required`, second Skills/plugin store, hidden AgentAccess method, package-owned credentials/invocation, unapproved or in-process daemon/UI code, silent authority inheritance, impossible cross-root atomicity claim, second recovery generation, false enabled/current state, orphan projection or unsupported native-Skills claim |
| Artifact deletion | latest lineage version controls current show/list/search; a tombstone returns deleted while immutable historical references and invocation replay remain available | filtering tombstones before selecting latest, resurrecting prior bytes or mutating replay history |
| UI honesty | one product projection is rebuilt through registered Product Control owner queries, combines the four owner snapshots after C2 with ProductState and survives UI/daemon reload | projection/browser calls owners directly, joins raw owner rows, keeps copied optimistic truth or reports `connected` after partial verification |
| Toolkit policy | one immutable Toolkit generation resolves specific ordered user rules against the immutable source minimum; Catalogue filters and rejects through the same resolver and invocation row | separate policy table/daemon/evaluator, copied catalogue, durable Toolkit bearer, broad-most-restrictive rule trap or stale approval spent after policy change |
| Conductor context | one bounded `ConductorProjectionV1` is reproduced from the exact attachment, Toolkit and authority revisions; `conductor.run` remains self-describing, search is complete/paged, every child re-enters Catalogue and native-composition clients are not nested | expanded schema prompt, stale-signature dispatch, unbounded interpreter limit, durable Conductor index/session, credential exposure, optional Skill required for correctness, or second invocation/policy owner |
| Agent installation | exact official source/publisher/digest and Connect-owned receipt survive restart, detach and explicit upgrade/removal | shell installer, ambient PATH, mutable source, silent upgrade, removal of a pre-existing install or binary ownership stored only in attachment state |
| Channel delivery | approved sender/conversation binding, typed transport event, deterministic agent routing, at-least-once deduplication and same-invocation recovery across local poll, Bot API and Business webhook adapters | inbound message creates an unbounded/duplicate run, transport owns a session or ledger, unverified webhook, consumer-account scraping or agent-specific wake semantics presented as universal |
| Financial capability | AgentCard user-scoped hosted wallet, explicit Financial Toolkit, cart-hash confirmation, approval pause, typed charge state and order reconciliation with no PAN/CVV in Connect | raw card custody, agent-visible provider token, org credential on user surface, prose-based confirmation, blind retry after unknown charge or weaker local policy |
| Host composition | the daemon and dedicated composition tests construct the product graph through one composition path; Desktop and CLI reach it only through the local control interface | a host constructs its own lifecycle implementation or a second daemon assembly survives |
| Workbench | exact-version Herdr API proof shows Tauri-native folder handle, one live pane focus, ordinary verified native launch and certified resume using the same versioned AgentAccess attachment credential as direct launch, exact executable identity and full deletion proof | raw browser path, copied Herdr state, released PATH shim/dispatcher, global PATH/config mutation, plugin/hook installation, shared/unscoped credential, shell string, guessed pane/session, uncertified claim or loss of base Connect after Herdr removal |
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
- Agent adapters contain certified acquisition/inspection plus format/version knowledge only; installation/attachment lifecycle, credentials, scopes, retry, status and upstream dispatch outside `AgentAccess` fail CI.
- Protocol adapters contain discovery/normalization/delivery only; authorization lifecycle, credential storage, local-stdio process ownership and catalogue ownership outside `Connections` fail CI.
- Model target and route semantics remain inside `Connections`/`Catalogue`: callers select a route, route generations own pool policy, and ordered physical attempts remain inside the parent invocation. A global primary model, hidden duplicate, endpoint-unique credential restriction, adapter-owned retry, unrecorded target switch or separate attempt ledger fails architecture checks.
- UI and CLI read the product projection; direct joins over raw connection/catalogue/attachment owners fail import and source scans.
- There is one host composition path. Desktop, CLI and any future host cannot construct an alternative product graph.
- Workbench code remains an internal Herdr-specific host adapter. A generic terminal abstraction, fallback multiplexer, Workbench database, copied pane/session read model or sixth public module fails architecture checks.
- Channel adapters are transport implementations only. They may normalize iMessage local events, Telegram Bot API updates or WhatsApp Business webhooks, but cannot own sessions, policy, credentials, invocation history or a generic plugin wake runtime. Every inbound message is untrusted, sender/conversation authorization is explicit, and duplicate delivery is reconciled before agent dispatch.
- AgentCard is an external financial authority. Connect may store only its user-scoped credential reference, expose an explicitly enabled Financial Toolkit and record provider-safe receipt metadata; it may not collect PAN/CVV, expose the bearer to agents, use organization credentials for user purchases, bypass the cart hash or retry an uncertain charge without provider reconciliation.
- Workbench launch accepts only Tauri native-picker capabilities and the pinned Herdr typed control surface. It starts the ordinary certified agent kind; that agent resolves the same scoped attachment credential used by direct launch. Raw browser paths, released PATH shims/dispatchers, global PATH mutation, shell interpolation, full-trust Herdr plugins/hooks, credential-bearing Herdr state/environment and any second Workbench auth path fail security scans.
- Every Workbench claim is generated from the exact compatibility matrix and matching `C3H-LIVE` bundle. Unsupported agents or versions remain ordinary attached agents and are never inferred compatible.
- A new top-level package requires evidence of an external consumer; otherwise it remains internal.
- Package import adapters contain detection and normalization only. Credential custody, authorization, connection readiness, invocation and native-agent lifecycle outside their existing owners fail CI. An executable integration may run only after its exact dependency-closed revision receives a `trusted_local` grant; the host protocol exposes no grant-minting or grant-mutation operation and the Package never becomes a canonical owner. Direct local tampering is outside Connect's guarantees and is detected or treated as corruption where observable.
- The generated directory indexes the same closed Package descriptors accepted by `Packages`; any direct directory-to-Connections installer, second integration manifest identity or package-owned ready connection fails architecture checks. Declarative and executable contributions share the same Package normalizer and enter the same Connections/Catalogue path. C2 acceptance must exercise the public generated-entry owner trace and artifact inventory; source scans alone cannot prove this claim.
- `PackageExecutionHostV1` is one private supervised child-process boundary owned by Packages and wired by the existing composition root. Loading third-party code in-process in `connectd`/Tauri/UI, adding a plugin daemon/database/queue, Connect-side build/dependency installation, or bypassing Package revision/trust and ordinary invocation identity fails architecture checks. `trusted_local` is labelled unsandboxed and does not weaken digest-bound update approval. Catalogue cannot import Packages or the private host; it sees only the ordinary Connections delivery seam.
- Source-pinned Executor/Composio descriptors and any later admitted Codex-plugin descriptor enter the one Package normalizer and become inert recipes, trusted-local executable integrations or exact engine extensions. A direct source-to-Connections installer, foreign registry mirror, missing licence/provenance digest, duplicate identity or unqualified TradingView claim fails architecture checks.
- Connection breadth uses Connect-owned protocols and admitted Package descriptors feeding the one `Catalogue`; a hosted breadth runtime requires a new evidence-backed product decision. A second tool directory, auth UI, policy engine, invocation history or ambiguous custody claim fails architecture checks.
- A Package installation generation cannot become active, or an update become current, without a durable `ProjectionIntentV1`, exact ownership marker and content-bound receipt for every `CanonicalProjectionTargetV1`. Recovery must reconcile the exact effect identity plus declared preimage/absence and desired digest before retry or rollback, and `recovery_required` must remain publicly recoverable through the same generation. Logical consumers sharing one target coalesce only inside the same installation when target identity and desired content are identical; a second Package installation at that target fails before intent creation. A post-write/pre-receipt blind spot, desired-bytes-only adoption, duplicate per-agent writer, canonical-target collision, automatic retarget, dead-end recovery state, compensating generation, swallowed rollback conflict, impossible global-atomicity claim or optimistic enabled/current UI state fails conformance.
- Current artifact show/list/search select the latest lineage version before interpreting its kind. Any latest-non-tombstone query that resurrects deleted content fails conformance; only explicit immutable references and invocation replay may resolve historical bytes.
- Package projection crosses the declared `AgentAccess.prepare/apply` interface only through its sealed non-host-callable command and authorization variants. A hidden method, host decoder route, direct adapter call or separately exported projection interface fails architecture checks.
- Native Skills projections require an exact `NativeSkillsLeafV1`; MCP/UAL prompt injection or a second Skills runtime fails architecture checks.
- Toolkit mutation crosses only `Toolkits.snapshot/prepare/apply`. A separate policy store, Toolkit-connection join owner, Toolkit listener/daemon, copied operation row, durable Toolkit bearer or Package/Skill/plugin/artifact membership fails architecture checks.
- Every agent-facing Catalogue discovery and invocation after C3 carries one current Toolkit context. Blocked operations must be both omitted and rejected; a stale Toolkit generation or policy digest cannot dispatch or spend a prior approval.
- Agent acquisition requires an exact certified outcome and content-bound owner plan: Connect-managed verified installation or Connect-launched official vendor installation followed by automatic detection/verification/attachment. Shell strings, mutable/unverified sources, ambient PATH, silent update, adopting or removing a pre-existing binary, storing binary ownership only in `attachments`, or treating a documented distributable starter agent as permanently manual attach-only fails architecture checks.
- A local-stdio MCP connection is one supervised `Connections` transport. Detached daemons, package-manager download-on-run, inherited ambient environment, undeclared secret fields, unbounded output or PID/liveness persistence fail architecture checks.
- `connect.control.v1` is the sole cross-surface Product Control contract. Every meaningful interaction maps to exactly one registered `owner.query`, `owner.command` or `presentation.intent`, or one reviewed explicit exemption. UI, CLI, tests and agents cannot maintain copied action schemas, private query/mutation routes, approval state, tickets, retry logic, continuation handling or success inference. `UALDatabase`, UAL ledger, `ApprovalService`, `PolicyService`, a second Catalogue/API, arbitrary command execution and a hosted UAL runtime fail architecture checks.
- UAL `commit` accepts only an exact unexpired owner-command ticket whose action/contract/canonicalizer/input/effect/provider/actor/delegation/authority/attachment/Toolkit/target/precondition generations still match and whose current authorization still permits the effect. The deep owner atomically owns replay. Human-presence material changes require a new effect digest and approval; no redirect, dialog, callback or provider response becomes success until the owner confirms it.
- `owner.query` and `presentation.intent` cannot reach a business mutation boundary. Presentation requires an explicit authorized surface id/generation and stable Connect identifiers; implicit current-window targeting, raw selectors/coordinates/events/keystrokes, arbitrary URLs/paths/scripts/commands and unrestricted clipboard access fail architecture checks.
- The current fifteen-table owner database remains normalized; the target nineteen-table schema adds `model_route_generations`, `channel_deliveries`, `product_state_generations` and the singleton `connect_installation`. A future table requires a durable fact/cardinality not truthfully owned by an existing table. Separate model-attempt, plugin, plugin-grant, policy, Toolkit-connection/grant, financial, installer-attempt, UAL-ticket or surface-session owners fail this rule.
- Product Control tickets, decisions and continuations remain projections/identity over existing plans and `invocations`; a UAL-specific table, ledger, policy evaluator, approval store, credential cache, replay table or result store fails the one-owner rule. `ProductState` is the distinct narrow owner of restart-safe semantic drafts/view context and cannot absorb domain or lifecycle truth.
- A new daemon/process/queue is rejected unless the existing daemon cannot express the lifecycle and that failure is proved.
- Replaced code is deleted in the same slice; compatibility requires an owner, expiry and negative guard.
- Generated parity-outcome and Package-source candidate artifacts fail CI on source addition, deletion, duplicate, locator, digest, category or reconciliation drift.
- Release claims are generated from validated, artifact-matched live-proof bundles, not manually toggled marketing text or test-suite status.
- Luna is the milestone implementation owner and may run its own development checks, but no separate reviewer audits or steers implementation slices. Luna first completes the entire integrated milestone and runs the full production-live `C*-LIVE` journey from its initial clean-environment preflight through a final `pass`, `fail` or `blocked` verdict against the exact release artifacts.
- Only after that complete live-gate run does one fresh-context Sol milestone review occur. On a pass, Sol performs the final implementation and evidence review. On a `fail` or implementation-caused `blocked` verdict, Sol deeply traces the exact live evidence through the implementation, searches current primary/authoritative guidance, checks the relevant pinned reference codebases, identifies the single owning invariant and gives Luna one root-cause correction brief. Sol does not propose fallback branches, duplicate owners, fixture substitutions or patches that preserve the defect.
- Luna applies the correction at the owning seam, adds the narrow deterministic or live regression and reruns the entire same `C*-LIVE` journey in fresh production-like environments. A partial rerun, pre-gate Sol review, per-slice external audit or unresearched correction brief cannot advance the milestone.

## 18. Architecture-review findings and disposition

| Finding | Severity | Resolution |
|---|---|---|
| Public product remained embedded in the giant private-platform plan | blocker | separate public plan/source authority; Clavis retains only integration contract |
| Local path still depended on Clavis Gateway/UAL/Files/Audit work | blocker | C0–C3 have no Clavis predecessor; hosted dependency begins at C4 |
| UI, projection, CLI, SDK, tests and agents could retain direct-owner or mutation-only side doors | blocker | `connect.control.v1` is the sole semantic client seam; one owner-contributed registry supplies fixed query/command/presentation effect classes, the SDK exposes only `control()`, projection reads only through registered owner queries and direct-owner imports/routes fail conformance |
| Dynamic validation could bypass Product Control or accidentally prepare work | blocker | `validate(action_id, input)` is the sole public dynamic-validation path; it uses the registered canonicalizer and deep-owner diagnostics without creating a plan, ticket, continuation, persisted draft or effect |
| Durable drafts and view state could leak secrets into SQLite or overlap live presentation | blocker | one internal `ProductState` owner persists only fields admitted by default-deny `DraftPersistenceSchemaV1`; secrets/raw bytes fail before SQLite, each durable semantic change is one ProductState command and presentation cannot mutate the same state |
| Attached agents lacked an explicit Connect-administration authority model | blocker | `AgentAccess` binds `ProductControlGrantV1` into the attachment generation, with exact actions/effects/resources/delegation ceiling, read-only default and registry-digest-bound Full Connect control; self-widening and non-delegable human presence require local-user approval |
| Live-surface grants lacked a complete lifecycle and `present` reauthorization | blocker | private in-host `SurfaceSessionAuthority` owns ephemeral target generations and local-user-consented grants; caller/target/action/resource/expiry are bound and revocation, disconnect, close/replacement, attachment change or daemon restart invalidates before every non-share `present` |
| Approval or continuation resume could be interpreted as command execution | blocker | prepare returns no ticket while approval/human presence is pending; resume can only deny, continue or issue a newly bound ready ticket, and only `commit(ticket)` may dispatch the existing owner effect |
| Live evidence could omit browser/SDK clients or reuse predecessor-artifact parity | blocker | every Product-Control-bearing bundle carries exact-artifact `ProductControlParityEvidenceV1`, generated full interaction inventory, registry/client/schema digests and direct-bypass trace plus scan; C1 closes all five first clients and C3 regenerates the final Desktop/browser/CLI/SDK/agent/test matrix |
| Agent config changed by active profile | blocker | all agents point permanently to localhost; daemon routes by resource authority |
| Mutually exclusive Local/Enclavis profiles weakened the one-point promise | high | local and hosted authorities coexist; each resource still has one owner |
| Seven-method Agent Access interface exposed internal lifecycle | high | reduced to snapshot/prepare/apply |
| Protocol and agent adapters were top-level packages | high | one public product package; adapters are internal seams |
| Clavis still authored public Local contracts after the repository split | blocker | public repository alone owns Local attachment/configuration/resource/program/result contracts and generators; Clavis consumes signed digests only |
| Local state/credential/OAuth/result recovery was under-specified | blocker | the implemented fifteen-table normalized owner schema is preserved; C0 adds `product_state_generations`, C1 adds `model_route_generations` and C3 adds `channel_deliveries`; Connections credential-provider/route rules, ProductState, ChannelDelivery, invocation state and artifact crash/replay behavior are frozen |
| ProductState migration ownership and milestone/release dependencies disagreed | blocker | P0.2 owns the C0 ProductState contract and migration, C1 contains no Herdr start/resume proof, C3H depends only on accepted C3, and the delivery table includes the combined C3+C4 release gate already present in the dependency graph |
| User policy and restricted MCP views could spill into Catalogue, UI and attachment grants | blocker | C3 adds one deep `Toolkits` owner and one append-only `toolkit_generations` table; Catalogue alone resolves it for discovery/invocation and existing attachment grants bind the stable Toolkit path |
| Agent installation could be confused with attachment or Package installation | blocker | C1 deepens `AgentAccess` and adds one distinct Connect-owned `agent_installations` generation; later adapters add leaves only, pre-existing binaries remain external and Packages never install agents |
| “Most restrictive wins” could prevent a specific user override or create two evaluators | blocker | most-specific then later explicit rule wins within one Toolkit generation; only one selected action is combined restrictively with independent immutable safety layers by Catalogue |
| Two C3 owner lanes could both write Catalogue | blocker | one `Toolkits/Catalogue` lane owns the C3 Toolkit resolver and every Catalogue caller-path change; SDK/Conductor, ChannelDelivery, AgentCard and AgentAccess lanes cannot write Catalogue |
| Model pools and Artifact operations did not fit connection-owned Resource Address fields | blocker | `CatalogueAddress` is a closed Model-Route/Tool-Resource/Artifact union; routes use stable route generations, artifacts use lineage/version identity and neither receives a synthetic tool Connection |
| Toolkit selectors could embed transient connection generations | blocker | `ToolkitSelectorV1` contains stable authority/connection/resource/operation identity; Catalogue resolves current generations and freezes them only at invocation |
| External secret providers could become a second vault | high | Keychain and optional 1Password are private `Connections` credential-provider adapters over one reference namespace; local files are one-time imports and no secret value is copied into SQLite |
| First release required all agents and full Executor parity | high | C1 proves Codex + Claude + MCP/model; protocol, Package/Skills and agent breadth follow in C2/C3 |
| Hosted adapter and release-hardening dependencies were circular | blocker | C5 is a repeatable gate; C4 consumes a C5-signed C2 release and a hosted-capable release is gated again after C4 |
| Local L7B acceptance depended on hosted fixtures | blocker | L7B is account-free live Local proof only; hosted fixtures are merge safety and live hosted behavior belongs to C4/L9 |
| Old non-goals prohibited the required daemon/database | blocker | corrected non-goals distinguish one local owner from duplicate systems |
| Clavis cutover could leave a mirror | blocker | signed version pin, deletion list and source/import guard are C4 gates |
| Preset count stood in for complete Executor parity | blocker | `ParityOutcomeLedgerV1` clusters source leaves by user outcome while preserving locators; `PackageSourceCandidateManifestV1` separately powers browsing; claims require every in-scope outcome to be `equivalent_proven` |
| The historical 498 rows could be misread as 498 features or gaps | blocker | classify them as unreconciled source/proof leaves, replace the stale manifest family atomically and generate claim status only from outcome reconciliation plus exact-artifact live proof |
| Invocation replay referenced ownerless result bytes | blocker | bounded results are inline; large/binary/MCP App bytes use one content-addressed artifact owner with restrictive references and recovery rules |
| Existing harness-specific configuration could become six attachment lifecycles | high | one `AgentAccess` transition owns state, grants, verification, rollback and detach; adapters contain native format/version knowledge only |
| Existing connector/OAuth facades could survive beneath the new Connections interface | high | replace rather than layer: callers/tests move to `Connections`, then displaced lifecycle facades are deleted in the same slice |
| Credential and OAuth mechanics could remain split by provider/tool source | high | one internal credential namespace and durable lifecycle inside `Connections`; adapters receive bounded leases only |
| UI surfaces could continue reconstructing connection truth or keeping private durable context | high | one internal non-durable product projection over owner snapshots plus `ProductState`; no raw browser joins, localStorage truth, copied drafts or optimistic domain truth |
| Skills could become a second runtime or one copied lifecycle per agent | blocker | one canonical Package revision; independently certified native projections through AgentAccess; no MCP/UAL Skills fallback |
| “Install Package” either rejected useful code or could import foreign runtimes wholesale | blocker | closed Package contributions add one user-trusted executable-integration form through a digest/authority-bound supervised host; existing owners retain credentials/catalogue/policy/invocation and foreign runtimes are not adopted wholesale |
| Executor parity could pull in a second runtime | blocker | source-pinned capability mapping and minimal attributed ports behind existing adapters; no Executor SDK/runtime/daemon/database/vault/policy owner |
| Package activation named owners but not a crash-safe terminal transition | blocker | durable pre-effect intents, recoverable ownership markers, exact inspect outcomes and content-bound receipts close all three crash boundaries without a second generation |
| Logical attachments could write the same physical Skills path twice | blocker | canonical real-filesystem target identity coalesces identical consumers inside one installation, rejects cross-install collisions and leaves one receipt/cleanup effect |
| `recovery_required` could become an undeletable sink | blocker | public `recover` completes or rolls back the original generation, or releases ownership only after exact proof that no managed state remains |
| Latest-non-tombstone artifact lookup resurrected deleted content | blocker | latest lineage version controls current visibility; tombstones hide current content while explicit immutable history/replay remains |
| Generated directory records and Package integration definitions could become two canonical routes | blocker | directory indexes source-pinned closed Package descriptors; every selected definition passes the same normalizer and emits an inert recipe or user-approved executable contribution through the one Connections path |
| Duplicate model names were hidden and one endpoint implied one credential | blocker | account/end-point targets are distinct; stable model-route generations expose direct or pooled selection, never hide duplicates, and record bounded physical attempts inside the canonical invocation |
| Multi-account scheduling could become a second proxy or retry ledger | blocker | `Connections` owns route generations and target eligibility, `Catalogue` dispatches the frozen route, and `invocations` embeds bounded attempt facts; no primary-model owner, scheduler service or attempts table exists |
| The implementation could continue rejecting the route policies promised by the plan | blocker | C1 reopens the existing route path, deletes every direct-only/single-target/endpoint-owned settlement seam and proves same-endpoint accounts plus all four policies through one canonical invocation |
| Provider breadth could become a second registry or token-file subsystem | blocker | provider cards are projections over the one Connections lifecycle; the certified-client matrix admits only required downstream dialects, and unneeded multimedia/realtime routes are explicit scoped `deliberate_non_goal` outcomes |
| Fresh Executor sources could be layered over the stale directory | blocker | one source-admission cutover replaces generator, fixtures, assets, lookup and CI together; Packages owns static candidates and explicit dynamic search without a mirror/cache or direct installer |
| Arbitrary MCP access could introduce an anonymous endpoint or global bearer | blocker | advanced clients use the existing AgentAccess generation, one selected Toolkit and one-time random credential; real initialize/list-tools activates it and repair rotates the same lifecycle |
| Hosted integration breadth could become a second catalogue/runtime | blocker | source-harvested inert descriptors and Connect-owned protocols preserve breadth through the existing Connections/Catalogue/Toolkit/invocation owners; no hosted Composio runtime or claim is required |
| Channel delivery state was spread across transport, AgentAccess, Toolkit and invocation concerns | blocker | one private `ChannelDelivery` owner and one `channel_deliveries` table own bindings, cursor/deduplication and provider-safe delivery receipts; Connections, AgentAccess, Toolkits and the invocation spine retain their existing facts |
| AgentCard financial behavior could be reduced to a generic tool write | blocker | the hosted adapter preserves provider contract revision, conversation/cart-hash confirmation, approval pause, typed charge state and reconciliation-before-retry; the hosted wallet remains the financial authority and no card data enters Connect |
| Codex-plugin and Composio source claims could outrun verified admission evidence | high | Composio remains pinned with source/licence evidence; Codex-plugin candidates stay unaccepted until an exact public source pin and candidate-level provenance/dependency/rejected-scope record passes source verification |
| C3 capability additions could lose owner and evidence locality inside one oversized package | high | split C3 into five file-disjoint capability packages and one integration assembly node while retaining one C3 milestone and one complete C3-LIVE journey with separate capability evidence leaves |
| Agent-authored custom integrations were permanently rejected | blocker | dependency-closed executable-integration Packages are inert until user approval; exact `trusted_local` grants authorize the immutable revision, Connect states that it is unsandboxed, and host-protocol operations enter Connections/Catalogue |
| Officially distributable starter agents could remain attach-only forever | high | every starter macOS leaf must finish with Connect-managed verified acquisition or a Connect-launched vendor journey plus automatic detection/verification/attachment |
| Home Enable/Install wording outran Package command semantics | high | new Skill source is one install-and-enable transition; existing enable is one disabled-revision transition; Package install approval states enabled or disabled explicitly |
| C2 breadth could become one monolithic writer package | high | four owner-local work packages freeze shared contracts, integrate once and prove one complete C2-LIVE candidate |
| AgentAccess Package projection could become an undeclared second interface | blocker | sealed Package command/authorization variants use the one declared `prepare/apply` interface; host decoders cannot mint them and Packages never calls adapters directly |
| Package update could imply impossible atomic cutover across native roots | blocker | explicit `updating` state and per-target old/new receipts; current revision changes only after every target settles, with exact rollback or visible `recovery_required` mixed state |
| Desktop, CLI and daemon could duplicate construction and startup wiring | high | one internal host-composition module; hosts are thin entrypoints and no second assembly survives C0 |
| Milestones could be declared complete from green suites or fixture-backed demonstrations | blocker | every C0–C5 milestone now has an exact-artifact, fresh-environment `C*-LIVE` journey and immutable `LiveProofV10`; lower-level tests may block a merge but never accept a milestone or release |
| A convenient Herdr pane could become a second terminal/session owner inside Connect | blocker | required C3H deepens internal host composition only; Herdr owns workspace/pane/process/session state, Connect re-queries it live and persists no twin |
| Herdr native start/resume could become a second AgentAccess path | blocker | direct launch, Herdr first launch and Herdr resume all use the same `AttachmentCredentialLeafV1`; `connectd` revalidates the live attachment generation and Toolkit on every request, while the compatibility leaf proves Herdr kind-to-installation resolution. No dispatcher, PATH shim, process-grant registry or Workbench credential path survives |
| “All-agent Workbench” could exceed Herdr's actual agent matrix | blocker | C3H claims only the exact Connect × Herdr × version intersection proven live; current Herdr 0.8.2 does not authorize an OpenClaw Workbench claim |
| One-click Herdr installation could create an ungoverned supply chain | high | beta detects a separately installed pinned build; managed first-use installation requires C5 origin/digest/signature/SBOM/licence/rollback/removal proof |

The initial plan passed the recorded deep-module and independent fail-closed reviews. The later exact architecture survey selected Agent Access as the top deepening and produced the five architecture amendments above. Independent fail-closed review of that amendment passed after its composition-test and staged-attachment crash-proof gaps were repaired. The production-live acceptance amendment applies the repository's existing live-acceptance rule to every standalone milestone and passed local invariant checks plus exact-artifact independent fail-closed review; its external review digest is recorded in the task trace rather than inside this self-hashing plan. Delivery and product claims remain unpassed until their named live journeys run.

## 19. Locked decisions and remaining operational values

Locked:

- dedicated MIT repository;
- TypeScript product package and Tauri Desktop;
- one local daemon;
- one SQLite database and one Connections-owned credential-provider namespace, with the OS credential store as the default durable provider;
- agents always connect to localhost;
- local and Enclavis authorities may coexist but never co-own a resource;
- three public module interfaces through C1, four after the additive C2 Packages contract and five after the additive C3 Toolkits contract;
- internal protocol/package-import/agent adapters;
- one internal durable `ProductState` owner, one non-durable product projection and one host composition path;
- one credential namespace and OAuth lifecycle inside `Connections`;
- one Connections-owned distinction between credential-bound model targets and caller-visible append-only model routes; no global primary model, hidden duplicates or second proxy;
- direct, round-robin, weighted-round-robin and fill-first route policies with optional affinity, quota/cooldown eligibility and bounded pre-output retry; physical attempts remain inside the canonical invocation and per-account provenance remains visible;
- OS credential store by default plus optional 1Password reference resolution behind one private Connections seam; local files are one-time imports only;
- one public `AgentAccess` owner containing two explicitly separate durable lifecycles: Connect-owned installation generations and attachment generations;
- one distinct Connect-owned agent-installation receipt and trusted acquisition lifecycle inside `AgentAccess`; pre-existing binaries remain user-owned and `update_agent` is explicit;
- one deep C3 `Toolkits` lifecycle over immutable generations, stable scoped MCP paths and one Catalogue policy resolver; Toolkits never contain Packages, Skills, plugins, secrets or artifacts;
- one stable `ToolkitSelectorV1` independent of connection generations, resolved by Catalogue into current invocation truth;
- one closed `CatalogueAddress` union for model routes, connected tool resources and artifacts; no synthetic tool Connection for model routes or artifacts;
- user policy resolves most-specific/later-explicit-rule within the Toolkit, then combines restrictively with independent immutable safety layers;
- local-stdio MCP is admitted only for an exact source that requires it, as one supervised `Connections` transport with verified executable identity, structured argv and bounded declared credential leases;
- one Package lifecycle with one-Skill normalization, native version-certified projections, user-trusted executable integrations and no fallback Skills runtime or second plugin store;
- one private supervised `PackageExecutionHostV1`; exact digest-and-declared-authority-bound `trusted_local` execution is user-approved and honestly unsandboxed, updates cannot inherit silently, and existing Connections/Catalogue/Toolkit/invocation owners remain authoritative;
- **Conductor** as the sole Enclavis product/SDK/public-contract name for bounded capability discovery and composition; the upstream Code Mode name remains provenance and native-OpenCode compatibility evidence only;
- one separately packed OS/CPU-neutral `@enclavis/connect-sdk`: C2 ships `contracts` plus `testing`
  for executable integration authors; C3 additively ships the root client with exactly one lazy
  `connect.control.v1` `control()` accessor plus `conductor`; no direct owner facet exists, and
  Conductor is the only authority-free in-process runtime;
- one `ConnectCompatibilityManifestV1` checked before authorization or mutation, one acyclic SDK-to-
  product source graph and no historical npm-client seam, copied contract/runtime or compatibility
  twin;
- no giant in-process Connect constructor: full-product embedding explicitly starts the exact
  manifest-bound signed `connectd`, while the SDK never starts a process, owns
  credentials/policy/persistence or reads ambient configuration;
- one staged Package activation generation with durable pre-effect intents, idempotent AgentAccess effects, content-bound receipts, physical-target coalescing and honest same-generation reconciliation;
- exact ownership markers and public same-generation `recover` close response-loss and conflicted-rollback states; `retarget` is an explicit Package transition, never an automatic adapter rewrite;
- Package projection uses sealed non-host-callable variants of the one declared AgentAccess interface; update truth is per target until every native root settles;
- one integration-definition route: generated, external and agent-authored definitions enter the same closed Package normalizer and emit inert recipes or user-approved executable integrations;
- source-admitted connection breadth through Connect protocols and inert Packages, with actual-provider custody, egress, execution and pricing provenance; no hosted Composio runtime, second catalogue, credential UI, policy or invocation history;
- every candidate in the exact accepted Executor source set remains visible as Ready, Setup required or Unsupported with exact source-backed reasons; source counts are observed reconciliation facts, never permanent product-feature claims;
- one `ParityOutcomeLedgerV1` distinct from the runtime `PackageSourceCandidateManifestV1`; neither creates a database or product owner;
- provider cards and dynamic source discovery are projections over existing Connections/Packages owners, never registries, mirrors or alternate installers;
- governed external MCP clients use the existing AgentAccess attachment generation and Toolkit scope, never an anonymous endpoint, global bearer or second grant table;
- every starter macOS agent finishes with a certified Connect-managed or Connect-launched vendor-managed acquisition outcome; attach-only is not the completed officially distributable-agent claim;
- required Herdr Workbench as an internal host-composition capability with no copied state, sixth module or new table;
- one generation-bound downstream attachment credential delivered through each certified agent's native credential seam; direct launch and Herdr start/resume use that same path, with no packaged dispatcher, process-grant twin or PATH shim;
- Codex + Claude first vertical; and
- no parity claim before source reconciliation and live no-loss proof.
- `connect.control.v1` as one Product Control contract shared by Desktop, browser, CLI, automated tests and authenticated agents, with fixed owner-query/owner-command/presentation-intent paths; UAL remains the non-durable internal choreography seam, `ProductState` solely owns restart-safe semantic drafts/view context, headless presentation requires an explicit authorized live-surface target, and human-presence continuations remain owner-owned and materially rebound when facts change.

Values selected during the named task, without changing architecture:

- exact supported macOS versions and CPU architectures — C0;
- exact Node SEA payload, shared UI build, Tauri ad-hoc DMG and npm packaging pipeline — C0; Developer ID signing/notarization is C5;
- lightweight Tauri host with stable release profile, no C0-unneeded plugins/resources, shared five-file UI and visible-only idle refresh — C0;
- five-second quiescent resource profile over Tauri plus WebKit children and `connectd`, with artifact sizes and conservative ceilings bound into C0-LIVE evidence — C0;
- source/operation/result/CPU/memory quotas — C2/C3;
- exact supported versions of each agent — its adapter task;
- exact Herdr packaging choice and certified start/focus/resume intersection — C3H/C5;
- exact website read-only origin policy — C2; and
- exact Enclavis remote contract/version matrix — C4.

## 20. Primary references

- DeepSeek Harness: <https://github.com/deepseek-ai/deepseek-harness>
- Executor (`d572658d74097917412256f10a3ea2e3974f44dd`): <https://github.com/UsefulSoftwareCo/executor>
- Composio source (`711e609a71b23adfd9e53aa0361ff1a4a9668656`, MIT): <https://github.com/ComposioHQ/composio>
- Composio integrations/toolkits: <https://docs.composio.dev/toolkits/introduction>
- AgentCard MCP tools: <https://docs.agentcard.sh/tools/mcp>
- AgentCard wallet: <https://docs.agentcard.sh/wallet/how-the-wallet-works>
- AgentCard purchase flow/API: <https://docs.agentcard.sh/purchase/mcp-for-agents> and <https://docs.agentcard.sh/purchase/purchase-api>
- AgentCard webhooks: <https://docs.agentcard.sh/ship/webhooks>
- Agent Skills specification: <https://agentskills.io/specification>
- Codex Skills: <https://developers.openai.com/codex/skills/>
- Claude Code Skills: <https://code.claude.com/docs/en/skills>
- Claude Code Plugins: <https://code.claude.com/docs/en/plugins-reference>
- Pi Skills: <https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/skills.md>
- OpenCode Skills: <https://opencode.ai/docs/skills/>
- OpenCode Code Mode (`@opencode-ai/codemode` `1.18.4`, source `8bcc24514288140e4a0fdad56cacba287c83e247`): <https://github.com/anomalyco/opencode/tree/8bcc24514288140e4a0fdad56cacba287c83e247/packages/codemode>
- Hermes Skills: <https://hermes-agent.nousresearch.com/docs/guides/work-with-skills>
- Grok Skills: <https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md>
- Kimi Code Skills: <https://www.kimi.com/code/docs/en/kimi-code-cli/customization/skills.html>
- Kilo Code Skills: <https://kilo.ai/docs/customize/skills>
- Droid Skills: <https://docs.factory.ai/harness/skills>
- Cursor CLI rules/MCP baseline, pending native-Skills certification: <https://docs.cursor.com/en/cli/using>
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
- Herdr (`1c76079f8b9494ec1c971c80fda34c116ecb89dd`, version 0.8.2, Apache-2.0): <https://github.com/herdrdev/herdr/tree/1c76079f8b9494ec1c971c80fda34c116ecb89dd>

Source pins, licences and exact adopted/rejected behavior are regenerated from verified public checkouts/raw commit-addressed sources by `pnpm run sources:fetch`; private registries and Clavis traces are never inputs.
