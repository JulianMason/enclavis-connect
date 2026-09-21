import { ACTS } from "./act-catalogue";
import { countActs } from "./acts";
import { anAgent } from "./agent-state";
import { FAULT_LINKS } from "./fault-seed";
import { LIMITS, YOU, limitFor, mayUse, settleAccess } from "./access";
import { settleNeeds } from "./needs";
import { seedPacks } from "./package-seed";
import { planOf } from "./package-state";
import { seedSkills } from "./skill-seed";
import { aConnection, scopesFor } from "./links";
import { NEEDS_CLIENT } from "./registration";
import type { Link } from "./links";
import { aKey, atHome, LOCAL_COST, model, turnOf } from "./ways-in";
import { ASKS_SEED } from "./asks";
import type { Limit, World } from "./types";

/* The identity a provider hands back, written the way a provider hands it
   back: an address it verified, a name, and where all of that came from. The
   picture is left out on purpose here, so the seed proves the case that
   matters most: a connection whose avatar never arrived is a connection that
   works. */
const signedAs = (mail: string, house: string, name: string,
  from = "the provider's own profile call"): NonNullable<Link["signed"]> =>
  ({ mail, house, name, from });

const WORK = signedAs("jay@enclavis.ai", "Google", "Jay Bason");
const HOME = signedAs("jay@personal.dev", "Google", "Jay Bason");

/* One list per section, and one entry per real thing. The stack under the
   circle, the list inside the section and the settings behind a click all
   read the same entry, so a mark on the canvas and a row in the list are
   the same object and lead to the same place.
   Every logo file sits in public/vendor/logos and paints through a CSS mask,
   so one file serves both themes and takes the ink it stands in.
   Models are the exception: the marks are the places models come from, the
   rows are the models themselves. Both carry their own settings.
   Fields read [label, value] and take a third entry when the value has
   something you can do to it.

   This is the world as it starts. The app holds it in state from here, so
   every button that changes something changes this and the whole window
   tells the same story afterwards. */

export const SECTIONS: World = {
  models: {
    add: "Add provider", act: "Add models", none: "No models yet", one: "model",
    marks: [
      /* The one place that has already moved on its own, so the page can say
         what that looks like without waiting for it to happen again. */
      {
        name: "OpenAI", logo: "openai.svg", state: "Ready",
        meta: "3 keys · 3 models",
        /* All three states a way in can be in, on one place: the one doing
           the work, one waiting its turn, and one the provider has stopped
           accepting. The place itself is still Ready, because a key that was
           rejected while another is working is a job for later, not now. */
        /* Home and in use come apart here, on the resting page, because that
           is the state the two words exist to describe: the key work belongs
           to is sitting out a limit, so another one is carrying it. */
        keys: [
          atHome(aKey("Personal", "c19d", "Spare", "16:40", "16:12")),
          aKey("Old billing", "4a1f", "Needs attention"),
          aKey("Team", "9b20", "In use"),
        ],
        turn: "limit",
        fields: [
          ["Address", "api.openai.com"],
          ["Keys", "3 keys · using Team", "Manage"],
          ["Rotation", turnOf("limit").word, "Change"],
          ["Models", "3 available", "Manage"],
          ["Agent access", "Every attached agent", "Change"],
          ["Added", "11 June 2026"],
        ],
      },
      {
        name: "Anthropic", logo: "anthropic.svg", state: "Ready",
        meta: "2 keys · 3 models",
        keys: [atHome(aKey("Personal", "7f2a", "In use")), aKey("Spare card", "b8c4")],
        turn: "limit",
        fields: [
          ["Address", "api.anthropic.com"],
          ["Keys", "2 keys · using Personal", "Manage"],
          ["Rotation", turnOf("limit").word, "Change"],
          ["Models", "3 available", "Manage"],
          ["Agent access", "Every attached agent", "Change"],
          ["Added", "4 June 2026"],
        ],
      },
      {
        name: "OpenRouter", logo: "openrouter.svg", state: "Ready",
        meta: "1 key · routes to 4 models",
        keys: [atHome(aKey("Routing", "d0e7", "In use"))],
        turn: "limit",
        fields: [
          ["Address", "openrouter.ai/api"],
          ["Keys", "1 key · using Routing", "Manage"],
          ["Rotation", turnOf("limit").word, "Change"],
          ["Models", "4 available", "Manage"],
          ["Agent access", "Every attached agent", "Change"],
          ["Added", "9 July 2026"],
        ],
      },
      {
        name: "Ollama", logo: "ollama.svg", state: "Ready",
        meta: "Local · 4 models pulled",
        fields: [
          ["Address", "http://127.0.0.1:11434", "Change"],
          ["Credential", "Not needed. It runs on this Mac"],
          ["Models", "4 pulled", "Manage"],
          ["Agent access", "Every attached agent", "Change"],
          ["Added", "4 June 2026"],
        ],
      },
      {
        name: "Google Gemini", logo: "gemini.svg", state: "Ready",
        meta: "On a plan · 2 models",
        fields: [
          ["Address", "generativelanguage.googleapis.com"],
          ["Credential", "Google AI Pro, signed in", "Change"],
          ["Models", "2 available", "Manage"],
          ["Agent access", "Every attached agent", "Change"],
          ["Added", "2 July 2026"],
        ],
      },
      {
        name: "Mistral", logo: "mistral.svg", state: "Ready",
        meta: "1 key · 2 models",
        keys: [atHome(aKey("Sandbox", "a35e", "In use"))],
        turn: "limit",
        fields: [
          ["Address", "api.mistral.ai"],
          ["Keys", "1 key · using Sandbox", "Manage"],
          ["Rotation", turnOf("limit").word, "Change"],
          ["Models", "2 available", "Manage"],
          ["Agent access", "Every attached agent", "Change"],
          ["Added", "2 July 2026"],
        ],
      },
    ],
    /* Not every model on a shelf belongs in an agent's hands. An embedder is
       there for the index, so it starts turned off. */
    rows: [
      model("llama3.1:70b", "Ollama", "ollama.svg", "40k tokens", LOCAL_COST),
      model("qwen3-coder:30b", "Ollama", "ollama.svg", "128k tokens", LOCAL_COST),
      model("deepseek-r1:32b", "Ollama", "ollama.svg", "64k tokens", LOCAL_COST, ["Pi", "OpenCode"]),
      model("nomic-embed-text", "Ollama", "ollama.svg", "8k tokens", LOCAL_COST, null),
      model("claude-opus-5", "Anthropic", "anthropic.svg", "200k tokens", "$15 per million output tokens"),
      model("claude-sonnet-5", "Anthropic", "anthropic.svg", "200k tokens", "$3 per million output tokens"),
      model("claude-haiku-4.5", "Anthropic", "anthropic.svg", "200k tokens", "$1 per million output tokens", ["Claude Code"]),
      model("gpt-5.4", "OpenAI", "openai.svg", "128k tokens", "$10 per million output tokens"),
      model("gpt-5.4-mini", "OpenAI", "openai.svg", "128k tokens", "$2 per million output tokens"),
      model("text-embedding-4", "OpenAI", "openai.svg", "8k tokens", "$0.02 per million tokens", null),
      model("gemini-3-pro", "Google Gemini", "gemini.svg", "1M tokens", "$8 per million output tokens"),
      model("gemini-3-flash", "Google Gemini", "gemini.svg", "1M tokens", "$1 per million output tokens"),
      model("mistral-large", "Mistral", "mistral.svg", "128k tokens", "$6 per million output tokens"),
      model("codestral-2", "Mistral", "mistral.svg", "256k tokens", "$3 per million output tokens", ["Codex", "Pi", "OpenCode"]),
    ],
  },

  connections: {
    add: "Add a connection", act: "Connect apps & data", none: "Nothing connected yet", one: "connection",
    /* Every state a connection can be in, standing on the page at once: three
       healthy, one half set up, one that stopped working, one this Mac is
       running that nobody has connected, and one switched off. A list that
       only ever shows Ready is a list nobody has designed the other days for.

       Three of them are Google, under one address. They are three separate
       connections with three sets of permissions, and the page groups them
       under the address rather than folding them into one. */
    marks: [
      aConnection({
        service: "Gmail", state: "Ready", logo: "gmail.svg", acts: ACTS.Gmail,
        address: "https://gmail.mcp.google.com",
        link: {
          by: "sign", signed: WORK, checked: "2 minutes ago",
          scopes: scopesFor("Gmail"), found: countActs(ACTS.Gmail),
        },
      }),
      /* The limits here used to be a saved bundle called Research, sitting in
         its own tab and naming three services and two agents. It is written on
         the three connections instead, one entry per agent, because that is
         where somebody looking at their Drive account expects to read who can
         touch it. */
      aConnection({
        service: "Google Drive", state: "Ready", logo: "googledrive.svg", acts: ACTS["Google Drive"],
        address: "https://drive.mcp.google.com",
        rules: { "Pi": "read", "Claude Code": "read" },
        link: {
          by: "sign",
          signed: { ...WORK, name: "J. Bason", from: "the Drive profile call" },
          checked: "2 minutes ago",
          scopes: scopesFor("Google Drive"), found: countActs(ACTS["Google Drive"]),
        },
      }),
      /* Signed in, and stopped there. The permissions were granted and the
         discovery never finished, which is exactly the case that used to
         finish as Ready and hand an agent a connection with nothing on it. */
      aConnection({
        service: "Google Calendar", state: "Setup required", logo: "googlecalendar.svg",
        address: "https://calendar.mcp.google.com",
        link: {
          by: "sign", signed: WORK,
          scopes: scopesFor("Google Calendar"),
          hurt: "Connect signed in, but reading the list of calendars timed out",
          tech: "GET /users/me/calendarList · no response in 30s",
        },
      }),
      /* The same person, a second account, and nothing shared between them.
         Personal Gmail carries its own pass, its own permissions and its own
         name, and turning off the work one does not touch it. */
      aConnection({
        service: "Gmail", state: "Ready", logo: "gmail.svg", acts: ACTS.Gmail,
        address: "https://gmail.mcp.google.com",
        link: {
          by: "sign", signed: HOME, checked: "an hour ago", label: "Personal mail",
          alias: "gmail-personal", fault: "face",
          scopes: scopesFor("Gmail"), found: countActs(ACTS.Gmail),
        },
      }),
      aConnection({
        service: "Linear", state: "Needs attention", mark: "linear.app.png", logo: "linear.svg", acts: ACTS.Linear,
        address: "https://api.linear.app/graphql",
        rules: { "Codex": "write", "OpenCode": "write" },
        link: {
          by: "sign", place: "Enclavis", checked: "11 minutes ago", fault: "reduced",
          /* Removal has three endings and they are seeded here, one apiece, so
             each can be read on a real row rather than argued about. This is
             the provider that answers and says the pass is gone. */
          revoke: "confirmed",
          signed: signedAs("jay@enclavis.ai", "Linear", "Jay Bason"),
          scopes: scopesFor("Linear"), found: countActs(ACTS.Linear),
        },
      }),
      /* The one that stopped working. The credentials were good on Tuesday and
         are not good now, which is a fact about the provider and not about
         anything anybody did here, so the row says what to do rather than
         what went wrong. */
      aConnection({
        service: "Slack", state: "Needs attention", mark: "slack.com.jpg", logo: "slack.svg", acts: ACTS.Slack,
        address: "https://slack.com/api/mcp",
        link: {
          by: "sign", place: "Enclavis HQ", checked: "yesterday, 18:40",
          /* The app is already off the workspace, so the pass this row holds is
             one Slack will not act on. It answers, and the answer is no. */
          revoke: "refused",
          signed: signedAs("jay@enclavis.ai", "Slack", "Jay Bason"),
          scopes: scopesFor("Slack"), found: countActs(ACTS.Slack),
          back: "jay@personal.dev",
          hurt: "Slack stopped accepting the pass. Somebody removed the app from the workspace",
          tech: "POST /api/auth.test · 200 · {\"ok\":false,\"error\":\"token_revoked\"}",
        },
      }),
      aConnection({
        service: "GitHub", state: "Ready", mark: "github.com.png", logo: "github.svg", acts: ACTS.GitHub,
        address: "https://api.githubcopilot.com/mcp",
        /* Two of the old bundles reached this one connection and disagreed
           about it. Per agent, they no longer have to: the two that were
           reading it read it, and the two that were building on it build. */
        rules: { "Pi": "read", "Claude Code": "read", "Codex": "write", "OpenCode": "write" },
        link: {
          by: "sign", place: "enclavis", checked: "4 minutes ago", fault: "thin",
          revoke: "confirmed",
          signed: signedAs("jay@enclavis.ai", "GitHub", "Jay Bason"),
          scopes: scopesFor("GitHub"), found: countActs(ACTS.GitHub),
        },
      }),
      /* The same service, signed in as somebody else. It is here because a
         usage page that cannot tell Work from Personal is a usage page that
         cannot answer which account did the work. */
      aConnection({
        service: "GitHub", state: "Ready", mark: "github.com.png", logo: "github.svg", acts: ACTS.GitHub,
        address: "https://api.githubcopilot.com/mcp",
        rules: { "Pi": "read", "Hermes": "read" },
        link: {
          by: "sign", place: "JulianMason", checked: "an hour ago",
          signed: signedAs("jay@personal.dev", "GitHub", "Jay Bason"),
          scopes: scopesFor("GitHub"), found: countActs(ACTS.GitHub),
        },
      }),
      aConnection({
        service: "Notion", state: "Needs attention", mark: "notion.com.png", logo: "notion.svg", acts: ACTS.Notion,
        address: "https://mcp.notion.com/sse",
        rules: { "Pi": "read", "Claude Code": "read" },
        link: {
          by: "sign", place: "Enclavis", checked: "an hour ago", fault: "outage",
          /* Not answering is what this one is doing. Asking it to drop a pass
             gets the same silence, and silence is not a yes. */
          revoke: "unknown",
          signed: signedAs("jay@enclavis.ai", "Notion", "Jay Bason"),
          scopes: scopesFor("Notion"), found: countActs(ACTS.Notion),
        },
      }),
      /* A key rather than a sign in, so the page has no verified address to
         show and does not pretend to one. What it has instead is the
         workspace the key was made in. */
      aConnection({
        service: "Jira", state: "Needs attention", mark: "jira.com.ico", logo: "jira.svg", acts: ACTS.Jira,
        address: "https://enclavis.atlassian.net",
        link: {
          by: "key", place: "Enclavis", checked: "3 hours ago", fault: "place",
          scopes: scopesFor("Jira"), found: countActs(ACTS.Jira),
        },
      }),
      /* Runs here, as you. Nothing signed in, nothing to revoke upstream. */
      aConnection({
        service: "Filesystem", state: "Ready", logo: "filesystem.svg", acts: ACTS.Filesystem,
        address: "/Users/owner/Developer",
        link: { by: "own", checked: "just now", found: countActs(ACTS.Filesystem) },
      }),
      /* Already running on this Mac, and nobody has connected it. Held apart
         from Setup required, because these are two different next moves: this
         one needs a decision, the other needs a repair. */
      aConnection({
        service: "PostgreSQL", state: "Found on this Mac", logo: "postgresql.svg", acts: ACTS.PostgreSQL,
        address: "postgres://localhost:5432/enclavis",
        link: { by: "own" },
      }),
      /* Two providers that will not register Connect for everybody. Slack
         will take an app of yours, Zoom will take nothing Connect can hold,
         and the two read apart on the page because the next move is different.
         Neither is a setting: both are connections waiting on the one thing
         that stands between them and a sign in. */
      aConnection({
        service: "Slack", state: "Setup required", mark: "slack.com.jpg", logo: "slack.svg",
        acts: ACTS.Slack, address: "https://slack.com/api",
        link: { by: "sign", own: { need: NEEDS_CLIENT["Slack"]! }, scopes: scopesFor("Slack") },
      }),
      aConnection({
        service: "Zoom", state: "Unsupported", mark: "zoom.com.jpg", logo: "zoom.svg",
        address: "https://api.zoom.us/v2",
        link: { by: "sign", own: { need: NEEDS_CLIENT["Zoom"]! } },
      }),
      /* Added and left. There is no key, so there is nothing to check and
         nothing an agent could call. */
      aConnection({
        service: "Sentry", state: "Setup required", mark: "sentry.io.ico", logo: "sentry.svg",
        address: "https://sentry.io/api/0",
        rules: { "Codex": "read", "OpenCode": "read" },
        link: { by: "key", scopes: scopesFor("Sentry") },
      }),
      ...FAULT_LINKS,
    ],
  },

  /* Ten agents, and every state one can be in standing on the page at once:
     ready, not installed, an update waiting, something wrong, and one too old
     to drive. A list that only ever shows Ready is a list nobody has designed
     the other four days for. */
  agents: {
    add: "Attach an agent", act: "Attach agents", none: "No agents attached", one: "agent",
    marks: [
      anAgent({
        name: "Claude Code", logo: "claude.svg",
        install: "Installed", attach: "Attached", pane: "certified",
        meta: "Attached \u00b7 model and tool checks passed",
        fields: [
          ["Version", "2.4.1"],
          ["Comes from", "Anthropic \u00b7 registry.npmjs.org"],
          ["Installed by", "Connect"],
          ["Found at", "/opt/homebrew/bin/claude"],
          ["Model access", "Every connected model", "Change"],
          ["Starting model", "claude-opus-5", "Change"],
          ["Tool access", "Every connection", "Change"],
          ["Skills", "Every enabled skill"],
          ["Config", "~/.claude/settings.json"],
          ["Agent pane", "Certified for this Mac"],
          ["Last check", "2 minutes ago"],
          ["Update", "Up to date"],
        ],
      }),
      anAgent({
        name: "Hermes", logo: "hermes.png",
        install: "Installed", attach: "Attached", pane: "certified",
        /* Pointed at a source, which is not the same as holding one. The
           agent names what it reads from and Connect works out whether that
           name has a way in yet. */
        sources: ["Confluence"],
        meta: "Attached \u00b7 runs inside the enclave",
        fields: [
          ["Version", "1.8.0"],
          ["Comes from", "Enclavis \u00b7 built into Connect"],
          ["Installed by", "Built into Connect"],
          ["Runs", "Inside the enclave"],
          ["Model access", "Every connected model", "Change"],
          ["Starting model", "claude-opus-5", "Change"],
          ["Tool access", "Every connection", "Change"],
          ["Skills", "Every enabled skill"],
          ["Config", "Written and kept by Connect"],
          ["Agent pane", "Certified for this Mac"],
          ["Last check", "2 minutes ago"],
          ["Update", "Up to date"],
        ],
      }),
      anAgent({
        name: "Pi", logo: "pi.svg",
        install: "Installed", attach: "Attached", pane: "certified",
        meta: "Attached \u00b7 runs inside the enclave",
        fields: [
          ["Version", "1.8.0"],
          ["Comes from", "Enclavis \u00b7 built into Connect"],
          ["Installed by", "Built into Connect"],
          ["Runs", "Inside the enclave"],
          ["Model access", "Every connected model", "Change"],
          ["Starting model", "claude-opus-5", "Change"],
          ["Tool access", "Every connection", "Change"],
          ["Skills", "Every enabled skill"],
          ["Config", "Written and kept by Connect"],
          ["Agent pane", "Certified for this Mac"],
          ["Last check", "2 minutes ago"],
          ["Update", "Up to date"],
        ],
      }),
      anAgent({
        /* An update is not a fault, so it does not wear a fault's colour and
           nothing happens to it on its own. It waits to be read. */
        name: "Codex", logo: "openai.svg",
        install: "Installed", attach: "Attached", pane: "certified", fresh: true,
        meta: "Attached \u00b7 version 0.61.0 is ready",
        fields: [
          ["Version", "0.58.0"],
          ["Comes from", "OpenAI \u00b7 registry.npmjs.org"],
          ["Installed by", "Connect"],
          ["Found at", "/opt/homebrew/bin/codex"],
          ["Model access", "Every connected model", "Change"],
          ["Starting model", "gpt-5.4", "Change"],
          ["Tool access", "Every connection", "Change"],
          ["Skills", "Every enabled skill"],
          ["Config", "~/.codex/config.toml"],
          ["Agent pane", "Certified for this Mac"],
          ["Last check", "2 minutes ago"],
          ["Update", "0.61.0 is ready, published 19 August 2026"],
        ],
      }),
      anAgent({
        name: "OpenCode", logo: "opencode.svg",
        install: "Installed", attach: "Detached", pane: "certified",
        meta: "On this Mac \u00b7 not attached",
        fields: [
          ["Version", "0.14.2"],
          ["Comes from", "SST \u00b7 github.com/sst/opencode"],
          ["Installed by", "You, outside Connect"],
          ["Found at", "/opt/homebrew/bin/opencode"],
          ["Model access", "Nothing until it is attached"],
          ["Tool access", "Nothing until it is attached"],
          ["Skills", "Every enabled skill"],
          ["Config", "~/.config/opencode/opencode.json"],
          ["Agent pane", "Certified for this Mac"],
          ["Last check", "4 minutes ago"],
          ["Update", "Up to date"],
        ],
      }),
      anAgent({
        name: "Grok", logo: "grokbuild.svg", warn: true,
        install: "Installed", attach: "Attached", pane: "certified", drift: true,
        meta: "Attached \u00b7 settings changed outside Connect",
        fields: [
          ["Version", "1.2.0"],
          ["Comes from", "xAI \u00b7 registry.npmjs.org"],
          ["Installed by", "Connect"],
          ["Found at", "/opt/homebrew/bin/grok"],
          ["Model access", "Every connected model", "Change"],
          ["Starting model", "gpt-5.4", "Change"],
          ["Tool access", "Every connection", "Change"],
          ["Skills", "Every enabled skill"],
          ["Config", "~/.grok/config.json, edited by hand", "Put it back"],
          ["Agent pane", "Certified for this Mac"],
          ["Last check", "1 hour ago"],
          ["Update", "Up to date"],
        ],
      }),
      anAgent({
        /* Here, running, and older than the release Connect knows how to
           drive. It is not broken and it is not missing, which is why it gets
           a word of its own rather than being folded into either. */
        name: "Kimi Code", logo: "kimi.svg", warn: true,
        install: "Unsupported", attach: "Detached", pane: "unavailable", fresh: true,
        meta: "Found on this Mac \u00b7 too old for Connect to drive",
        fields: [
          ["Version", "0.4.1, and Connect needs 0.9 or newer"],
          ["Comes from", "Moonshot AI \u00b7 registry.npmjs.org"],
          ["Installed by", "You, outside Connect"],
          ["Found at", "/opt/homebrew/bin/kimi"],
          ["Model access", "Nothing until it is updated"],
          ["Tool access", "Nothing until it is updated"],
          ["Skills", "Nothing until it is updated"],
          ["Config", "Not written yet"],
          ["Agent pane", "Not certified for this agent"],
          ["Last check", "6 minutes ago"],
          ["Update", "0.9.4 is ready, published 12 August 2026"],
        ],
      }),
      anAgent({
        name: "Kilo Code", logo: "kilocode.svg",
        /* Off the disk and still certified. A pane is a fact about Connect,
           this Mac and this agent's version, so it survives an uninstall and
           the line says the program is what is missing. */
        install: "Not installed", attach: "Detached", pane: "certified",
        meta: "Not installed \u00b7 Connect can fetch it",
        fields: [
          ["Version", "1.4.0 is available"],
          ["Comes from", "Kilo \u00b7 registry.npmjs.org"],
          ["Installed by", "Not installed yet"],
          ["Would land at", "/opt/homebrew/bin/kilo"],
          ["Model access", "Nothing until it is installed"],
          ["Tool access", "Nothing until it is installed"],
          ["Skills", "Nothing until it is installed"],
          ["Config", "Not written yet"],
          ["Agent pane", "Certified after installation"],
          ["Last check", "Never"],
          ["Update", "Not installed"],
        ],
      }),
      anAgent({
        /* Anysphere will not be installed by anybody else, so Connect opens
           their installer and looks again afterwards rather than pretending
           it did the work. */
        name: "Cursor CLI", logo: "cursor.svg",
        /* Off the disk and still certified. A pane is a fact about Connect,
           this Mac and this agent's version, so it survives an uninstall and
           the line says the program is what is missing. */
        install: "Not installed", attach: "Detached", pane: "certified",
        meta: "Not installed \u00b7 Cursor installs this one itself",
        fields: [
          ["Version", "2026.8.1 is available"],
          ["Comes from", "Anysphere \u00b7 cursor.com"],
          ["Installed by", "Not installed yet"],
          ["Would land at", "~/.local/bin/cursor-agent"],
          ["Model access", "Nothing until it is installed"],
          ["Tool access", "Nothing until it is installed"],
          ["Skills", "Nothing until it is installed"],
          ["Config", "Not written yet"],
          ["Agent pane", "Certified after installation"],
          ["Last check", "Never"],
          ["Update", "Not installed"],
        ],
      }),
      anAgent({
        name: "Droid", logo: "factory.svg",
        /* Off the disk and still certified. A pane is a fact about Connect,
           this Mac and this agent's version, so it survives an uninstall and
           the line says the program is what is missing. */
        install: "Not installed", attach: "Detached", pane: "certified",
        meta: "Not installed \u00b7 Connect can fetch it",
        fields: [
          ["Version", "0.21.0 is available"],
          ["Comes from", "Factory \u00b7 app.factory.ai"],
          ["Installed by", "Not installed yet"],
          ["Would land at", "~/.factory/bin/droid"],
          ["Model access", "Nothing until it is installed"],
          ["Tool access", "Nothing until it is installed"],
          ["Skills", "Nothing until it is installed"],
          ["Config", "Not written yet"],
          ["Agent pane", "Certified after installation"],
          ["Last check", "Never"],
          ["Update", "Not installed"],
        ],
      }),
    ],
  },

  /* A skill is a written way of working: the steps, the words and the checks
     for one job. It reaches for models and connections the agent already has,
     so a skill can add nothing an agent was not already allowed to do. That is
     the whole reason a skill is safe to import from a stranger. */
  /* A skill is a written way of working: the steps, the words and the checks
     for one job. It reaches for models and connections the agent already has,
     so a skill can add nothing an agent was not already allowed to do. That is
     the whole reason a skill is safe to import from a stranger.

     The rows are filled in below rather than written here, because whether a
     skill is waiting depends on which connections turned out to have a key. */
  skills: {
    add: "Add a skill", act: "Enable Skills", none: "No skills enabled", one: "skill",
    marks: [],
  },

  /* A package is somebody else's setup, handed over whole: the models, the
     connections and the skills for one kind of work, in one install. It is the
     only thing in Connect that can ask for authority you have not already
     given, so every package says what it asked for on its own line. */
  packages: {
    add: "Install a package", act: "Install Packages", none: "No packages installed", one: "package",
    /* Filled in below, from the same facts and the same builder an install
       uses. Written out here, a seeded row and an installed row said different
       things about the same package. */
    marks: [],
  },

  /* Nearly every service hands Connect a registration the moment it knocks,
     so this list is short by design: it holds only the services that refuse,
     and the app you made for each one yourself. */
  /* Three agents stopped part way through, waiting on an answer. What each
     one ends as is worked out when it is opened, never stored here. */
  asks: ASKS_SEED,
};

/* The skills read the connections to know whether what they expect is
   actually there, so they are filled in once the rest of the world exists.
   Writing them inside the literal above would mean asking a half built world
   whether Sentry has a key. */
SECTIONS.skills.marks = seedSkills(SECTIONS);

/* And the packages, which read the connections to know which account each one
   holds and whether it is there at all. */
SECTIONS.packages.marks = seedPacks(SECTIONS);

/* And the same question asked of the packages and the agents: a line saying
   what each is still waiting on, worked out from the connections rather
   than written down beside them, so it cannot go stale the moment one of them
   is connected. */
Object.assign(SECTIONS, settleNeeds(SECTIONS));

/* And who asked for each grant. A seeded package says it gave its agents the
   accounts it reads, so the store records the package as the claim on exactly
   those pairs. Without this the store would read every seeded grant as yours,
   and removing a seeded package would take nothing away while promising it
   had. Every other grant stays yours, which is what an absent record means. */
for (const pack of SECTIONS.packages.marks) {
  const plan = planOf(pack);
  for (const conn of Object.values(plan.uses)) {
    const row = SECTIONS.connections.marks.find((c) => c.name === conn);
    if (!row) continue;
    const asked = { ...(row.asked ?? {}) };
    for (const [agent, gave] of Object.entries(plan.gave)) {
      if (!mayUse(row, agent)) continue;
      /* The package is recorded at what its own page says it was given, so
         disabling and enabling it puts back the same thing. Where the pair
         stands wider than that, the difference is yours, which is the only
         reading that leaves the seeded limit where the seed put it. */
      const pair = limitFor(row, agent);
      const mine: Record<string, Limit> = LIMITS.indexOf(pair) > LIMITS.indexOf(gave) ? { [YOU]: pair } : {};
      const his = LIMITS.indexOf(gave) > LIMITS.indexOf(pair) ? pair : gave;
      asked[agent] = { ...(asked[agent] ?? {}), ...mine, [pack.name]: his };
    }
    row.asked = asked;
  }
}

/* Who may use what, said on the connection and on the agent from the one
   answer written on the connection. Both lines were typed into the seed by
   hand until now, which is how a page came to claim three agents over two
   grants. */
Object.assign(SECTIONS, settleAccess(SECTIONS));
