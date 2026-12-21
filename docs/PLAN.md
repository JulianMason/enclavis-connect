# Enclavis Connect plan

This page says what Connect is, how it fits together, how to build and ship it, and where it stands now.
The full plan from September 2026 is archived unchanged at [archive/PLAN-2026-09.md](archive/PLAN-2026-09.md).
[ARCHITECTURE.md](ARCHITECTURE.md) explains the design in depth. [SECURITY.md](SECURITY.md) states the security model.

## What Connect is

Connect is one local connection point for AI agents on a Mac.
You install it once. You add models, connect tools and data, and attach your coding agents.
Every agent then talks to the same local endpoints for models and tools.
When you add or remove a connection, every attached agent sees the change. You do not edit each agent again.

Connect works on its own. It needs no Enclavis account, no hosted service and no separate Node.js install.
An Enclavis account is optional. It adds hosted models, managed integrations and governed remote work through one adapter.

## Architecture

Connect has one daemon and three thin clients.

- **connectd** is the daemon. It is the only process that writes product state and the only one that reads stored credentials.
  It keeps state in SQLite and keeps secrets in the macOS keychain. It serves agents, the UI and the CLI.
- **The desktop app** is a Tauri v2 shell. It bundles connectd as a sidecar and shows the web UI.
- **The web UI** is a Vite and React app. The desktop app and the browser show the same build. It holds no product truth of its own.
  It reads projections from connectd and sends commands back.
- **The CLI** (`enclavis-connect`) is another client of the same daemon.

Agents never call an upstream provider directly. They call connectd, and connectd routes each call.

**The link to Enclavis.** One internal adapter connects the daemon to a hosted Enclavis deployment.
It carries sign in, hosted connection and catalogue projections, remote commands and calls, and approvals.
It holds no hosted credentials and no policy engine. Each resource has one authority: local Connect or one Enclavis deployment.
Every local journey still works when the link is absent.

**Hosted services** (`connect-hosted-services.v1`). Four small services that Enclavis hosts. Connect uses them with or without a sign in.
- The catalogue feed is signed. Connect checks it against a pinned key, keeps the last good one and never takes a lower sequence (`packages/catalogue-feed.ts`).
- Community tools: anyone can browse and install. A signed in person can share, stop sharing and report (`internal/control/hosted-commands.ts`).
- When a sign in server reads client metadata documents, Connect uses the hosted document address as its client id and registers nothing.
- Feedback shows its redacted diagnostics before it sends them.

**Product Control.** Every meaningful action goes through one control contract, `connect.control.v1`.
The desktop app, the browser, the CLI, tests and agents all use it. Each action is a query, a command or a presentation intent.

## Owners and modules

Each product owner is the single writer for its domain. Callers do not share its work.

| Owner | Owns | Path |
| --- | --- | --- |
| Connections | Models, tool sources, credentials, OAuth, model routes | `packages/connect/src/connections` |
| Catalogue | One search, describe and invoke surface over every connection; Conductor | `packages/connect/src/catalogue` |
| Toolkits | Named subsets of tools and their policy | `packages/connect/src/toolkits` |
| Agent Access | Agent install, attach, repair, detach and update | `packages/connect/src/agent-access` |
| Packages | Skills and packages: revision, trust, install, update | `packages/connect/src/packages` |
| Channels | Inbound messages that wake an agent, and their replies | `packages/connect/src/channels` |
| Public contracts | Shared types and validation | `packages/connect/src/contracts` |

Internal modules live under `packages/connect/src/internal`.

| Module | Role | Path |
| --- | --- | --- |
| Composition | Builds the production host from the owners | `internal/composition` |
| Control | Control server, browser server, command dispatch | `internal/control` |
| Persistence | Owner database, migrations, schema checks | `internal/persistence` |
| Credentials | Keychain store and OAuth operations | `internal/credentials` |
| Agents | Agent adapters, model endpoint, egress guard | `internal/agents` |
| Conductor | The bounded program runtime for catalogue calls | `internal/conductor` |
| Enclavis adapter | Authority adapter and its one remote channel | `internal/adapters/enclavis` |
| Projection | The read model the UI shows | `internal/projection` |

Apps and other packages:

| Part | Path |
| --- | --- |
| Daemon entry and launchd lifecycle | `apps/daemon/src` |
| Desktop shell | `apps/desktop/src-tauri` |
| Web UI | `apps/web/src` |
| CLI entry | `packages/connect/src/cli.ts` |
| Embedding SDK | `packages/connect-sdk` |
| Build, release and guard scripts | `scripts` |
| Conformance tests | `tests/conformance` |

## Build, test and release

You need Node 24.24 or later in the 24 line, pnpm 10.33 and a Rust toolchain. Run every command from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm run sources:fetch     # pinned public sources the generators verify
pnpm run typecheck        # builds types, runs cargo tests, checks the daemon
pnpm test                 # vitest conformance suite
pnpm run guard            # architecture, wdio shipping and source scan guards
pnpm run ci               # the full chain that CI runs
```

`pnpm run package:daemon` builds the daemon bundle and the Node SEA binary into `artifacts/`.
Some conformance tests need those artifacts, so CI runs `release:preview` before `ci`.
On a clean checkout, run `pnpm run package:daemon` before `pnpm test`.
`pnpm run release:preview` builds the unsigned macOS DMG preview.

The root `package.json` version is the one source of truth for the release version.
A conformance test fails when any other version copy differs from it.

The lightweight guard keeps the wdio WebDriver plugin out of every shipping build.
The plugin sits behind a non-default feature, and the desktop crate refuses to compile it into a release build.

## Current state

- All Connect code now lives in one codebase on this branch.
- The release is an unsigned developer preview. You install it from the DMG. A signed download is not ready yet.
- The npm package is not published. The CLI ships as a local tarball.
- Attached agents are not yet proven end to end against real agents.
- Room wake and agent import are in progress.
- The hosted services are proven on loopback against a scratch server only. They wait for the hosted deploy, and the catalogue feed waits for a feed signed with the production key.
- Some agent area tests fail while the agent work continues. Three source files are over the 1,000 line guard limit.
- Each executable package runs under its own macOS sandbox profile. It cannot read another package's folder, Connect's data or the keychain, and it opens no socket of its own.
- Connect keeps the version it runs and the one before it. Go back in Settings or `enclavis-connect upgrade --rollback` switches in one step, and it is refused in plain words when the data has moved past what the older version reads. The version list comes from this Mac until a signed release list exists.
- When Enclavis is signed in but not answering, and this Mac has tools but no models of its own, Connect stays healthy and lists its own tools. Before, it said "catching up" and hid the tool list until Enclavis answered again.
- Local text only models (qwen2.5, llama3.x, mistral, phi and the small gemma sizes) are no longer listed as taking images. Their vision builds (qwen2.5vl, llava, llama3.2-vision, the larger gemma3 sizes) still are.
- A webhook trigger can be reachable from the internet. Enclavis gives it a public address and forwards each call to this Mac, which checks the signature before anything runs. This is proven live for Standard Webhooks; provider set up at GitHub, Linear and Stripe is built but not yet proven live.
- A webhook trigger that waits for you shows the internet switch turned off, with the reason. The trigger block labels the signing secret on its own line.
- A built tool may name no connection when it only works on its input. It then calls no host.
- A schedule can run a short script with no model and wake its harness only when the script asks. The window lists script schedules with built tools. You see each tool it may call and the script before you turn it on, and you choose whether a wake may change files in the harness folder. README.md has the details.
- A tool call's exported trace no longer reports a failure status when the tool's MCP server answers 405 to the closing of its session. That close decides nothing, so it is no longer counted as one of the call's upstream requests.

## The archive

The archived plan keeps the full record. Useful sections:

- Section 2: the architecture rules and why the daemon exists.
- Sections 6 to 9: owner interfaces, process topology, persistence and credentials.
- Section 10: catalogue breadth, Conductor and MCP Apps.
- Section 11: Agent Access in depth.
- Section 12: the Enclavis adapter and its remote channel.
- Sections 14 to 16: milestones C0 to C5, the dependency graph and the verification gates.
- Section 19: locked decisions.
