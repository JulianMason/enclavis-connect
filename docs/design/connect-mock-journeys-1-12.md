# Enclavis Connect Mock Journeys 1–12

This document consolidates the recovered Connect frontend-prototype journey specifications into one Markdown file.

## Scope and source note

These journeys describe the Connect mock and its intended user experience. They do not authorize product-code changes and do not claim that the mock is connected to the backend.

Journeys 1–10 were recovered from:

- `codex://threads/01a047a8-c29c-72f2-b88f-cf0cdf51ca1f`

Journeys 11–12 were recovered from:

- `codex://threads/01a06126-5906-7843-9a9d-082d1d3171c1`

Journey 12 is included exactly as the specification previously returned in that thread. Journey 13 is not included because its source has not yet been recovered. The original `enclavis-connect-web` workspace referenced by older links is currently unavailable.

## Journey map

1. First run and Home
2. Add models and make them available to agents
3. Install or attach a coding agent and open it ready to work
4. Enable and manage Skills
5. Connect and manage apps & data
6. Install and manage Packages
7. Control what agents can access
8. Understand usage, limits and performance
9. Operate, recover and remove Connect
10. Enclavis Account and hosted resources
11. Product-wide consistency and accessibility review
12. Local Workbench

---

## Journey 1 — First run and Home

Journey 1 should be the launch and Home experience—not the entire setup journey.

Its job is to answer four questions immediately:

1. Is Connect working?
2. What can I do?
3. What have I already connected?
4. Does anything need my attention?

The backend plan’s “first useful journey” is broader and spans Models, Connections and Agents. Our frontend Journey 1 is the calm starting point for those later journeys.

## 1. Launch experience

Connect should open without requiring an account, exactly as the plan specifies in [PLAN.md](/Users/owner/Developer/enclavis-connect/docs/PLAN.md:104).

### Normal launch

- Enclavis mark assembles.
- The interface flows out of it.
- If Connect becomes ready quickly, don’t show a loading message.
- Display a subtle status: `Ready on this Mac`.

### Slow launch

After roughly one second:

- Show `Starting Connect…`
- Explain what is happening only if it takes unusually long.
- Never show raw daemon, PID or port details by default.

### Reduced-motion launch

- No animated construction.
- Home appears immediately with the same final layout.
- Status changes remain visible through text, not animation alone.

## 2. Home composition

### Header

- Enclavis Connect.
- Local status: Ready, Starting, Stopped, Recovering or Needs attention.
- Theme control.
- Secondary application menu.

`connectd · pid 4821` belongs inside diagnostics, not the main Home screen.

### Central identity

Keep the Enclavis mark and current premium visual language.

Under it, provide a simple reassurance for a new user:

> Connect is ready. Add what you want your agents to use.

Optional secondary reassurance:

> No account required. Your credentials stay on this Mac.

### Five primary actions

The plan requires exactly these five, in this order:

1. **Add models**
2. **Attach agents**
3. **Enable Skills**
4. **Connect apps & data**
5. **Install Packages**

These should appear as one compact liquid action group. They must be visibly labelled—users should not have to understand unlabeled numbered circles.

When selected, the action should merge into the liquid spine and open the corresponding journey.

| Home action | Destination |
|---|---|
| Add models | Model-provider catalogue |
| Attach agents | Detected and available coding agents |
| Enable Skills | Skill catalogue/import |
| Connect apps & data | Connection catalogue |
| Install Packages | Package catalogue/import |

Journey 1 only needs to prove arrival at the correct next journey. The detailed setup belongs to those later journeys.

## 3. Inventory overview

The current three circles can remain, but they become secondary inventory navigation:

- Models.
- Connections.
- Coding Agents.

Each circle shows:

- Total available.
- Healthy versus needing attention.
- A few recognisable marks.
- Its persistent label—not hover-only.

Skills and Packages can have compact inventory indicators beside the five actions until their full surfaces are implemented.

The distinction is:

- **Actions** say what the user can do.
- **Inventory circles** show what the user already has.

## 4. Needs attention

Only show this section when something genuinely needs the user.

Examples:

- OpenAI needs you to sign in again.
- Ollama is no longer reachable.
- Pi’s managed configuration has changed.
- A Package update requests additional authority.
- Connect could not access the system credential store.
- An unfinished approval can be resumed.

Each item needs:

- Plain-language explanation.
- Severity without frightening language.
- One direct action.
- Optional technical details behind disclosure.

When nothing needs attention, the section disappears completely.

## 5. Optional Enclavis sign-in

Connect must not require Enclavis sign-in to work locally.

Change the current ambiguous `Signing in` wording to:

- `Sign in to Enclavis` when signed out.
- The user’s account identity when signed in.
- `Finish signing in` only while a real flow is pending.

Signing in adds hosted Enclavis models and resources. It does not unlock ordinary local Connect operation.

Keep this as a secondary action, not one of the five primary actions.

## 6. Returning-user Home

A returning user sees the same structure—not a different dashboard:

- Current Connect health.
- Five primary actions.
- Model, Connection and Agent summaries.
- Skills and Packages status.
- Anything needing attention.

Avoid setup completion percentages. Connect is continuously extensible, so “67% setup complete” would be meaningless.

A subtle contextual suggestion is fine:

> You have models connected but no coding agent attached.

Action: **Attach an agent**

## 7. Lifecycle menu

The secondary menu should contain:

- Sign in to Enclavis.
- Start/stop Connect.
- Restart Connect.
- Usage.
- Diagnostics.
- Settings.
- Remove Connect.

Destructive options should not sit directly in the ordinary Home flow.

`Remove app, keep state` and `Remove app and state` should open clear confirmation ceremonies explaining exactly what remains or disappears.

Browser mode must honestly hide or disable host actions it cannot perform.

## 8. Failure and recovery states

Journey 1 should simulate all of these:

### Connect stopped

> Connect is stopped.

Primary action: **Start Connect**

Inventory counts must not pretend to be current.

### Recovering after a crash

> Connect stopped unexpectedly. I’m recovering your connections.

Show bounded progress and then either return to Home or present the exact recovery problem.

### Offline startup

Local models and connections remain represented according to their truthful state. Anything requiring the internet says `Offline`, not `Broken`.

### Credential-store unavailable

> Connect cannot securely access your saved credentials.

Actions:

- Try again.
- Open help.
- View technical details.

### Local data needs repair

Do not silently reset it.

> Connect found a problem with its local data and has stopped to protect it.

Actions:

- Repair.
- Export diagnostics.
- View details.

### Update available

A quiet secondary notification:

> A Connect update is ready.

Never automatically update agents or packages alongside Connect.

## 9. Motion

The liquid-gooey motion for Journey 1 should be:

- Launch: mark forms, then Home gently emerges.
- Primary action: selected action joins the spine and becomes the destination title.
- Inventory selection: chosen circle moves into the spine.
- Needs-attention item: selected item becomes a focused resolution panel.
- Back: the focused view returns to its exact Home position.

Reduced-motion mode replaces every morph with an immediate state change or short opacity transition.

## 10. Frontend-only scenario set

The simulator needs named Journey 1 scenarios:

```text
first-run-ready
returning-healthy
returning-needs-attention
starting-slowly
connect-stopped
recovering-after-crash
credential-store-denied
local-data-needs-repair
offline
update-available
enclavis-signed-out
enclavis-signing-in
enclavis-signed-in
browser-host-limited
reduced-motion
```

A hidden development switcher should open any scenario immediately.

## Journey 1 acceptance

Journey 1 is visually complete when a user can:

1. Open Connect and understand that it is ready.
2. Identify all five primary actions without instruction.
3. Understand what they already have.
4. Resolve or enter anything requiring attention.
5. Select every primary action and reach the correct next journey.
6. Navigate back consistently with the button, Escape and trackpad.
7. Stop and restart Connect through the simulated lifecycle.
8. Use the entire Home surface by keyboard.
9. Use it with reduced motion.
10. Understand failures without seeing daemon terminology.

The main design correction to the current build is therefore: keep the beautiful three-circle inventory, but add the five explicit product actions and make the Home state communicate readiness, attention and next steps without requiring the user to decode the interface.

---

## Journey 2 — Add models and make them available to agents

Journey 2 is: **Add models and make them available to agents.**

The user starts on Home, selects **Add models**, and completes this journey:

1. **Choose where models come from**
   - Subscription sign-in
   - API key
   - Local runtime such as Ollama
   - Router such as OpenRouter or OpenCode Go
   - Custom OpenAI-compatible endpoint

2. **Authenticate**
   - Sign in, enter a key, or confirm the local address.
   - Credentials are always masked in the prototype.

3. **Connect checks the provider**
   - Show a short checking state.
   - Report how many models were discovered.

4. **Choose model access**
   - Newly discovered models appear under the provider.
   - User enables the models they actually want exposed.
   - User can choose which attached agents may use them. If no agents are attached yet, default to “Every attached agent.”

5. **Land on the Models inventory**
   - Two views: **Providers** and **Models**.
   - Provider detail shows credential method, accounts/keys, endpoint, discovered models and agent access.
   - Model rows show provider, context window, price/plan, availability and permitted agents.

6. **Manage the connection**
   - Add another key or account.
   - Switch between API key and subscription.
   - Replace or remove credentials.
   - Enable or disable individual models.
   - Change agent access.
   - Disconnect the provider.

The prototype should also demonstrate these simulated states:

- Successful subscription sign-in
- Successful API-key connection
- Successful local-model discovery
- Invalid or expired credential
- Provider unreachable
- Local endpoint offline
- No models discovered
- Rate limit or quota exhausted
- Multiple keys/accounts with **In use**, **Spare** and **Needs attention**
- Interrupted sign-in with a clean retry path

The journey is complete when the user can say:

> “I connected a model provider, can see its available models, and understand exactly which agents can use them.”

Everything remains simulated for now. We are validating the full interaction and visual states; real credential custody, provider discovery and agent routing arrive with the later backend vertical slice. Journey 3 should then be **Attach an agent and let it use those connected models**.

---

## Journey 3 — Install or attach a coding agent and open it ready to work

Journey 3 is: **Install or attach a coding agent and open it ready to work.**

The user should go from:

> “I want to use Pi/Codex/Claude Code”

to:

> “It is installed or attached, can access my connected models and tools, and opens in my chosen folder.”

### The journey

1. **Choose an agent**

   Show the ten starter agents:

   - Pi
   - Hermes
   - Claude Code
   - Codex
   - OpenCode
   - Grok
   - Kimi Code
   - Kilo Code
   - Cursor CLI
   - Droid

2. **Connect detects its state**

   Each agent should clearly say:

   - **Installed** — attach it.
   - **Not installed** — install it.
   - **Update available** — optional, never automatic.
   - **Needs attention** — repair it.
   - **Unsupported version** — explain what is required.

3. **Install or attach**

   If Connect can install it, show:

   - Publisher and version
   - Official download source
   - Installation location
   - Signature or verified digest
   - Permissions required
   - How removal and rollback work

   If the vendor requires its own installer, Connect opens that installer and automatically detects the agent afterwards.

4. **Choose what it may access**

   Important correction: **do not ask “Which model should it use?” as one exclusive choice.**

   Connect exposes every eligible model route. The screen should instead show:

   - **Model access:** all connected models by default, or a selected subset.
   - **Starting model:** optional, only where the agent needs one initial default.
   - **Tool access:** use the default tool set or customise it.
   - **Skills:** show which compatible enabled Skills will be made available.

   The agent receives Connect’s local model and tool endpoints—not the user’s upstream credentials.

5. **Verify it**

   Show a short setup sequence:

   - Agent found or installed
   - Managed configuration written
   - Model access checked
   - Tool access checked
   - Skills discovered
   - Ready

6. **Land on the agent detail**

   The page should show:

   - Ready/attention status
   - Installed version and source
   - Installation ownership: installed by Connect or externally installed
   - Model access
   - Tool access
   - Available Skills
   - Last successful check
   - Update status
   - **Open agent pane**

7. **Open it in the Workbench**

   The user chooses a folder and clicks **Open agent pane**.

   Connect then opens or focuses the real agent terminal in that folder. If a compatible previous session exists, offer **Resume**; otherwise start a new pane.

   Herdr, launch shims, credentials and session identifiers remain hidden unless the user opens technical details.

### Management paths

The prototype should also cover:

- Change model or tool access
- Repair configuration
- Approve an update
- Roll back a failed update
- Detach without uninstalling
- Uninstall an agent that Connect installed
- Open or resume an agent pane
- Agent binary missing
- Unsupported version
- Installation permission denied
- Download or signature verification failed
- Configuration conflict
- Model check failed
- Tool check failed
- Workbench unavailable

Journey 3 is complete when the user can select an agent, install or attach it without using a terminal, and open that real agent ready to work in a selected folder. All effects remain simulated in this frontend pass.

---

## Journey 4 — Enable and manage Skills

The user goal is simple:

> “Give one or more of my agents a new written way of working.”

A Skill is a procedure the agent follows. It does not add models, connections, tools, or permissions by itself.

### 1. Entry points

The user can enter through:

- Home → **Enable Skills**
- Connections → **Skills**
- Skills inventory → **Add a skill**

The Skills inventory should show:

- Enabled
- Off
- Waiting on a connection
- Update available
- Needs attention

Each row needs the Skill name, source, short purpose, status, and which agents can use it.

### 2. Enable an existing Skill

The flow should be:

1. **Choose a Skill**
2. **Review it**
3. **Choose agents**
4. **Enable**
5. **Open Skill details**

The review screen shows:

- What the Skill does
- Where it came from
- Connections it expects
- Files and executable helpers it contains
- Compatible attached agents
- Licence, version, and digest behind “Technical details”

Unsupported agents remain visible but disabled, with a plain reason such as:

> Cursor CLI 1.7 has not yet been verified for native Skills.

The final button is **Enable it**.

### 3. Progress

Show visible progress rather than one generic spinner:

- Checking the Skill
- Saving this revision
- Adding it to selected agents
- Checking each agent
- Enabled

Because this is currently an unwired prototype, these steps can be deterministic simulations.

### 4. Skill detail

After completion, open a complete detail panel containing:

- What it does
- Source and publisher
- Version/revision
- Required connections
- Agent access
- Projection status for every selected agent
- Enabled date
- Update status

Include this honest explanation:

> A skill makes no calls of its own. Its work appears under the agent that used it.

Available actions:

- Change agent access
- Update
- Disable
- Uninstall
- Repair, when required

### 5. Missing connection

Use **Incident triage** as the example.

It requires Sentry, but Sentry has not been connected:

- The Skill may remain enabled.
- Its status becomes **Waiting on a connection**.
- Explain: “Incident triage needs Sentry, but Sentry has no key yet.”
- Offer **Connect Sentry**.
- That button begins the normal connection journey.

The Skill must never silently connect Sentry or grant itself permission.

### 6. Import from this Mac

The import route should support these prototype outcomes:

- In the browser: explain that folder access requires Connect Desktop and stop cleanly.
- In Desktop: show a folder picker.
- Validate that the folder contains `SKILL.md`.
- Preview its source, contents, referenced files, licence, digest, and executable helpers.
- Ask which compatible agents should receive it.
- Enable it through the same standard flow.

Do not expose internal “one-Skill Package” terminology to ordinary users.

### 7. Required scenarios

Journey 4 should let us deliberately demonstrate:

- Off → enabled
- Successful local import
- Missing `SKILL.md`
- Invalid Skill content
- Waiting on a connection
- No compatible attached agents
- Managed copy edited outside Connect
- Projection conflict
- Update available
- Successful update
- Failed update rolled back
- Recovery required
- Disable
- Uninstall

### Important correction to the current prototype

The existing flow is only a skeleton: choose Skill → choose agents → generic enabling spinner. Journey 4 is not complete until it adds:

- The review and provenance step
- Required-connection visibility
- Agent compatibility and disabled reasons
- Per-agent projection status
- Import validation
- Update, rollback, recovery, disable, and uninstall states

Once those interactions are implemented, I’ll review the live journey and give a direct freeze/no-freeze verdict.

---

No. The previous list covered only the new multi-profile addition.

The full Journey 5 should be:

## Journey 5 — Connect and manage apps & data

### 1. Enter and browse

- Open **Connect apps & data** from Home.
- See connected, detected, disabled, waiting and unhealthy Connections.
- Search the full catalogue by service or capability.
- Browse categories such as communication, productivity, development and data.
- Clearly distinguish:
  - Ready
  - Setup required
  - Found on this Mac
  - Needs attention
  - Unsupported

### 2. Add a first Connection

- Choose Gmail, Drive, Calendar, Linear, Slack, GitHub, an MCP server or another source.
- Connect chooses the appropriate supported method:
  - OAuth
  - API key
  - 1Password reference
  - MCP endpoint
  - OpenAPI/GraphQL address
  - Local command, where supported
  - Custom integration
- Show what Connect will request and what the Connection can do.
- Open the provider’s real authorization flow.
- Return with the exact account and workspace selected.
- Show retrieved name, verified email, avatar and workspace.
- Choose which attached agents may use it.
- Show a final plain-English approval.
- Validate credentials and discover operations.
- Finish as **Ready** only when discovery completes successfully.

### 3. Support multiple accounts

- Add Personal Google without replacing Work Google.
- Connect Gmail, Drive and Calendar independently for either identity.
- Add multiple Linear identities or workspace installations.
- Group related Connections visually beneath the verified provider identity.
- Let the user assign a friendly label and an optional agent-visible alias.
- Keep every Connection independently addressable and revocable.
- Never use a hidden “currently active account” switch.

### 4. Connection detail and management

Each Connection detail should show:

- Service and account identity.
- Workspace or organisation.
- Connection method.
- Current status and last successful check.
- Granted scopes and available operations.
- Agent access.
- Local label and agent-visible alias.
- Profile metadata provenance.
- Reauthorise.
- Enable or disable.
- Disconnect.
- Relevant diagnostics behind progressive disclosure.

### 5. Manage account groups

The Google account group may visually contain:

- Gmail
- Google Drive
- Google Calendar

But it is only a convenient grouping. Each remains a separate Connection with its own status, permissions and credentials.

The account-group surface should allow:

- Add another Google service.
- Add another Google identity.
- Inspect all services belonging to that identity.
- Update the display label.
- See when profile metadata disagrees.
- Disconnect one service or the whole visible group through explicit individual actions.

### 6. Handle permissions correctly

- Show requested OAuth scopes before authorization.
- Never request Contacts/People access merely to obtain an avatar.
- Show meaningful capability descriptions rather than abstract OAuth strings alone.
- Let the user change agent access.
- Leave advanced per-operation policy and Toolkit construction to Journey 7.
- Make it clear when a Skill or Package needs this Connection.

### 7. Reauthorise and recover

Cover:

- Expired credentials.
- Provider permission reduction.
- Missing scopes.
- User selecting the wrong account during reauthorisation.
- User selecting the wrong Linear workspace.
- Duplicate OAuth completion.
- Provider outage.
- Schema/discovery failure.
- Locked or removed 1Password item.
- Changed local executable.
- Interrupted OAuth callback.
- Lost daemon response.
- Avatar fetch or decoding failure—the Connection must still work.

### 8. Disconnect safely

- Remove local eligibility immediately.
- Remove only that Connection’s credentials and catalogue operations.
- Leave sibling Gmail/Drive/Calendar Connections working.
- Warn when provider-side revocation could affect a wider grant.
- Never claim upstream revocation succeeded when its result is unknown.
- Remove private profile/avatar data belonging only to the disconnected Connection.

### 9. Reuse the journey everywhere

The same Connection flow must open when:

- The user starts from Home.
- A Skill reports a missing Connection.
- A Package contains an inert connection recipe.
- An agent needs access to a new source.
- A Toolkit later references something not connected.

After completion, the user returns to the originating flow. No duplicate OAuth or connection wizard.

## Important correction to the current frontend

The existing [add-account.ts](/Users/owner/Developer/enclavis-connect-web/apps/web/src/flows/add-account.ts) and [ThingPanel.tsx](/Users/owner/Developer/enclavis-connect-web/apps/web/src/ui/ThingPanel.tsx) model several accounts inside one Connection with one account marked “In use.”

That is now the wrong shape. Journey 5 should replace it:

- No global active-account switch.
- Personal and Work become independently addressable Connections.
- They may be grouped visually, but never merged operationally.

For manageable implementation context, build this as two passes while keeping one Journey 5:

- **5A:** catalogue, first Connection and Connection detail.
- **5B:** multiple accounts, grouping, reauthorisation, recovery and disconnect.

---

## Journey 6 — Install and manage Packages

A Package is a reviewed bundle that can bring:

- Skills.
- Connection or model setup recipes.
- Agent-specific extensions.
- Suggested tool access and agent assignments.

It never contains credentials, creates accounts, or bypasses the normal Connection and permission flows.

### Primary journey

1. Entry

The user clicks **Install Packages** on Home or opens **Connections → Packages**.

They see:

- Installed Packages.
- Available Packages.
- Updates needing attention.
- Packages waiting for a missing Connection.
- Packages requiring recovery.
- **Add from a link** and **Choose a file**.

2. Choose a Package

Use **Research Desk** as the main happy-path example.

Show:

- Package name and icon.
- Publisher.
- Version.
- Short explanation.
- Skills included.
- Connections required.
- Compatible agents.
- Licence and source.
- Whether it contains executable helpers.

The user can also paste a GitHub, GitLab, repository, direct Package, npm-package or archive link.

3. Inspect what it brings

Before installation, show one understandable review:

- **Skills:** Web research and Meeting notes.
- **Connections:** Gmail and Google Drive.
- **Tools:** Search files, read documents, read email and draft replies.
- **Agents:** Pi and Claude Code are suggested.
- **Authority:** Read by default; ask before sending email.
- **Code:** Whether it contains helpers or agent extensions.
- **Source:** Publisher, pinned version or commit and licence.

Unsupported hooks, background services or UI extensions must be listed as unsupported—not silently installed.

4. Resolve choices

The Package proposes defaults, but the user remains in control.

The user chooses:

- Which eligible agents receive its portable Skills.
- Which exact account to use when several Connections exist—for example, work Gmail or personal Gmail.
- Whether each compatible agent gets read-only, ask-before-changes or allowed changes.
- Whether to install it enabled or disabled.

Agent-specific extensions can only target their named compatible agent.

If a required Connection does not exist, show:

> Gmail is not connected yet. This part will wait until you connect it.

The Package can open the ordinary Connection flow, but it cannot connect itself.

5. Final approval

Show everything on one final screen:

- Exact Package revision.
- Exact source and digest.
- Skills and extensions being installed.
- Exact Connections and accounts being used.
- Agents receiving access.
- Actions that always require approval.
- Unsupported or skipped contributions.

Primary actions:

- **Install & enable**
- **Install disabled**

There must not be a second hidden approval after installation begins.

6. Installation result

Show progress per contribution rather than one vague spinner:

- Package revision saved.
- Skills added to selected agents.
- Agent extension installed.
- Existing Connections linked.
- Missing Connection recipe waiting.
- Unsupported contribution skipped.

The result should never claim full success if one target failed.

7. Package detail page

After installation, show:

- Current version and update status.
- Publisher, source, licence and digest.
- Included Skills.
- Required Connections and exact selected accounts.
- Agents receiving each contribution.
- Authority level.
- Installed or skipped extensions.
- Missing requirements.
- Installation date.

A Package has no activity history of its own. Work appears under the agents, Skills and Connections it enabled.

### Management actions

The Package page must support:

- **Enable / Disable** — disabling withdraws its managed capabilities but keeps the reviewed revision.
- **Change agents** — retarget portable Skills to different eligible agent groups.
- **Change Connection account** — reuse Journey 5’s exact-Connection selection.
- **Check for updates**.
- **Review update** — show changed files, capabilities, agents and authority.
- **Recover** — repair an interrupted or conflicted installation.
- **Remove Package** — remove only Package-owned projections and records.

Updates are never automatic. If an update asks for new authority—for example, Support Desk now wants to send email—the existing version stays active until the user approves or rejects the update.

Removing a Package must not remove:

- Gmail, Slack or other Connections.
- Provider credentials.
- Coding agents.
- Unrelated Skills or configuration.
- User-created files.

### Required prototype branches

Journey 6 should visibly demonstrate:

1. **Research Desk:** successful installation with work-versus-personal Gmail selection.
2. **Data Room:** installed but waiting for PostgreSQL.
3. **Support Desk:** update blocked because it requests permission to send email.
4. **Incompatible contribution:** one extension skipped because the selected agent version cannot accept it.
5. **Recovery required:** installation stopped halfway, with an exact **Recover** action.
6. **Uninstall:** Package disappears while its Connections and agents remain.
7. **Invalid Package:** unsafe archive, changed source, unsupported code or target collision is rejected before installation.

Journey 6 is complete when a user can discover, inspect, install, manage, update, recover and remove a Package without encountering Toolkits or any second Connection, Skill, credential or permission system.

---

## Journey 7 — Control what agents can access

Journey 7 should not become another top-level section. It appears naturally in three places:

- Agent page → **Tool access**
- Connection page → **Agent access**
- Home/notifications → approvals that **Need you**

Both access pages edit the same permission. No Toolkit, binding object or separate permission system.

### Main journey

1. Open an attached agent

Open Claude Code and select **Tool access → Change**.

The user sees every available Connection with its exact account:

- Gmail · jay@enclavis.ai
- Gmail · jay@personal.dev
- Google Drive · Work
- Slack · Enclavis
- Linear · Personal

Connections that are not ready remain visible but disabled, with the reason.

2. Choose what the agent can reach

Each Connection can be on or off.

Turning it off means **No access**. Turning it on asks how far the agent may go:

- **Read only** — nothing can be written, sent or deleted.
- **Ask before changes** — reading runs normally; changes pause for approval.
- **Allow changes** — writing and sending can run; inherently dangerous actions such as deletion can still require approval.

The default should be **Ask before changes**.

3. Preserve mixed settings

If selected Connections already have different limits, show:

> Each has its own limit

Offer **Leave each as it is**. Never silently replace several different permissions with one guessed value.

4. Review the change

Before applying, show exactly:

- access being added;
- access being removed;
- permission levels changing;
- accounts that remain untouched;
- confirmation that no credentials are copied into the agent.

Then return to the agent page showing the updated summary.

5. Prove the reverse view

Open Gmail · jay@enclavis.ai and select **Agent access**.

Claude Code must already show the permission selected from the agent page. Changing it here must immediately appear on Claude Code’s Tool access page.

These are two views of one fact—not two settings kept in sync.

### Fine-grained actions

On a Connection page, the user can progressively disclose **Actions**.

Actions are searchable and grouped into understandable categories:

- Read messages
- Search files
- Create drafts
- Send email
- Delete files

Each action displays one of:

- **Runs**
- **Asks you first**
- **Blocked**

The user can change an entire category or one individual action. A stricter provider safety rule always wins. For example, Connect must not promise deletion can run freely if Gmail itself requires approval.

### Approval experience

The simulation must demonstrate an agent attempting an action marked **Asks you first**.

The approval appears under **Needs you** and shows:

- which agent is asking;
- the exact Connection and account;
- the action;
- what will change;
- the important arguments;
- **Approve once** and **Deny**.

After approval, the same waiting operation resumes. It must not start a duplicate operation.

Also demonstrate:

- denial;
- the Connection being removed while approval is waiting;
- access being narrowed while approval is waiting;
- an expired approval;
- recovery after closing and reopening the approval screen.

A policy change or disconnected account must end with a clear **Access changed** result and no simulated effect.

### Required edge cases

Journey 7 should include:

1. Two accounts from the same provider remain distinguishable.
2. An unattached agent cannot receive access.
3. A Connection that is not ready cannot be granted.
4. Removing access withdraws it immediately.
5. Blocked actions remain visible to the human but unavailable to the agent.
6. Mixed permission selections are never overwritten accidentally.
7. Editing from either side produces the same result.
8. Package-requested access appears through this same system.
9. No credentials, Packages, Skills or agent installation state are owned by this journey.
10. No Toolkit or separate access bundle is introduced.

### Journey 7 is complete when

A user can grant access from an agent, inspect and alter the same access from a Connection, configure action-level exceptions, approve a waiting action, revoke access and understand every resulting state without learning policy terminology.

Canonical grounding: [PLAN.md](/Users/owner/Developer/enclavis-connect-web/docs/PLAN.md:276), [access.ts](/Users/owner/Developer/enclavis-connect-web/apps/web/src/flows/access.ts:1), [Acts.tsx](/Users/owner/Developer/enclavis-connect-web/apps/web/src/ui/Acts.tsx:1).

Run ID: `connect-web-journey-7-scope-2026-09-01` · Grounding: grounded · Cost: local inspection only.

---

## Journey 8 — Understand usage, limits and performance

The user’s question is: **“What is using my compute and model allowance, how much is left, and is anything going wrong?”**

### 1. Enter Usage

The user clicks the Usage control near the bottom-left.

The page opens with:

- Spend today.
- Tokens today.
- Current burn rate.
- Calls today.
- Failed calls.
- Agents actively working right now.

Each live row shows:

- Agent.
- Model.
- Current activity.
- Runtime.
- Tokens consumed so far.
- A subtle live indicator.

### 2. Show model-plan limits

Display each connected subscription or API plan:

- ChatGPT, Claude, Gemini, local Ollama, etc.
- Account identity where multiple accounts exist.
- Current rolling window.
- Weekly or monthly limit.
- Reset time.
- Current consumption.
- Renewal date and price where known.

Crucially, Connect must distinguish:

- **Provider-reported** — exact information returned by the provider.
- **Measured by Connect** — calculated from calls Connect observed.
- **Estimate** — incomplete because the provider does not expose its real allowance.

Never show an invented exact “remaining” number.

### 3. Change the time window

Support:

- Today.
- Last 7 days.
- Last 30 days.
- Custom date range.

Changing the window updates every total, chart and breakdown together.

### 4. Understand where usage went

Show breakdowns by:

- Coding agent.
- Model.
- Connection/tool.

Each row should show calls, tokens, cost, latency and failures where applicable.

The user can click any row—for example, Codex—to open its detailed usage view.

### 5. Drill into one item

An Agent, Model, provider account or Connection detail should answer:

- How much did it use?
- What did it interact with?
- Which other agents/models/connections were involved?
- How fast was it?
- How often did it fail?
- Which account or plan paid for it?

From here, the user can open that item’s ordinary settings without creating a second settings system.

### 6. Inspect speed and failures

Include:

- Median time to first token.
- Slow-tail time to first token.
- Median complete-call duration.
- Slowest calls.
- Failure count and rate.

Failed calls should be selectable so the user can see when they happened and which agent, model and Connection were involved—without exposing credentials or private prompt contents.

### 7. Inspect plans

Selecting a plan shows:

- Provider and account.
- Subscription or pay-as-you-go type.
- Renewal or reset information.
- Usage covered by the subscription.
- Estimated list-price value of that usage.
- Rate limits.
- Relevant models and agents.

“Change plan” must explain that Connect cannot modify the provider’s subscription and will open the provider’s site.

### 8. Export usage

The user can export:

- CSV or JSON.
- A chosen time range.
- Either the complete call-level record or a summarized report.

The simulated prototype finishes with a truthful “Saved to Downloads” result. Real filesystem writing comes during backend wiring.

### Required alternative states

Journey 8 should also demonstrate:

- No usage yet.
- No work running right now.
- Local-only usage with no monetary cost.
- Provider limit unavailable.
- Partially observed usage.
- Nearing a limit.
- Limit apparently exhausted.
- Offline mode.
- Connect stopped.
- Failed usage export.
- Reduced-motion mode.

### Ownership rule

All numbers must be derived from one canonical simulated call history. Charts, totals, plans and drill-downs must not maintain separate copies that can disagree.

Liquid motion can carry the Usage button into the page and expand drill-downs from the selected row. Reduced-motion mode must perform immediate state changes with no morphing.

After Journey 8, Journey 9 should cover operating Connect itself: account, diagnostics, updates, start/stop/restart, recovery and removal.

---

## Journey 9 — Operate, recover and remove Connect

This journey is about Connect itself, not the models, agents or Connections inside it.

The user should be able to understand whether Connect is healthy, restart it, recover from problems, install a Connect update, export diagnostics and safely remove it.

### 1. Open the application menu

The bottom `…` control opens one liquid menu containing:

- Enclavis account
- Stop Connect or Start Connect
- Restart Connect
- Usage
- Diagnostics
- Settings
- Remove Connect

The menu should show disabled host-only actions honestly when viewed somewhere that cannot control the local app.

### 2. Stop Connect

Before stopping, explain:

- Agents temporarily lose their Connect models and Connections.
- Running agent work may stop.
- Nothing is deleted.
- Models, credentials, Connections, Skills, Packages and agent configuration remain.

After confirmation:

- Home visibly becomes `Stopped`.
- Inventory remains visible but inactive.
- The primary recovery action is `Start Connect`.

### 3. Start Connect again

Starting should replay the existing liquid boot sequence:

1. Interface folds back into the Enclavis mark.
2. Connect starts.
3. A short status appears only if startup takes long enough.
4. Everything unfolds again.
5. Status returns to `Ready`.

No separate loading dashboard.

### 4. Restart Connect

Explain before restarting:

- Current agent operations may be interrupted.
- Nothing in the user’s setup is removed.
- Connect should return automatically.

Show:

- Restarting state
- Slow-start explanation when necessary
- Ready result
- A useful recovery action if restart fails

### 5. Handle a Connect update

An available update appears on Home and inside `Needs you`.

The review should show:

- Current version
- New version
- What changed, in plain English
- Source and signature status
- Whether Connect must restart
- Explicitly state that models, agents, Skills and Packages are not being updated with it

Actions:

- `Install update`
- `Later`

Simulated endings:

- Updated successfully and restarted
- Download failed
- Signature invalid — installation blocked
- Installation interrupted — previous version restored
- Update installed but restart failed

### 6. Diagnostics

Diagnostics should contain technical information only here, behind progressive disclosure:

- Overall health
- Connect version and build
- Local daemon status
- Local address and port
- Start time
- Database location and health
- Credential-store health
- Agent attachment count
- Model and Connection health summary
- Last meaningful error
- Copyable support identifier

Primary action: `Export diagnostics`.

Explain that the export contains versions, timings and redacted errors, but never credentials, file contents, prompts or agent messages.

Include export success and failure states.

### 7. Recovery states

Create complete simulated states for:

- Connect is starting slowly
- Daemon stopped unexpectedly
- Local port is already occupied
- Credential store denied access
- Database could not be read
- Database recovery available
- This Mac is offline
- Connect restarted but one component remains unhealthy

Each state must say:

- What happened
- What still works
- What is unavailable
- Whether data is safe
- The single recommended next action
- Technical details behind disclosure

Never silently erase or reset state to recover.

### 8. Remove Connect

`Remove Connect` must first ask:

- `Remove the app, keep my setup`
- `Remove everything`

Keep setup explains:

- The app is removed.
- Credentials, Connections and agent settings remain.
- Reinstalling restores the setup.

Remove everything explains:

- The app and all Connect-owned local state are deleted.
- Credentials and managed agent configuration are removed.
- User-owned agent installations, project files and external Skills remain.
- This cannot be undone.

The destructive path needs a final strong confirmation. Do not use a vague generic confirmation modal.

### 9. Motion

Use the liquid behaviour for:

- Menu emerging from the `…` control
- Stop/start folding and unfolding
- Diagnostics opening from the menu
- Update review expanding from its Home notice
- Removal choice separating into two visibly different paths

The motionless accessibility state should change everything immediately while retaining the same hierarchy and status feedback.

### Required prototype scenarios

- Ready
- Stopped
- Starting normally
- Starting slowly
- Restart succeeded
- Restart failed
- Update available
- Update installed
- Update rolled back
- Invalid update blocked
- Offline
- Credential-store denied
- Database recovery required
- Diagnostics exported
- Diagnostics export failed
- Remove app while keeping setup
- Remove everything
- Browser cannot perform host-only action

The key rule: Journey 9 must not create a second Control or lifecycle system. Home, the application menu and Diagnostics are three views of the same Connect health and lifecycle state.

---

## Journey 10 — Enclavis Account and hosted resources

This should be the final feature journey for the current Connect prototype. Afterward, do one product-wide consistency and accessibility pass rather than inventing Journey 11 functionality.

### Important correction first

The current generic **Settings → Your own apps** design conflicts with the plan.

Provider registration belongs inside the ordinary Connection journey because `Connections` owns OAuth setup. Connect should not have a second app-registration system.

For example:

- If Microsoft needs a user-owned public client ID, show **Setup required** inside Microsoft’s Connection flow.
- Show the exact redirect address and provider instructions.
- Accept only fields that provider’s certified adapter supports.
- Never claim Connect holds a client secret when the flow never collected one.
- If a provider requires an unsupported confidential client, say it is unavailable rather than pretending an app ID is sufficient.

Remove the generic `Your own apps` registry and its duplicate lifecycle. Keep Settings only when genuine product preferences have been defined.

### 1. Begin signed out

The application menu says **Sign in to Enclavis**.

Opening it shows:

- Connect works fully without an account.
- Local models, agents, Skills, Connections and Packages remain available.
- Signing in adds hosted models, managed integrations and remote execution.
- Only work deliberately sent to a hosted resource leaves the Mac.
- Local credentials and files are not uploaded merely because the user signs in.

Primary action: **Sign in**.

### 2. Hand off to the system browser

After pressing Sign in:

- Connect opens the public Enclavis sign-in page in the system browser.
- Connect changes to **Waiting for your browser**.
- The user can choose **Open browser again** or **Cancel**.
- The window must remain useful; local resources continue working.

The prototype needs these outcomes:

- Successful sign-in.
- User cancelled.
- Sign-in expired.
- Browser could not open.
- Hosted environment is temporarily unavailable.
- Account needs authentication again.

### 3. Return successfully

After the browser returns:

- Show the account name, email and avatar when provided.
- State that the account is connected.
- Hosted resources appear beside local resources.
- Every hosted item carries a subtle **Enclavis** authority label.
- Existing local items do not move, disappear or become “Enclavis” resources.
- Inventory counts update honestly.

Do not create separate “cloud models” or “cloud Connections” pages. They appear in the existing Models and Connections surfaces.

### 4. Use a hosted resource

The user can open a hosted model or integration and grant it to an agent through the same Agent Access controls already designed.

The user should see:

- Who provides the resource.
- Whether execution is local or hosted.
- What information may leave the Mac.
- Which agents can use it.
- Whether approval is required.

There must be no second hosted-access policy system.

### 5. Handle reauthentication

If the account expires:

- Local Connect remains operational.
- Hosted resources become unavailable rather than silently rerouting.
- Home shows **Sign in again to use Enclavis resources** before routine approvals that depend on them.
- Agents using local resources continue unaffected.
- Agents relying only on a hosted resource clearly show what they have lost.

Actions:

- **Sign in again**
- **Leave it for now**

### 6. Sign out safely

The Account page provides **Sign out**.

Before signing out, explain:

- Hosted resources will immediately become unavailable.
- Local models, Connections, Skills, Packages and agent attachments remain.
- Active work using hosted resources may stop.
- Nothing is deleted from the user’s Enclavis Account.

If hosted work is currently active, name the affected agents or operations.

After sign-out:

- Hosted resources disappear from eligible inventories.
- Local resources remain unchanged.
- The menu returns to **Sign in to Enclavis**.
- No agent configuration is silently rewritten.
- Connect does not silently substitute a different model.

### 7. Provider-specific setup

When a Connection requires a user-owned OAuth client:

1. The provider card says **Setup required**.
2. Opening it explains why.
3. Connect provides the exact provider instructions and redirect address.
4. The user enters only the fields certified for that provider.
5. Connect verifies the registration.
6. The normal Connection authorization journey resumes.
7. Removing that configuration affects only Connections that depend on it.

This remains part of Connections, not a separate Settings-owned registry.

### Required Journey 10 scenarios

Add deterministic prototype states for:

- `enclavis-signed-out`
- `enclavis-signing-in`
- `enclavis-signed-in`
- `enclavis-signin-cancelled`
- `enclavis-signin-expired`
- `enclavis-browser-unavailable`
- `enclavis-reauth-required`
- `enclavis-hosted-unavailable`
- `enclavis-signout-impact`
- `provider-setup-required`
- `provider-public-client-saved`
- `provider-registration-unsupported`

### Journey 10 is complete when

A user can understand and exercise the entire optional-account lifecycle without believing that an Enclavis Account is required for local Connect. Hosted resources must join the existing inventories and access system, while provider-specific OAuth setup remains inside Connections with no generic app-registration twin.

---

## Journey 11 — Product-wide consistency and accessibility review

This is a review checkpoint, not a new feature journey. It checks the complete Connect mock after Journey 10 for consistent language, interaction semantics, keyboard behavior, focus recovery, host/account clarity, and structural compliance.

### Review scope

The fresh review covers:

- Home;
- Agents;
- Connections;
- Models;
- Usage and custom date ranges;
- the application menu and Diagnostics;
- provider and hosted-resource detail views; and
- attention/approval flow, including Escape recovery.

### Recovered acceptance result

Passing areas:

- Home shell and navigation;
- Connections row semantics;
- provider and hosted-resource naming;
- Escape focus recovery;
- count wording and scope clarity; and
- typecheck, production build, architecture guard, and browser console checks.

Remaining blocker:

- `Connect.tsx` remains 998 lines, exceeding the repository’s 800-line structural limit.

Journey 11 therefore remains a review result with one structural follow-up, not a new product capability. No backend wiring is inferred from this frontend-only mock review.

Source: current Connect UI transcript `01a06126-5906-7843-9a9d-082d1d3171c1`, including the recovered Journey 11 review result and `REVIEW-3.md` reference.

---

## Journey 12 — Local Workbench

Status: next planned journey after Journey 11.  
Source: [C3H — Local Workbench](/Users/owner/Developer/enclavis-connect-web/docs/PLAN.md:1278).

This is a product journey specification only. It does not authorize implementation.

## Purpose

Let the user select a real project folder and open an attached, certified coding agent in a focused Herdr pane without needing to understand:

- Herdr;
- PATH configuration;
- Connect grants;
- terminal commands;
- native session identifiers; or
- agent-specific launch details.

Connect composes the experience. Herdr remains the owner of workspaces, tabs, panes, processes, terminals and native sessions.

## Preconditions

1. Connect is installed and running.
2. The agent is already attached through the ordinary `AgentAccess` lifecycle.
3. The attachment is active and its model/tool canaries have passed.
4. A separately installed, exact supported Herdr version is detected.
5. The agent and Herdr version combination exists in the certified compatibility matrix.
6. The user is operating through the packaged Desktop, not the browser prototype.

Beta does not bundle, download, update or remove Herdr.

## Main journey

### 1. Attach an agent

The user attaches a supported coding agent through the normal agent flow.

Connect:

- detects the exact binary and version;
- prepares the attachment;
- shows the redacted Connect-owned configuration changes;
- obtains approval;
- applies only the managed fragment;
- runs the model and MCP canaries; and
- activates the attachment generation only when both pass.

Workbench cannot create or repair an attachment as a side effect.

### 2. Select a project

The user chooses **Open agent pane**.

Connect opens the native macOS folder picker. The user selects a real repository, including paths containing spaces or shell metacharacters.

The picker returns a short-lived, daemon-bound folder capability. The browser must never supply an arbitrary raw filesystem path.

### 3. Validate the folder

Connect validates that the capability is:

- current;
- issued to the correct daemon;
- canonicalizable;
- still present;
- a directory;
- readable; and
- not replaced by a symlink or another object.

Invalid folders fail visibly before any process starts.

### 4. Detect Herdr

Connect verifies the separately installed Herdr build by content or code-signing identity.

Name-only or PATH-only detection is insufficient.

Connect must report the exact state:

- supported;
- missing;
- incompatible;
- protocol unsupported;
- corrupt;
- tampered;
- stopped; or
- unavailable.

Connect does not start a hidden second Herdr beside an incompatible running instance.

### 5. Inspect the live Herdr projection

Connect asks Herdr for its current workspace, tab and pane projection.

It does not reconstruct this state from Connect’s database.

The result may show:

- one compatible pane already open;
- no matching pane;
- an ambiguous match;
- an incompatible native session; or
- an unavailable Herdr response.

### 6. Focus or create the pane

For one exact compatible match, Connect focuses the existing Herdr-owned pane.

If there is no match, Connect asks Herdr to create the workspace, tab or pane.

The result is one of:

- `focused`;
- `started`;
- `resumed`;
- `fresh_start`;
- `unavailable`;
- `unsupported`; or
- `unknown`.

Connect never guesses between ambiguous panes and never stores a preferred duplicate.

### 7. Launch the real agent

Herdr launches the actual certified agent through its official structured launcher seam.

Connect supplies:

- one stable absolute dispatcher path;
- typed agent identity;
- typed argument arrays;
- the exact certified executable locator; and
- the active attachment generation.

There is no shell interpolation, arbitrary command string, ambient-PATH resolution or direct-binary fallback.

The agent retains Herdr’s normal PTY, working directory and argument handling.

### 8. Discover project-local Skills

If the selected repository contains a Skill in a documented project-local root, Connect discovers it automatically after the ordinary folder-open action.

It shows:

- the Skill name;
- exact source;
- project scope;
- digest;
- files;
- executable helpers;
- which agents already see it; and
- whether the exact agent version is eligible for managed projection.

Connect does not ask the user to locate the Skill folder.

The Skill remains project-scoped. It must not appear in unrelated projects or personal/global targets unless the user explicitly chooses a scope-changing installation.

### 9. Use the live pane

The user completes:

- one real model exchange; and
- one harmless MCP invocation.

Both use the existing Connect attachment and normal Catalogue/access-policy path.

Workbench does not introduce another credential, policy, catalogue, invocation or session system.

### 10. Focus the same pane again

While the agent is live, the user clicks **Open agent pane** again.

Connect re-queries Herdr and focuses the same pane. It must not create a duplicate process, workspace, tab or pane.

If Herdr reports multiple possible matches, Connect reports the ambiguity and asks the user to resolve it.

### 11. Resume a native session

The user stops the agent after a native session has been established.

Then the user restarts Herdr and Connect independently and selects **Open agent pane** again.

For a certified leaf, the journey must prove that:

1. Herdr supplies the exact native resume arguments;
2. those arguments pass through the official structured launcher;
3. Connect obtains one fresh held attachment grant;
4. the same native session resumes; and
5. the grant is released when the process exits.

If native resume is unavailable, the product says **Start a new session**. A new-session fallback cannot be described as resume.

### 12. Revoke access

The user detaches or revokes the agent while its pane is stopped.

The next resume attempt is denied.

If `connectd` is killed while the agent is live, the existing attachment-grant lifecycle terminates according to `AgentAccess`. Restarting Connect must not mint access merely from Herdr state.

## Required failure branches

Journey 12 must visibly handle:

- expired folder capability;
- missing or replaced folder;
- selected item is not a directory;
- folder access denied;
- Herdr not installed;
- Herdr incompatible;
- unsupported Herdr protocol;
- inactive attachment;
- ambiguous workspace or pane;
- missing native session;
- incompatible native session;
- ambiguous native session;
- agent or Herdr version drift;
- focus failure;
- lost Herdr response;
- unknown open outcome;
- missing, corrupt or tampered Herdr;
- an incompatible Herdr already running;
- moved, unreadable or remote-mounted folders;
- symlink-swapped folders;
- malicious executable earlier in PATH;
- agent binary replacement after attachment;
- forged agent kind or arguments;
- browser-originated raw-path launch; and
- Herdr API unavailability.

Every branch must fail closed without:

- launching a duplicate process;
- changing global PATH;
- mutating unrelated agent configuration;
- executing an arbitrary shell command;
- leaking credentials;
- persisting copied Herdr state; or
- fabricating a successful pane/session state.

## Browser boundary

The shared browser UI may display Workbench status and hand off to Desktop.

It cannot:

- open a local folder;
- submit a raw filesystem path;
- launch Herdr;
- launch an agent;
- control a native pane; or
- receive a local process capability.

The browser result is `unsupported_host`.

## Ownership boundaries

| Concern | Owner |
|---|---|
| Workspace, tab, pane, process, terminal and native session | Herdr |
| Agent installation and attachment generation | AgentAccess |
| Model/tool routing and access policy | Connect, Catalogue and AgentAccess |
| Folder capability | Tauri/native host plus Connect |
| Workbench composition | One internal `HerdrHost` |
| Project-local Skill observation | Existing AgentAccess native-Skill observation |
| Skill installation/projection | Packages plus AgentAccess |
| Durable Connect state | Existing Connect owners only |

Connect must not add:

- a Workbench database table;
- a copied Herdr state model;
- a generic terminal-host abstraction;
- a second pane UI;
- a plugin system;
- a Herdr integration database;
- a separate credential;
- a Workbench session registry; or
- a second policy or invocation owner.

## Removal journey

The user removes Herdr and the Connect Workbench integration.

The proof must show:

- ordinary Connections still work;
- Catalogue and invocation still work;
- Packages still work;
- Desktop and CLI still work;
- attached agents still work;
- no Workbench row remains;
- no copied Herdr configuration remains;
- no dispatcher remains;
- no plugin or background process remains; and
- Connect never started, watched or polled Herdr before the user selected **Open agent pane**.

## Closure evidence

Journey 12 can close only with a fresh `C3H-LIVE` bundle containing:

- exact Connect, Herdr and agent artifact hashes;
- native folder-picker evidence;
- browser denial evidence;
- project-local Skill discovery and scope evidence;
- Herdr workspace/pane API transcript;
- focus, first-start and resume process lineage;
- dispatcher and executable identities;
- attachment-grant lifecycle;
- real model output;
- harmless MCP output;
- lost-response reconciliation;
- restart and revocation proof;
- credential and bearer-token absence checks;
- adversarial folder and argument tests;
- SQLite inspection proving no copied Workbench truth; and
- complete Herdr removal proof.

The current plan also records an important limitation: the reference Herdr 0.8.2 build does not yet provide the required documented structured executable override and does not support OpenClaw for this claim. Therefore Journey 12 may only claim the exact certified Connect × Herdr × agent intersection that passes live proof—not all attached agents.

## Deliberate boundary

This file is a documentation consolidation only. It does not represent backend implementation, live acceptance, or authorization to modify product code.
