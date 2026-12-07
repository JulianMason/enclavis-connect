import { YOUR_MAC } from "./platform";
/* ==================== what Connect knows about an agent ====================

   Every agent Connect can install or look after, and the facts it would have
   to show before installing one. An install is the only thing in this app that
   changes the machine rather than a setting, so the facts are written down per
   agent rather than assembled at the moment of asking: who publishes it, where
   it comes from, where it lands, what it will be able to do, and how to be rid
   of it again. Versions and digests are never written here: the daemon reads
   them off the Mac and the pinned release, and only that reading is shown.

   A row that cannot fill those lines has no business offering an Install
   button, and this file is where that shows up as a missing field rather than
   as a blank line on screen. */

export interface Agent {
  name: string;
  logo?: string;
  /** A colour mark from assets/marks, for an agent with no flat logo. */
  mark?: string;
  /** Who publishes it. */
  who: string;
  /** What it is, in one line, in its own terms. */
  said: string;
  /** Where the download comes from, said as the host a person could check. */
  source: string;
  /** The maker's own install page, opened when Connect cannot install it here. */
  page: string;
  /** The exact command Connect would run, shown before it runs. A progress bar
   *  over a command nobody named is a window asking you to trust a verb. */
  how: string;
  /** Where that command puts it. */
  at: string;
  /** What it will be able to do once it runs. */
  needs: string[];
  /** How to be rid of it, in one line, said before it arrives rather than
   *  after. */
  gone: string;
  /** Vendors that will not be installed by anybody else. Connect opens their
   *  installer and looks again afterwards. */
  own?: boolean;
  aisle?: string;
}

/* The ten Connect ships knowing about. */
export const STARTERS: Agent[] = [
  {
    name: "Claude Code", logo: "claude.svg", who: "Anthropic",
    said: "Anthropic's own harness, at the prompt",
    source: "registry.npmjs.org",
    page: "https://code.claude.com/docs/en/overview",
    how: "npm install -g @anthropic-ai/claude-code", at: "/opt/homebrew/bin/claude",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Pi", logo: "pi.svg", who: "Earendil",
    said: "A small harness you extend yourself, at the prompt",
    source: "registry.npmjs.org",
    page: "https://github.com/earendil-works/pi",
    how: "npm install -g @earendil-works/pi-coding-agent", at: "/opt/homebrew/bin/pi",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Hermes", logo: "hermes.png", who: "Nous Research", own: true,
    said: "Nous Research's harness that learns skills as it works",
    source: "hermes-agent.nousresearch.com",
    page: "https://hermesagent.com/",
    how: "The Hermes installer", at: "~/.local/bin/hermes",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling is done with Hermes. Connect only detaches.",
  },
  {
    name: "Codex", logo: "openai.svg", who: "OpenAI",
    said: "OpenAI's harness, at the prompt",
    source: "registry.npmjs.org",
    page: "https://github.com/openai/codex",
    how: "npm install -g @openai/codex", at: "/opt/homebrew/bin/codex",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "OpenCode", logo: "opencode.svg", who: "SST",
    said: "An open harness that works with any model",
    source: "github.com/sst/opencode",
    page: "https://opencode.ai",
    how: "brew install sst/tap/opencode", at: "/opt/homebrew/bin/opencode",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Grok Build", logo: "grokbuild.svg", who: "xAI",
    said: "xAI's harness for building and fixing code",
    source: "registry.npmjs.org",
    page: "https://github.com/xai-org/grok-build",
    how: "npm install -g @vibe-kit/grok-cli", at: "/opt/homebrew/bin/grok",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Kimi Code", logo: "kimi.svg", who: "Moonshot AI",
    said: "Moonshot's harness, at the prompt",
    source: "registry.npmjs.org",
    page: "https://github.com/MoonshotAI/kimi-code",
    how: "npm install -g @moonshotai/kimi-cli", at: "/opt/homebrew/bin/kimi",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Kilo Code", logo: "kilocode.svg", who: "Kilo",
    said: "An open harness with a plan step before it writes",
    source: "registry.npmjs.org",
    page: "https://kilo.ai",
    how: "npm install -g @kilocode/cli", at: "/opt/homebrew/bin/kilo",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Cursor CLI", logo: "cursor.svg", who: "Anysphere", own: true,
    said: "Cursor's harness, away from the editor",
    source: "cursor.com",
    page: "https://cursor.com/cli",
    how: "The Cursor installer", at: "~/.local/bin/cursor-agent",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling is done from Cursor. Connect only detaches.",
  },
  {
    name: "Droid", logo: "factory.svg", who: "Factory",
    said: "Factory's harness for long running work",
    source: "app.factory.ai",
    page: "https://factory.com/",
    how: "curl -fsSL https://app.factory.ai/cli | sh", at: "~/.factory/bin/droid",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
];

/* Everything else Connect can fetch. These are a catalogue rather than a
   starting set: the ten above are what the page opens on, and this is what it
   opens on to. */
const SHELVES: Array<{ name: string; of: Agent[] }> = [
  {
    name: "From the labs",
    of: [
      {
        name: "Gemini CLI", logo: "gemini.svg", who: "Google",
        said: "Google's own harness, in the terminal",
        source: "registry.npmjs.org",
        page: "https://github.com/google-gemini/gemini-cli",
        how: "npm install -g @google/gemini-cli", at: "/opt/homebrew/bin/gemini",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
      {
        name: "Qwen Code", logo: "qwen.svg", who: "Alibaba",
        said: "A harness tuned for the Qwen models",
        source: "registry.npmjs.org",
        page: "https://github.com/QwenLM/qwen-code",
        how: "npm install -g @qwen-code/qwen-code", at: "/opt/homebrew/bin/qwen",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
      {
        name: "Copilot CLI", logo: "copilot.svg", who: "GitHub",
        said: "Copilot where you already work, at the prompt",
        source: "registry.npmjs.org",
        page: "https://github.com/github/copilot-cli",
        how: "npm install -g @github/copilot", at: "/opt/homebrew/bin/copilot",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
    ],
  },
  {
    name: "From the tool makers",
    of: [
      {
        name: "Amp", mark: "ampcode.com.svg", who: "Sourcegraph",
        said: "Reads a whole codebase before it changes one line of it",
        source: "registry.npmjs.org",
        page: "https://ampcode.com",
        how: "npm install -g @sourcegraph/amp", at: "/opt/homebrew/bin/amp",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
      {
        name: "Continue", mark: "continue.dev.png", who: "Continue",
        said: "Runs the same setup at the prompt and in your editor",
        source: "registry.npmjs.org",
        page: "https://continue.dev/",
        how: "npm install -g @continuedev/cli", at: "/opt/homebrew/bin/cn",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
      {
        name: "Crush", mark: "charm.sh.jpg", who: "Charm",
        said: "A terminal harness that works with whatever model you point it at",
        source: "github.com/charmbracelet/crush",
        page: "https://github.com/charmbracelet/crush",
        how: "brew install charmbracelet/tap/crush", at: "/opt/homebrew/bin/crush",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
    ],
  },
  {
    name: "Open source",
    of: [
      {
        name: "Aider", who: "Open source",
        said: "Pairs on code against your own git history",
        source: "pypi.org",
        page: "https://aider.chat",
        how: "uv tool install aider-chat", at: "~/.local/bin/aider",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the tool. Your settings and history stay.",
      },
      {
        name: "Goose", mark: "goose-docs.ai.png", who: "Block",
        said: "An open harness that runs on your machine and extends itself",
        source: "github.com/block/goose",
        page: "https://github.com/aaif-goose/goose",
        how: "brew install block-goose-cli", at: "/opt/homebrew/bin/goose",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
    ],
  },
];

const faced = (a: Agent, aisle?: string): Agent => ({
  ...a,
  ...(aisle ? { aisle } : {}),
});

export const AGENTS: Agent[] = SHELVES.flatMap((s) => s.of.map((a) => faced(a, s.name)));

/** Everything Connect has facts about, starters and catalogue alike. The
 *  install panel reads from here, so a starter that is not installed can be
 *  offered on the same terms as anything else. */
export const KNOWN: Agent[] = [...STARTERS.map((a) => faced(a)), ...AGENTS];

export const factsFor = (name: string): Agent | undefined => KNOWN.find((a) => a.name === name);

/* Agents Connect finds on the Mac under a name no catalogue row carries. */
const FOUND_AS: Record<string, { readonly face: { logo: string } | { mark: string }; readonly said?: string }> = {
  "DeepSeek Harness": { face: { logo: "deepseek.svg" }, said: "DeepSeek's own harness, at the prompt" },
  OpenClaw: { face: { mark: "openclaw.ai.svg" }, said: `An open assistant that runs on ${YOUR_MAC} and answers where you chat` },
};

/** The agent's own line about itself, known or only found on the Mac. */
export const agentSaid = (name: string): string | undefined => factsFor(name)?.said ?? FOUND_AS[name]?.said;

/** The face an agent wears wherever it is listed, known or not. One with no logo
 *  wears the harness icon. */
export const agentFace = (name: string): { logo: string } | { mark: string } | { icon: string } => {
  if (name === "Enclavis chat") return { icon: "enclavis" };
  const facts = factsFor(name);
  if (facts?.logo) return { logo: facts.logo };
  if (facts?.mark) return { mark: facts.mark };
  return FOUND_AS[name]?.face ?? { icon: "agents" };
};
