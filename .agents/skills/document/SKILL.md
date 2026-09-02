---
name: document
description: Generate and maintain production-grade engineering documentation for Enclavis. Creates ADRs, module docs, API docs, onboarding guides, runbooks, diagrams, changelogs, and docs-freshness audits from repo changes. Documentation lives in docs/.
---

# Document Skill

Generate and maintain engineering documentation that helps a new engineer understand the system in a day and continue shipping without oral history, archaeology, or guesswork.

This skill is for a fresh Enclavis repo. Documentation lives in `docs/`. Product route examples use `/chat`, `/agents`, `/workflows`, etc. For APIs, document the actual paths exported by OpenAPI from code. Never carry forward a legacy version namespace into docs or routes.

---

## Usage

- `/document` — Auto-detect changed areas and update the right docs
- `/document adr [title]` — Create an Architecture Decision Record
- `/document module [path]` — Document a service, route package, SDK, frontend surface, skill, connector, or agent
- `/document api` — Regenerate API reference from the live FastAPI OpenAPI schema
- `/document onboarding` — Update developer onboarding and first-day docs
- `/document diagram [scope]` — Generate or refresh Mermaid, D2, or Structurizr diagrams
- `/document runbook [topic]` — Create or update an operational runbook/playbook
- `/document changelog [range]` — Generate release notes from commit history
- `/document audit` — Run a documentation freshness audit
- `/document debt` — Update the documentation debt tracker
- `/document full` — Full documentation pass across all changed areas

---

## Non-Negotiables

1. **Docs are part of the feature.** If the behavior changed, the documentation changes in the same PR.
2. **No fake version namespace.** Use `docs/` and the real route paths from the codebase. Do not carry forward legacy versioned docs or route prefixes into a fresh repo.
3. **Docs-as-code first.** Keep docs in Git, diffable in PRs, and reviewable as text. Prefer Markdown, MDX, Mermaid, D2, Structurizr DSL, and generated JSON over screenshots-only or binary-only artifacts.
4. **Use Diataxis for information architecture.** Separate tutorials, how-to guides, reference, and explanation. Do not blur them into one page.
5. **Reference mirrors reality.** Reference docs should follow the structure of the repo and runtime boundaries: `backend/services/*`, `backend/api/routes/*`, `frontend/*`, `sdk/*`, `skills/*`, `agents/*`, and `docs/architecture/*`.
6. **Auto-generate when possible.** OpenAPI, code reference, changelogs, and diagram renders should be generated from source artifacts when practical.
7. **Stale docs are bugs.** Run freshness checks, record debt, and fix drift quickly.
8. **ADRs are append-only history.** Accepted ADRs are not rewritten. Correct them by superseding them.
9. **Operationally important systems need runbooks.** If a subsystem can page someone, it needs a runbook.
10. **Breaking changes require migration docs.** If an API, config, schema, CLI, or workflow breaks compatibility, add a migration guide in the same change.

---

## Recommended Tooling

Choose the smallest toolchain that keeps docs correct and fast to update. Do not churn platforms casually.

### Documentation Sites

- **Default recommendation: MkDocs Material**
  - Best default for internal engineering docs and docs-as-code.
  - Strong fit when you want Markdown-first authoring, fast built-in search, full ownership, and a low-ceremony stack.
- **Use Docusaurus when versioning and React-level customization matter**
  - Strong fit for multi-version product docs, custom doc experiences, and plugin-heavy sites.
  - Only enable versioning when you truly need it; it adds maintenance overhead.
- **Use Starlight when you want Astro + MD/MDX + content-first docs**
  - Strong fit for modern, fast docs sites with markdown authoring, search, i18n, and component overrides.
- **Use Mintlify when you need a polished developer portal quickly**
  - Strong fit for public API/product docs with OpenAPI-driven endpoint pages, preview deployments, analytics, and collaboration.

### API Docs

- **FastAPI OpenAPI** is the source of truth for HTTP API reference.
- **Redocly CLI** is the default OpenAPI lint/validation tool.
- **Mintlify OpenAPI pages**, **ReDoc**, or your site’s OpenAPI renderer can publish the spec once exported.

### Code Docs

- **Python**: `interrogate` for docstring coverage, `pydoc` for generated reference
- **TypeScript**: `TypeDoc`

### Docs Quality

- **Vale** for prose linting and editorial consistency
- **markdownlint-cli2** for Markdown structure/style
- **lychee** for links and anchor validation

### Changelog / Release Automation

- **Conventional Commits** for commit semantics
- **Commitizen** for changelog generation and version bumps
- **release-please** for release PRs, versioning, and changelog automation

### Diagrams-as-Code

- **Mermaid** for inline diagrams in Markdown and PR review
- **D2** for better layout control, software diagrams, offline CLI workflows, and richer visuals
- **Structurizr DSL** for C4 architecture models tied to documentation and ADRs

---

## Documentation Structure

Use this as the default information architecture unless the repo already has a clearly better one:

```text
docs/
├── README.md                            # Entry point for engineers
├── onboarding/
│   ├── README.md                        # Clone -> run -> first successful request
│   ├── local-dev.md
│   ├── architecture-map.md
│   ├── common-workflows.md
│   └── troubleshooting.md
├── architecture/
│   ├── README.md
│   ├── 00-overview.md
│   ├── 01-runtime-core.md
│   ├── ...                              # Existing split architecture docs if present
│   ├── decisions/
│   │   ├── README.md                    # ADR index / decision log
│   │   ├── 0001-record-architecture-decisions.md
│   │   └── 0002-...
│   └── diagrams/
│       ├── system-context.mmd
│       ├── runtime-sequence.d2
│       └── workspace.dsl
├── modules/
│   ├── backend/
│   │   ├── services/
│   │   ├── api/
│   │   └── data/
│   ├── frontend/
│   ├── sdk/
│   ├── skills/
│   ├── agents/
│   └── infra/
├── api/
│   ├── README.md
│   ├── openapi.json
│   ├── authentication.md
│   ├── errors.md
│   └── webhooks.md
├── runbooks/
│   ├── README.md
│   ├── provider-outage.md
│   ├── connector-auth-rotation.md
│   ├── scaling-workers.md
│   └── stuck-queue-recovery.md
├── playbooks/
│   ├── release.md
│   ├── migration.md
│   └── incident-communications.md
├── guides/
│   ├── adding-a-provider.md
│   ├── adding-a-connector.md
│   ├── adding-a-skill.md
│   ├── adding-an-agent.md
│   └── writing-a-migration.md
├── changelog.md
└── documentation-debt.md
```

If the repo already has `docs/architecture/00-12` split docs, preserve and extend them. Do not reorganize those files just because another structure is theoretically cleaner.

---

## Mode 1: Auto-Detect (Default)

When invoked without arguments:

### Step 1: Identify What Changed

Prefer:

```bash
git diff --name-only HEAD~1..HEAD
```

If there are uncommitted changes:

```bash
git diff --name-only
git status --short
```

### Step 2: Map Changes To Documentation Work

| Changed Path | Documentation Action |
| --- | --- |
| `backend/clavis_api/main.py` | Regenerate `docs/api/openapi.json`, verify router inventory docs, update API auth/versioning notes |
| `backend/api/routes/*.py` | Regenerate API reference, update route/module docs, document new tags/auth/errors if added |
| `backend/services/gateway/**` | Update model gateway module docs, provider routing docs, and `guides/adding-a-provider.md` if adapter behavior changed |
| `backend/services/llm/providers/**` | Update provider-specific docs and provider comparison matrix |
| `backend/services/connectors/**` | Update connector docs, connector auth/sync behavior docs, and connector runbooks |
| `backend/services/skills/**` | Update skill runtime docs, skill registry docs, and skill coverage tables |
| `skills/**` | Update skill catalog docs, onboarding for skill authors, and any package/manifest docs |
| `agents/**` | Update agent docs, agent registry docs, and role/capability docs |
| `backend/services/agent_platform/**` | Update package/profile/runtime architecture docs |
| `backend/services/*` | Update the affected module doc under `docs/modules/backend/services/` |
| `backend/db/**` | Update data model docs, tenancy/indexing notes, and migration docs if schema semantics changed |
| `backend/tests/**` | Update testing strategy docs only if the test surface or testing contract changed materially |
| `frontend/web/**` | Update frontend/module docs, user-facing docs, and add screenshots/diagrams if UI changed |
| `frontend/spreadsheet-addins/**` | Update embedded-host docs, host-specific guides, and screenshots |
| `frontend/powerpoint-addin/**` | Update host docs, capability docs, and operator notes for Office surfaces |
| `sdk/python/**` | Update Python SDK docs, installation examples, and release notes if public API changed |
| `sdk/typescript/**` | Update TypeScript SDK docs, TypeDoc output, and integration guides |
| `.claude/skills/**` | Update internal skill docs and skill-authoring guidance |
| `docker-compose*.yml`, `.env.example`, `.github/workflows/**`, deploy files | Update onboarding, env/config docs, release playbooks, and ops runbooks |
| `docs/architecture/**` | Check for ADR implications, diagram drift, and stale cross-links |
| `README.md`, `CONTRIBUTING*`, `AGENTS.md` | Update onboarding and workflow docs if contributor expectations changed |

### Step 3: Update The Right Documentation Types

For each changed area:

1. Read the changed code first.
2. Read the current module/architecture/API doc for that area.
3. Update the minimal set of docs needed to keep the system understandable.
4. Prefer existing pages over new pages unless a new concept truly deserves a new document.
5. Add an ADR if the change introduced a durable architectural decision.
6. Add a runbook if the change altered operational handling.
7. Add or update diagrams if the system shape changed materially.
8. Record any missing or deferred documentation in `docs/documentation-debt.md`.

### Step 4: Check ADR-Worthy Changes

Write an ADR when the change introduces or reverses a durable trade-off:

- a new core infrastructure dependency
- a new architectural boundary or domain split
- a new gateway/provider/connector strategy
- a new persistence model, queue, or protocol
- a meaningful security, tenancy, or compliance decision
- a new SDK/package/skill distribution model
- a new failure-handling or governance mechanism

Do **not** write an ADR for:

- obvious bug fixes
- small refactors with no lasting architectural consequence
- naming cleanups
- routine dependency patch bumps
- straightforward endpoint additions that follow existing patterns
- temporary spikes or experiments that were not adopted

---

## Mode 2: Architecture Decision Records

Prefer lightweight ADRs. Default to Michael Nygard style when the decision is simple. Use MADR when the decision needs more structure around drivers, options, and consequences.

### Storage

- ADR directory: `docs/architecture/decisions/`
- ADR filenames: `0001-short-kebab-title.md`
- Decision log: `docs/architecture/decisions/README.md` or `index.md`

### ADR Discovery Pattern

The ADR directory must include an index/log file containing:

- ADR number
- title
- status
- date
- supersedes / superseded-by links
- one-line summary

Acceptable tooling:

- `adr-tools` for numbered ADR creation and superseding
- `adr-log` or `adr-tools generate toc` for the ADR index
- Structurizr `!adrs` import if architecture docs already use Structurizr

Reference examples and tooling:

- Michael Nygard, "Documenting Architecture Decisions": https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions
- MADR: https://adr.github.io/madr/
- `adr-tools`: https://github.com/npryce/adr-tools
- Example ADR repo: https://radcampaign.github.io/adr/
- Structurizr decisions UI: https://docs.structurizr.com/ui/decisions/

### Template A: Nygard-Style ADR

```markdown
# ADR-0007: Use Qdrant For Vector Search

**Status:** Accepted
**Date:** 2026-04-21
**Deciders:** Platform team
**Supersedes:** ADR-0003

## Context

What problem forced this decision? What constraints matter?

## Decision

What are we doing?

## Consequences

### Positive
- ...

### Negative
- ...

### Neutral
- ...

## Alternatives Considered

### Alternative A
- Why rejected: ...

### Alternative B
- Why rejected: ...
```

### Template B: MADR-Style ADR

Use MADR when the decision has several competing options or important drivers:

```markdown
# Use Qdrant For Vector Search

- Status: accepted
- Date: 2026-04-21
- Deciders: Platform team
- Technical Story: search latency, multi-tenant filtering, operational simplicity

## Context and Problem Statement

...

## Decision Drivers

- tenant isolation
- predictable latency
- low operational burden

## Considered Options

- Qdrant
- pgvector
- external hosted vector DB

## Decision Outcome

Chosen option: "Qdrant", because ...

## Consequences

- Good, because ...
- Bad, because ...
```

### ADR Rules

1. One ADR per decision.
2. Include rejected alternatives. This is usually the most valuable part.
3. Link ADRs from relevant module docs and architecture docs.
4. Supersede old ADRs instead of rewriting accepted history.
5. If the decision affects operations, link the related runbook.

---

## Mode 3: Module Documentation

Document modules at the boundary where engineers reason about ownership and contracts, not at the individual helper-function level.

For this repo, module docs commonly map to:

- `backend/services/*`
- `backend/api/routes/*`
- `frontend/web/*`
- `frontend/spreadsheet-addins/*`
- `frontend/powerpoint-addin/*`
- `sdk/python/*`
- `sdk/typescript/*`
- `skills/*`
- `agents/*`

### Module Doc Template

```markdown
# Gateway

**Path:** `backend/services/gateway/`
**Type:** backend service
**Owns:** provider selection, routing policy, session/provider abstraction
**Does Not Own:** agent orchestration, chat persistence, UI rendering

## Purpose

Why this module exists and the business/runtime problem it solves.

## Responsibilities

- ...

## Entry Points

- `route_policy_service.py`
- `virtual_key_service.py`
- `session_service.py`

## Key Contracts

### Inputs
- ...

### Outputs
- ...

### External Dependencies
- provider APIs
- credential vault

## Data / State

- persisted state
- caches
- queue topics

## Configuration

- required env vars
- optional config flags

## Observability

- logs
- metrics
- traces
- alerts

## Failure Modes

- what breaks
- how it degrades
- how to recover

## Related Docs

- ADRs
- runbooks
- tests
- diagrams

## Change Hazards

- what can regress easily
- what must be verified after changes
```

### Module Documentation Rules

1. Document ownership clearly.
2. Document what the module explicitly does **not** own.
3. List entry points, public interfaces, env vars, failure modes, and observability.
4. Link to tests and related ADRs.
5. For modular-monolith boundaries, document them as if they were service boundaries.
6. For microservice-style subsystems, include consumers, dependencies, queues, and data stores.

---

## Mode 4: API Reference

FastAPI/OpenAPI is the source of truth. Do not maintain hand-written endpoint tables when a machine-generated spec exists.

### Generation Pattern

1. Export the live OpenAPI schema from the app:

```bash
python - <<'PY'
import json
from backend.clavis_api.main import app
print(json.dumps(app.openapi(), indent=2))
PY
```

2. Save it to `docs/api/openapi.json`.
3. Lint it with Redocly if available.
4. Publish it in the chosen docs platform or render it with ReDoc.
5. Write only the supplemental human docs that OpenAPI does not cover well:
   - authentication flows
   - error envelope conventions
   - webhook delivery semantics
   - rate limits
   - pagination/filtering conventions
   - example workflows across multiple endpoints

### API Quality Rules

- Use `summary`, `description`, `contact`, `license_info`, and `openapi_tags` metadata.
- Preserve separate input/output schemas when FastAPI/Pydantic v2 generates them unless you have a concrete reason not to.
- Override `app.openapi()` only to enrich metadata/extensions, not to hand-maintain endpoint truth.
- If docs consume a hosted spec URL, ensure the docs deploy is triggered when that spec changes.
- Document the actual API paths from code. If the app exposes `/api/v1/...`, keep that. Never rewrite it into a fake product-version namespace.

### Validation

Preferred checks:

```bash
redocly lint docs/api/openapi.json
```

Also compare the checked-in spec to the live export and flag drift.

---

## Mode 5: Diagram-As-Code

Every important architecture page should have diagrams when a diagram genuinely shortens understanding. Use text-based diagram sources so they can be reviewed in PRs.

### Default Tool Choice

- **Mermaid** for small inline diagrams, sequences, flowcharts, and quick PR-friendly updates
- **D2** for architecture diagrams that need better layout, grouping, code snippets, Markdown annotations, or offline CLI rendering
- **Structurizr DSL** for C4 system context/container/component views and architecture workspaces

### Storage

- Inline Mermaid: in the `.md` page where it is used
- D2 and Mermaid source files: `docs/architecture/diagrams/`
- Structurizr: `docs/architecture/diagrams/workspace.dsl`

### Diagram Rules

1. The source file is canonical. Rendered SVG/PNG is optional.
2. Name diagrams by what they explain, not by tool.
3. Keep one diagram focused on one question:
   - system context
   - container topology
   - request/response path
   - event flow
   - failure/retry sequence
   - auth flow
4. Update diagrams when boundaries, queues, major dependencies, or user-facing flows change.
5. Link diagrams from ADRs, module docs, and runbooks where relevant.

### Diagram Output Expectations

- UI or product-surface changes: add screenshots plus diagrams if flow changed
- Architecture changes: add a Mermaid/D2/Structurizr diagram
- Operations changes: add recovery/failure flow diagrams when helpful

---

## Mode 6: Onboarding

Onboarding docs should optimize for the first successful run, first successful request, and first successful change.

### Must Cover

1. Prerequisites with exact versions
2. Setup from clone to running app in as few commands as possible
3. Required environment variables and where they come from
4. Project map:
   - `backend/services/`
   - `backend/api/routes/`
   - `frontend/web/`
   - `frontend/spreadsheet-addins/`
   - `frontend/powerpoint-addin/`
   - `sdk/python/`
   - `sdk/typescript/`
   - `skills/`
   - `agents/`
   - `docs/architecture/`
5. Common development workflows:
   - add a route
   - add a service
   - add a connector
   - add a skill
   - add an agent
6. How to run tests, lint, and type-check
7. Common failure modes and how to debug them
8. Links to architecture overview, ADRs, runbooks, and documentation debt

### Onboarding Standard

A new engineer should be able to:

- boot the stack
- make a request
- find the module that owns a behavior
- understand the major runtime seams
- ship a small change

without asking for hidden tribal context.

---

## Mode 7: Runbooks And Playbooks

Use **runbooks** for operating under pressure. Use **playbooks** for planned, repeatable procedures.

### Write A Runbook When

- a provider outage changes system behavior
- a connector auth flow expires or rotates
- a queue can stall
- a worker pool may need scaling or draining
- a deployment can fail halfway
- a data migration can leave partial state
- a security or compliance action has time pressure

### Runbook Template

```markdown
# Provider Outage Runbook

## When To Use This

Symptoms and trigger conditions.

## Preconditions

Required access, dashboards, credentials, and safety checks.

## Triage

1. Check ...
2. Confirm ...
3. Compare ...

## Mitigation

1. ...
2. ...

## Verification

What proves recovery worked.

## Rollback

How to back out safely.

## Escalation

Who to involve and when.

## Follow-Up

Postmortem, ADR, debt, and monitoring updates.
```

### Runbook Rules

- Prefer exact commands and dashboards over prose.
- Include rollback and verification every time.
- Include “what not to do” for hazardous flows.
- Link to related ADRs, module docs, and incidents if available.

---

## Mode 8: Changelog And Release Notes

Prefer automated changelog generation from structured commit history.

### Standard

- Use Conventional Commits.
- Use Commitizen when you want local bump + changelog workflows.
- Use release-please when you want automated release PRs, version bumps, changelog generation, and GitHub releases.

### Changelog Sections

- Added
- Changed
- Fixed
- Removed
- Security
- Infrastructure
- Breaking Changes

### Rules

1. Do not reconstruct releases from memory.
2. If the repo already uses conventional commits, keep the changelog generated from them.
3. If a release contains breaking changes, add a migration guide under `docs/guides/` or `docs/playbooks/`.
4. If public SDKs changed, include upgrade notes and example diffs.

### Fallback

If conventional commits are not in use yet:

```bash
git log --oneline --format="%h %s" [since]..HEAD
```

Then group manually, but note the repo should adopt commit conventions if releases matter.

---

## Mode 9: Documentation Freshness Audit

This mode is mandatory before calling docs complete.

### Freshness Checks

1. **Path validity**
   - Every documented file path and directory path must exist.
2. **API drift**
   - `docs/api/openapi.json` must match the live exported schema closely enough to explain the current API.
3. **Module coverage**
   - Every major module directory that exists should have a module doc or be intentionally excluded.
4. **Environment variable coverage**
   - Every env var used by code must be documented, or explicitly marked internal-only.
5. **Config coverage**
   - User-facing and operator-facing config options must be documented.
6. **Link and anchor validity**
   - Internal docs links should resolve.
7. **Diagram freshness**
   - Mermaid/D2/Structurizr sources should reflect the current system shape.
8. **UI evidence freshness**
   - If UI-facing behavior changed, screenshots or diagrams should be updated.
9. **Runbook coverage**
   - New operational surfaces should have recovery docs.

### Preferred Validation Commands

If available:

```bash
lychee --include-fragments docs README.md
markdownlint-cli2 "**/*.{md,mdx}"
vale docs
redocly lint docs/api/openapi.json
interrogate backend
npx typedoc
```

Always do baseline repo-native checks even without extra tooling:

- compare `backend/services/*` to `docs/modules/backend/services/*`
- compare `backend/api/routes/*` to API/module docs
- compare env var usage to documented env var tables
- search for stale legacy version-namespace references

### Audit Output

Produce one of:

- **Fresh**: no material drift found
- **Fresh With Debt**: docs are usable, but missing/stale items recorded
- **Stale**: important docs are incorrect or incomplete and must be fixed now

---

## Mode 10: Documentation Debt

Track documentation debt explicitly in `docs/documentation-debt.md`.

Use this when:

- a module exists but lacks docs
- an ADR should exist but does not yet
- env vars/configs were introduced without docs
- a runbook is missing
- a diagram is stale
- screenshots are outdated
- a migration guide is deferred

### Debt Format

```markdown
# Documentation Debt

| ID | Area | Type | Evidence | Impact | Owner | Status | Created | Target |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| DOC-001 | Gateway | Missing runbook | provider fallback path undocumented | on-call confusion | platform | open | 2026-04-21 | 2026-04-28 |
```

### Rules

- Debt must be specific and actionable.
- Link to the code area or PR that created it.
- Close debt when the documentation lands, not when someone says “we should remember this.”

---

## Quality Bar

1. **Documentation must be reviewable in PRs.** Prefer text-based sources. If you add screenshots, pair them with text and the source context.
2. **UI-facing changes need visuals.** Add screenshots, diagrams, or both when user-facing flows changed.
3. **All environment variables must be documented.** Include purpose, required/optional, default, secret/non-secret, and scope.
4. **All config options must be documented.** Include where configured, valid values, defaults, and operational impact.
5. **Breaking changes need migration guides.** API, schema, SDK, config, CLI, workflow, and auth changes count.
6. **Reference docs must be authoritative.** Short, exact, and structured around the product/module, not around a narrative.
7. **Explanation docs must explain why.** Include trade-offs, constraints, and alternatives.
8. **No duplicate truth sources.** Do not maintain hand-written endpoint lists when OpenAPI exists.
9. **Runbooks must be executable.** Include commands, checks, verification, rollback, and escalation.
10. **Docs should age well.** If something cannot realistically be kept current, generate it or delete it.

---

## Automation

This skill should be easy to trigger after meaningful code changes.

### CI Checks To Prefer

- docs lint
- link check
- OpenAPI export + drift detection
- OpenAPI lint
- module coverage audit
- stale legacy version-namespace references
- docs debt file validation

### Minimum Drift Guard

At minimum, CI should fail if any of these appear:

- legacy version-namespace references
- documented paths that do not exist
- API docs that materially drift from exported OpenAPI
- new modules/connectors/skills/agents with no corresponding docs or debt entry

---

## What Not To Document Here

- helper-by-helper implementation commentary
- temporary debugging notes
- speculative roadmap content unrelated to the current system
- duplicate copies of architecture prose that already lives in `docs/architecture/`
- duplicate hand-written endpoint lists when OpenAPI already covers them
- a fake legacy version namespace for a fresh repo

The job of this skill is not to produce generic templates. It is to leave behind documentation that explains how Enclavis is built, why it is built that way, how to operate it safely, and how to extend it without breaking the system.
