import { attendOf, NEXT_VERSION, troubleOf } from "./connect";
import { setAgent } from "./agent-state";
import { setSkill } from "./skill-state";
import { SECTIONS } from "./sections";
import { hostedIn, hostWell, WHO } from "./enclavis";
import { ACTS } from "./act-catalogue";
import { countActs } from "./acts";
import { NEEDS_CLIENT } from "./registration";
import { scopesFor } from "./links";
import { SECTION_KEYS } from "./types";
import { homeMarks, linkIn, sayIn } from "./world";
import type { Attend, Stage, World } from "./types";
import { THIS_MAC, THIS_MAC_UP, YOUR_MAC } from "./platform";

/* ==================== the states Home can be in ====================
   Everything Journey 1 has to prove is a failure, a wait or a way in, and
   none of them can be produced on demand from a real machine. So each one is
   written down here as a named stage, and the switcher opens any of them at
   once. A stage is the whole truth about the window except for what is in it:
   how Connect is doing, what wants the user, who they are signed in as, and
   whether the host can do what the buttons promise.

   Writing them down is also the check. A failure state that has no words in
   this file has no words on screen either, and a reviewer can read the whole
   set in one sitting instead of hunting for the branch that produces it. */

/* ---------------- the things that can want you ---------------- */

const SIGN_IN_AGAIN: Attend = {
  id: "openai-signin",
  title: "OpenAI has stopped accepting one of your keys",
  body: "The key ending 4a1f was accepted and is no longer. OpenAI still answers on a spare, and that spare is the last one working.",
  level: "Degraded",
  act: "Replace the key",
  to: { open: "models", detail: "OpenAI" },
  detail: "api.openai.com answered 401 to the key ending 4a1f at 09:12 today.",
  logo: "openai.svg",
};

const OLLAMA_GONE: Attend = {
  id: "ollama-gone",
  title: "Ollama is no longer reachable",
  body: `The four models on ${THIS_MAC} cannot answer. Nothing is lost. Ollama is most likely not running.`,
  level: "Degraded",
  act: "Try it again",
  to: { open: "models", detail: "Ollama" },
  detail: "No answer from http://127.0.0.1:11434 after 5 seconds, last tried 2 minutes ago.",
  logo: "ollama.svg",
};

const PACKAGE_WANTS_MORE: Attend = {
  id: "support-desk-4",
  title: "Support Desk 4.0 asks to send email as you",
  body: "The version you have cannot. The update will not install until you decide.",
  level: "Waiting",
  act: "Read what changed",
  to: { open: "packages", detail: "Support Desk" },
  detail: "Northwind Labs, published 21 August 2026. New authority: send mail on behalf of the signed in account.",
  icon: "packages",
};

const APPROVAL_WAITING: Attend = {
  id: "slack-approval",
  title: "Slack is connected but waiting on you",
  body: "It can do nothing at all until you say what it may do. You stopped partway through.",
  level: "Waiting",
  act: "Finish it",
  to: { open: "connections", detail: "Slack" },
  mark: "slack.com.jpg",
};

const SENTRY_NO_KEY: Attend = {
  id: "sentry-key",
  title: "Incident triage is waiting on Sentry",
  body: "The skill is enabled and Sentry has no key, so it does nothing when it is asked.",
  level: "Waiting",
  act: "Add a key",
  to: { open: "connections", detail: "Sentry" },
  mark: "sentry.io.ico",
};

/* ---------------- the ways an agent goes wrong ---------------- */

/* Each of these is a check that has already run and failed. The stage it
   belongs to also arms the same failure inside the flow, so pressing the
   button on the band walks into the wall the band describes rather than into
   a working install. Without one of these a scenario set a mood that nothing
   on screen could reach, and choosing it looked like nothing had happened. */
const AGENT_TROUBLE: Record<string, Attend> = {
  missing: {
    id: "kilo-missing",
    title: "Kilo Code is not where Connect expects it",
    body: "The command it was installed as answers nothing. Connect has changed nothing and will install it again if you ask.",
    level: "Waiting",
    act: "Install it again",
    to: { open: "agents", detail: "Kilo Code" },
    detail: "Nothing at /opt/homebrew/bin/kilo. Last seen there on 2 August.",
    logo: "kilocode.svg",
  },
  old: {
    id: "cursor-old",
    title: `The Cursor CLI on ${THIS_MAC} is too old to drive`,
    body: "Cursor's own installer put it there. That version cannot read the config Connect writes, so it would get no models and no tools.",
    level: "Degraded",
    act: "Look again",
    to: { open: "agents", detail: "Cursor CLI" },
    detail: "Found an older build at ~/.local/bin/cursor-agent. Connect needs 2026.8.1 or later to write a managed config.",
    logo: "cursor.svg",
  },
  denied: {
    id: "droid-denied",
    title: `${THIS_MAC_UP} refused the last install`,
    body: "Droid was not installed and nothing was left behind. The folder it writes to is not yours to write to.",
    level: "Blocked",
    act: "Try it again",
    to: { open: "agents", detail: "Droid" },
    detail: "Permission denied writing to ~/.factory/bin. The installer stopped before it copied anything.",
    logo: "factory.svg",
  },
  /* A half written file is not a config somebody edited, and it is not a
     download that failed to arrive. The program is there and will not run. */
  damaged: {
    id: "droid-damaged",
    title: `Droid is on ${THIS_MAC} and will not run`,
    body: "The file is there and the Mac refuses to start it. Connect can fetch it again.",
    level: "Blocked",
    act: "Install it again",
    to: { open: "agents", detail: "Droid" },
    detail: "~/.factory/bin/droid is 41 bytes and is not an executable. The last download was cut short.",
    logo: "factory.svg",
  },
  unsigned: {
    id: "kilo-unsigned",
    title: "Connect could not verify the Kilo Code download",
    body: "The file did not match what the publisher says it should be, so Connect threw it away rather than run it.",
    level: "Blocked",
    act: "Read what happened",
    to: { open: "agents", detail: "Kilo Code" },
    detail: "Digest mismatch on the download from registry.npmjs.org. The file was deleted and nothing was run.",
    logo: "kilocode.svg",
  },
  clash: {
    id: "grok-clash",
    title: "Grok Build's settings were changed outside Connect",
    body: "Something edited its configuration by hand. Connect will not overwrite your edit without being asked.",
    level: "Waiting",
    act: "Compare and decide",
    to: { open: "agents", detail: "Grok Build" },
    detail: "~/.grok/config.json changed at 08:41. Connect last wrote it on 4 June.",
    logo: "grokbuild.svg",
  },
  "no-model": {
    id: "codex-no-model",
    title: "Codex cannot reach any of your models",
    body: "It is set up and it answers, and every route Connect gave it came back empty. It can do no work until this is settled.",
    level: "Blocked",
    act: "Check it again",
    to: { open: "agents", detail: "Codex" },
    detail: "The model check timed out on every allowed route. Connect changed nothing.",
    logo: "openai.svg",
  },
  "no-tool": {
    id: "codex-no-tool",
    title: "Codex cannot reach your connections",
    body: "It can still think. It cannot touch anything you connected, so any work that needs Slack or GitHub will fail.",
    level: "Degraded",
    act: "Check it again",
    to: { open: "agents", detail: "Codex" },
    detail: "The tool check failed on every connection. Model access is unaffected.",
    logo: "openai.svg",
  },
  roll: {
    id: "codex-roll",
    title: "The Codex update would not start, so Connect put the old one back",
    body: "Nothing about your setup changed. The version you were on is running and the update is still waiting.",
    level: "Waiting",
    act: "Try the update again",
    to: { open: "agents", detail: "Codex" },
    detail: "The new binary exited before it answered. The kept copy was restored at 09:04.",
    logo: "openai.svg",
  },
  "no-bench": {
    id: "claude-no-bench",
    title: "Claude Code would not open in a folder",
    body: "The harness is fine. The window it opens in did not come up, so nothing is running and nothing was lost.",
    level: "Waiting",
    act: "Try opening it",
    to: { open: "agents", detail: "Claude Code" },
    detail: "The terminal Connect asked for did not answer within 10 seconds.",
    logo: "claude.svg",
  },
};

/* ---------------- the stages ---------------- */

const base = {
  wait: 0,
  attend: [] as Attend[],
  signed: "out" as const,
};

export const STAGES: Stage[] = [
  {
    ...base, key: "first-run-ready", title: "First run, ready",
    health: "Ready", empty: true,
  },
  {
    ...base, key: "returning-healthy", title: "Returning, healthy",
    health: "Ready", signed: "in", who: "jay@enclavis.ai",
  },
  {
    ...base, key: "returning-needs-attention", title: "Returning, needs attention",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai",
    attend: [SIGN_IN_AGAIN, OLLAMA_GONE, APPROVAL_WAITING, AGENT_TROUBLE["clash"]!, PACKAGE_WANTS_MORE, SENTRY_NO_KEY],
  },
  {
    /* Slow enough that saying nothing would look broken. The words only
       arrive after a second, so a normal launch never shows them. */
    ...base, key: "starting-slowly", title: "Starting slowly",
    health: "Starting", wait: 6000, trouble: "slow-start",
    because: "This is taking longer than usual. Connect is checking what it left running.",
  },
  {
    ...base, key: "connect-stopped", title: "Connect stopped",
    health: "Stopped", stale: true,
    because: "Your harnesses have no models and no connections until you start it again.",
  },
  {
    ...base, key: "recovering-after-crash", title: "Recovering after a crash",
    health: "Recovering", progress: 0.62,
    because: "Putting your connections back.",
  },
  {
    ...base, key: "credential-store-denied", title: "Credential store denied",
    health: "Needs attention", trouble: "store-denied",
    because: "Nothing that needs a key will work until this is settled.",
  },
  {
    ...base, key: "local-data-needs-repair", title: "Records cannot be read",
    health: "Needs attention", trouble: "data-unreadable", stale: true,
    because: "Connect has stopped itself rather than write over records it cannot read.",
  },
  {
    ...base, key: "database-recovery-required", title: "Records can be repaired",
    health: "Needs attention", trouble: "data-repairable",
    because: "One index is damaged. Everything else was read back whole.",
  },
  {
    ...base, key: "daemon-stopped-unexpectedly", title: "Connect stopped on its own",
    health: "Stopped", trouble: "daemon-stopped", stale: true,
    because: "Your harnesses have no models and no connections until you start it again.",
  },
  {
    ...base, key: "port-already-used", title: "Local port already in use",
    health: "Needs attention", trouble: "port-taken", stale: true,
    because: "Connect cannot listen on its address, so nothing can reach it.",
  },
  {
    ...base, key: "restart-one-part-unhealthy", title: "Restarted, one part unhealthy",
    health: "Needs attention", trouble: "part-unhealthy", signed: "in", who: "jay@enclavis.ai",
    because: "Everything came back except one connection.",
  },
  {
    ...base, key: "offline", title: "Offline",
    health: "Ready", offline: true, trouble: "offline", signed: "in", who: "jay@enclavis.ai",
    because: `${THIS_MAC_UP} is offline. What runs here still runs.`,
  },
  {
    ...base, key: "restart-succeeded", title: "Restart succeeded",
    health: "Ready", signed: "in", who: "jay@enclavis.ai",
  },
  {
    ...base, key: "restart-failed", title: "Restart failed",
    health: "Stopped", trouble: "daemon-stopped", restartFails: true, stale: true,
    because: "Connect stopped and did not come back.",
  },
  {
    ...base, key: "update-available", title: "Update available",
    health: "Ready", signed: "in", who: "jay@enclavis.ai",
    update: "It updates Connect itself. Your models, harnesses, skills and packages are not touched.",
  },
  {
    ...base, key: "update-installed", title: "Update installed",
    health: "Ready", signed: "in", who: "jay@enclavis.ai",
    because: `Connect ${NEXT_VERSION} is running. Nothing else was updated with it.`,
  },
  {
    ...base, key: "remove-keep-setup", title: "Remove the app, keep the setup",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", removing: "keep",
  },
  {
    ...base, key: "remove-everything", title: "Remove everything",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", removing: "all",
  },
  {
    ...base, key: "update-download-failed", title: "Update: download failed",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", updateEnd: "download",
    update: "It updates Connect itself. Your models, harnesses, skills and packages are not touched.",
  },
  {
    ...base, key: "update-signature-invalid", title: "Update: signature invalid, blocked",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", updateEnd: "signature",
    update: "It updates Connect itself. Your models, harnesses, skills and packages are not touched.",
  },
  {
    ...base, key: "update-rolled-back", title: "Update: interrupted, rolled back",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", updateEnd: "interrupted",
    update: "It updates Connect itself. Your models, harnesses, skills and packages are not touched.",
  },
  {
    ...base, key: "update-restart-failed", title: "Update: installed, restart failed",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", updateEnd: "restart",
    update: "It updates Connect itself. Your models, harnesses, skills and packages are not touched.",
  },
  {
    ...base, key: "diagnostics-exported", title: "Diagnostics exported",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", opens: "diagnostics",
  },
  {
    ...base, key: "diagnostics-export-failed", title: "Diagnostics: export would not write",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", doctorFail: true, opens: "diagnostics",
  },
  /* The whole life of an optional account. Connect is having an ordinary day
     in every one of them, because that is the claim: none of this is a gate.
     The first six open the account page, since that is the surface each one
     is about. The two that go wrong while signed in open on Home instead, so
     that what they say can be read where everything else that wants you is
     said. */
  {
    ...base, key: "enclavis-signed-out", title: "Enclavis signed out",
    health: "Ready", signed: "out", opens: "account",
  },
  {
    ...base, key: "enclavis-signing-in", title: "Enclavis waiting for the browser",
    health: "Ready", signed: "pending", opens: "account",
  },
  {
    ...base, key: "enclavis-signed-in", title: "Enclavis signed in",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", opens: "account",
  },
  {
    ...base, key: "enclavis-signin-cancelled", title: "Enclavis sign in cancelled",
    health: "Ready", signed: "out", account: "cancelled", opens: "account",
  },
  {
    ...base, key: "enclavis-signin-expired", title: "Enclavis sign in expired",
    health: "Ready", signed: "out", account: "expired", opens: "account",
  },
  {
    ...base, key: "enclavis-browser-unavailable", title: "Enclavis browser would not open",
    health: "Ready", signed: "pending", account: "no-browser", opens: "account",
  },
  {
    ...base, key: "enclavis-reauth-required", title: "Enclavis needs signing in again",
    health: "Ready", signed: "in", account: "reauth", who: "jay@enclavis.ai",
  },
  {
    ...base, key: "enclavis-hosted-unavailable", title: "Enclavis hosted side unavailable",
    health: "Ready", signed: "in", account: "hosted-down", who: "jay@enclavis.ai",
  },
  {
    ...base, key: "enclavis-signout-impact", title: "Enclavis signing out",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", opens: "account",
  },
  /* The one provider that will only take an app of yours, before and after
     you make one, and the one that will take nothing Connect can hold. All
     three are connections, opened where connections live. */
  {
    ...base, key: "provider-setup-required", title: "Provider needs an app of your own",
    health: "Ready", signed: "in", who: "jay@enclavis.ai",
    shows: { key: "connections", name: "Slack" },
  },
  {
    ...base, key: "provider-public-client-saved", title: "Provider app registered",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", setup: "Slack",
    shows: { key: "connections", name: "Slack" },
  },
  {
    ...base, key: "provider-registration-unsupported", title: "Provider cannot be registered",
    health: "Ready", signed: "in", who: "jay@enclavis.ai",
    shows: { key: "connections", name: "Zoom" },
  },
  {
    ...base, key: "browser-host-limited", title: "Browser, host limited",
    health: "Ready", limited: true, signed: "in", who: "jay@enclavis.ai",
    because: `This is Connect in a browser. Starting, stopping and removing belong to the app on ${YOUR_MAC}.`,
  },
  /* The five ways adding a provider ends badly. Connect is otherwise having
     an ordinary day in all of them: what is written down here is what the
     next provider check finds, so each failure can be stood in rather than
     described. Sign in interrupted is not among them, because a handoff can
     be stopped by hand on any of these and says so where it happens. */
  {
    ...base, key: "credential-rejected", title: "Adding a provider: credential rejected",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", check: "rejected",
  },
  {
    ...base, key: "provider-unreachable", title: "Adding a provider: unreachable",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", check: "unreachable",
  },
  {
    ...base, key: "local-endpoint-offline", title: "Adding a provider: local endpoint offline",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", check: "silent",
  },
  {
    ...base, key: "no-models-found", title: "Adding a provider: no models found",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", check: "empty",
  },
  {
    ...base, key: "quota-exhausted", title: "Adding a provider: quota exhausted",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", check: "limited",
  },
  /* The eight ways an agent ends badly. Connect is otherwise having an
     ordinary day in all of them, so each is stood in by doing the thing that
     fails rather than by being described: install one, check one, open one.
     Three of them are found before an install ever starts, which is why they
     are separate scenarios and not one called "install failed". */
  {
    ...base, key: "agent-binary-missing", title: "Harness: binary missing",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "missing",
    attend: [AGENT_TROUBLE["missing"]!],
    agents: {
      "Kilo Code": {
        install: "Missing", meta: "Was here \u00b7 nothing at that path now",
        say: {
          "Installed by": "Connect, on 2 August",
          "Would land at": ["Found at", "/opt/homebrew/bin/kilo"],
          "Model access": "Nothing until it is here again",
          "Tool access": "Nothing until it is here again",
          Skills: "Nothing until it is here again",
          "Last check": "Nothing at that path, just now",
          Update: "1.4.0 was what was here",
        },
      },
    },
  },
  {
    ...base, key: "agent-unsupported-version", title: "Harness: unsupported version",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "old",
    attend: [AGENT_TROUBLE["old"]!],
  },
  {
    ...base, key: "agent-install-denied", title: "Harness: install permission denied",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "denied",
    attend: [AGENT_TROUBLE["denied"]!],
  },
  {
    ...base, key: "agent-signature-failed", title: "Harness: signature check failed",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "unsigned",
    attend: [AGENT_TROUBLE["unsigned"]!],
  },
  {
    ...base, key: "agent-config-conflict", title: "Harness: configuration conflict",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "clash",
    attend: [AGENT_TROUBLE["clash"]!],
  },
  {
    ...base, key: "agent-model-check-failed", title: "Harness: model check failed",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "no-model",
    attend: [AGENT_TROUBLE["no-model"]!],
  },
  {
    ...base, key: "agent-tool-check-failed", title: "Harness: tool check failed",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "no-tool",
    attend: [AGENT_TROUBLE["no-tool"]!],
  },
  {
    /* The update itself failing, which is a different day from any of the
       three above: the machine let Connect in, the download was what it said
       it was, and the thing that came out of it will not run. */
    ...base, key: "agent-update-rolled-back", title: "Harness: update rolled back",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "roll",
    attend: [AGENT_TROUBLE["roll"]!],
  },
  {
    /* The program is there and broken, which is neither a fault in the config
       Connect writes nor a download that never landed. */
    ...base, key: "agent-damaged", title: "Harness: installed but broken",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai",
    attend: [AGENT_TROUBLE["damaged"]!],
    agents: {
      Droid: {
        install: "Damaged", meta: `On ${THIS_MAC} \u00b7 will not run`,
        say: {
          "Installed by": "Connect, on 12 August",
          "Would land at": ["Found at", "~/.factory/bin/droid"],
          "Model access": "Nothing until it runs",
          "Tool access": "Nothing until it runs",
          Skills: "Nothing until it runs",
          "Last check": "Would not start, just now",
          Update: "0.21.0, the version that will not run",
        },
      },
    },
  },
  {
    ...base, key: "pane-unavailable", title: "Harness: Harness Orchestration Pane unavailable",
    health: "Needs attention", signed: "in", who: "jay@enclavis.ai", agent: "no-bench",
    attend: [AGENT_TROUBLE["no-bench"]!],
  },
  /* The five ways a skill goes wrong mid flow. A skill grants nothing, so none
     of these is a security failure: every one is a fact about a file that is
     not what Connect expected, and every one has its own sentence. Enabled,
     off, waiting on a connection, an update out and an edited copy are all on
     the resting page already, because those are states you stand in rather
     than moments you pass through. */
  {
    ...base, key: "skill-no-skill-md", title: "Skill: folder has no SKILL.md",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", skill: "no-skill-md",
  },
  {
    ...base, key: "skill-invalid", title: "Skill: SKILL.md says nothing",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", skill: "bad-skill",
  },
  {
    /* Agents can be attached, driven and given models perfectly well and still
       have nowhere to put a skill. That is a fact about the agents on this
       Mac, so Connect is otherwise having an ordinary day. */
    ...base, key: "skill-no-agents", title: "Skill: no harness can take one",
    health: "Ready", signed: "in", who: "jay@enclavis.ai",
    /* Nowhere to put a skill is a fact about the agents, so it is written as
       that fact. Forcing the step from a mood meant the window said no agent
       could take one over a list of four that could. */
    agents: {
      "Claude Code": { attach: "Detached" },
      Hermes: { attach: "Detached" },
      Pi: { attach: "Detached" },
      Codex: { attach: "Detached" },
    },
  },
  {
    ...base, key: "skill-write-denied", title: "Skill: copy would not write",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", skill: "denied",
  },
  {
    ...base, key: "skill-update-rolled-back", title: "Skill: update rolled back",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", skill: "roll",
  },
  {
    ...base, key: "reduced-motion", title: "Reduced motion",
    health: "Ready", still: true, signed: "in", who: "jay@enclavis.ai",
  },
  /* The states the usage record itself can be in. None of them can be waited
     for on a working machine: a new install has no history, a provider that
     will not answer answers on its own schedule, and a plan runs out when it
     runs out. Each is the same record read narrower, or the same work stood
     against a smaller plan, so no number here is invented. */
  {
    ...base, key: "usage-nothing-yet", title: "Usage: nothing recorded yet",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", usage: "none",
  },
  {
    ...base, key: "usage-nothing-running", title: "Usage: nothing running now",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", usage: "quiet",
  },
  {
    ...base, key: "usage-local-only", title: "Usage: local only, nothing to pay",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", usage: "local",
  },
  {
    ...base, key: "usage-limit-unavailable", title: "Usage: provider limit unavailable",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", usage: "unknown",
  },
  {
    ...base, key: "usage-partly-observed", title: "Usage: partly observed",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", usage: "partial",
  },
  {
    ...base, key: "usage-nearing-limit", title: "Usage: nearing a limit",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", usage: "near",
  },
  {
    ...base, key: "usage-limit-spent", title: "Usage: limit apparently exhausted",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", usage: "spent",
  },
  {
    ...base, key: "usage-export-failed", title: "Usage: export would not write",
    health: "Ready", signed: "in", who: "jay@enclavis.ai", exportFail: true,
  },
];

export const FIRST: Stage = STAGES[1]!;

export const stageOf = (key: string): Stage => STAGES.find((s) => s.key === key) ?? FIRST;

/** A Mac that has just met Connect. Every section keeps its words and loses
 *  its contents, so an empty node still knows what it is and what it wants. */
export const emptyWorld = (world: World): World => {
  /* A first run has nothing connected, so nothing can be waiting on an
     answer. Carrying the seeded requests through would put three agents in
     the Needs you band of a Connect that has no agents. */
  const next = { ...world, asks: [] } as World;
  SECTION_KEYS.forEach((key) => {
    next[key] = { ...world[key], marks: [], ...(world[key].rows ? { rows: [] } : {}) };
  });
  return next;
};

export const worldFor = (stage: Stage): World => {
  const local = stage.empty ? emptyWorld(SECTIONS) : SECTIONS;
  /* The account adds rows to the inventories that already exist. It never
     makes a second set of them, and signed out there is nothing here at all,
     which is the whole claim this journey has to keep. */
  const held = stage.signed === "in" ? hostedIn(local, hostWell(stage.account)) : local;
  /* A provider whose app you have already registered. It is written here
     rather than seeded twice, because the registered and unregistered rows
     are one connection in two states, and two seeds would be two rows that
     could drift apart. */
  const base = stage.setup
    ? linkIn(held, stage.setup, {
      own: {
        need: NEEDS_CLIENT[stage.setup]!,
        held: { id: "3948210177984.8821049921ec21", who: WHO.mail, made: "today" },
      },
      checked: "just now",
      found: countActs(ACTS[stage.setup as keyof typeof ACTS] ?? []),
      scopes: scopesFor(stage.setup),
      signed: { name: WHO.name, mail: WHO.mail, house: "Slack", from: "Slack's own profile" },
      place: "Enclavis workspace",
    }, { state: "Ready" })
    : held;
  const withAgents = Object.entries(stage.agents ?? {}).reduce(
    (world, [name, { say, ...change }]) => sayIn(setAgent(world, name, change), "agents", name, say ?? {}),
    base,
  );
  /* Skills go through their own door for the same reason agents do: the state
     word and the line under it are worked out from the axes, so a scenario
     cannot put a skill into a state whose row disagrees with its page. */
  return Object.entries(stage.skills ?? {}).reduce(
    (world, [name, change]) => setSkill(world, name, change),
    withAgents,
  );
};

/* ---------------- one quiet suggestion ---------------- */

/** Connect is never finished, so it never says how finished it is. "67% set
 *  up" would be a number about a thing with no end. What it can honestly say
 *  is that one piece is missing while another is there, and what to do about
 *  it. Nothing is suggested when nothing is obviously missing. */
export interface Nudge {
  say: string;
  act: string;
  to: string;
}

export const nudgeOf = (world: World): Nudge | null => {
  const has = (key: (typeof SECTION_KEYS)[number]) => homeMarks(world, key).length > 0;
  if (!has("models")) return { say: "Nothing can answer yet. Start by adding a model.", act: "Add models", to: "models" };
  if (!has("agents")) return { say: "You have models but no harness attached.", act: "Attach a harness", to: "agents" };
  if (!has("connections")) return { say: "Your harnesses can think but cannot reach anything yet.", act: "Connect apps & data", to: "connections" };
  return null;
};

/* ---------------- how Connect says how it is doing ---------------- */

/** The one line under the health word, where the word alone is not enough. */
export const healthNote = (stage: Stage): string | null => stage.because ?? null;

/* ---------------- everything that wants you, in one list ---------------- */

/** What the bell counts and what the "Needs you" page reads. A waiting update
 *  is a thing that wants you as much as a failed check is, and it used to be
 *  readable only on Home, which meant walking back to Home to find out an
 *  update was there at all. */
/** The one ordering rule for the band. A fault in Connect itself outranks
 *  anything an agent is waiting on, whatever order the pieces of the list were
 *  put together in. `worriesOf` already put trouble first inside itself, and
 *  the caller then composed the waiting requests in front of it, which put an
 *  occupied port, a denied keychain or an offline Mac underneath a routine
 *  approval. The sort is stable, so everything else keeps the order it was
 *  written in. */
export const orderWants = (list: Attend[]): Attend[] =>
  [...list].sort((a, b) => Number(!!b.self) - Number(!!a.self));

export const worriesOf = (stage: Stage): Attend[] => {
  const trouble = troubleOf(stage);
  return [
    /* Connect's own fault stands first. Everything else in the band is a
       thing inside Connect, and while Connect itself is unwell none of them
       can be worked on anyway. */
    ...(trouble ? [attendOf(trouble)] : []),
    ...stage.attend,
    ...(stage.update
      ? [{
        id: "connect-update",
        title: `A Connect update is ready, ${NEXT_VERSION}`,
        body: stage.update,
        level: "Waiting" as const,
        act: "Read what changed",
        to: { open: "update" },
        icon: "fresh",
      }]
      : []),
  ];
};
