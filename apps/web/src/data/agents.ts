/* ==================== what Connect knows about an agent ====================

   Every agent Connect can install or look after, and the facts it would have
   to show before installing one. An install is the only thing in this app that
   changes the machine rather than a setting, so the facts are written down per
   agent rather than assembled at the moment of asking: who publishes it, what
   version, where it comes from, where it lands, what the download should hash
   to, what it will be able to do, and how to be rid of it again.

   A row that cannot fill those lines has no business offering an Install
   button, and this file is where that shows up as a missing field rather than
   as a blank line on screen. */

export interface Agent {
  name: string;
  logo?: string;
  /** A colour mark from assets/marks, for an agent with no flat logo. */
  mark?: string;
  letters?: string;
  /** Who publishes it. */
  who: string;
  /** What it is, in one line, in its own terms. */
  said: string;
  /** The version Connect would install. */
  version: string;
  /** Where the download comes from, said as the host a person could check. */
  source: string;
  /** The exact command Connect would run, shown before it runs. A progress bar
   *  over a command nobody named is a window asking you to trust a verb. */
  how: string;
  /** Where that command puts it. */
  at: string;
  /** What the download should hash to. Shown short, because the point is that
   *  it was checked, not that you read all of it. */
  digest: string;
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
    version: "2.4.1", source: "registry.npmjs.org",
    how: "npm install -g @anthropic-ai/claude-code", at: "/opt/homebrew/bin/claude",
    digest: "sha256:9f2c…41ab",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Pi", logo: "pi.svg", who: "Earendil",
    said: "A small harness you extend yourself, at the prompt",
    version: "0.80.3", source: "registry.npmjs.org",
    how: "npm install -g @earendil-works/pi-coding-agent", at: "/opt/homebrew/bin/pi",
    digest: "Checked by npm",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Hermes", logo: "hermes.png", who: "Nous Research", own: true,
    said: "Nous Research's harness that learns skills as it works",
    version: "0.11.0", source: "hermes-agent.nousresearch.com",
    how: "The Hermes installer", at: "~/.local/bin/hermes",
    digest: "Checked by the Hermes installer",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling is done with Hermes. Connect only detaches.",
  },
  {
    name: "Codex", logo: "openai.svg", who: "OpenAI",
    said: "OpenAI's harness, at the prompt",
    version: "0.61.0", source: "registry.npmjs.org",
    how: "npm install -g @openai/codex", at: "/opt/homebrew/bin/codex",
    digest: "sha256:c714…88de",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "OpenCode", logo: "opencode.svg", who: "SST",
    said: "An open harness that works with any model",
    version: "0.14.2", source: "github.com/sst/opencode",
    how: "brew install sst/tap/opencode", at: "/opt/homebrew/bin/opencode",
    digest: "sha256:4a09…1f5c",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Grok Build", logo: "grokbuild.svg", who: "xAI",
    said: "xAI's harness for building and fixing code",
    version: "1.2.0", source: "registry.npmjs.org",
    how: "npm install -g @vibe-kit/grok-cli", at: "/opt/homebrew/bin/grok",
    digest: "sha256:70bb…2e34",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Kimi Code", logo: "kimi.svg", who: "Moonshot AI",
    said: "Moonshot's harness, at the prompt",
    version: "0.9.4", source: "registry.npmjs.org",
    how: "npm install -g @moonshotai/kimi-cli", at: "/opt/homebrew/bin/kimi",
    digest: "sha256:d33e…9a07",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Kilo Code", logo: "kilocode.svg", who: "Kilo",
    said: "An open harness with a plan step before it writes",
    version: "1.4.0", source: "registry.npmjs.org",
    how: "npm install -g @kilocode/cli", at: "/opt/homebrew/bin/kilo",
    digest: "sha256:1b6f…c520",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling removes the binary. Your settings and history stay.",
  },
  {
    name: "Cursor CLI", logo: "cursor.svg", who: "Anysphere", own: true,
    said: "Cursor's harness, away from the editor",
    version: "2026.8.1", source: "cursor.com",
    how: "The Cursor installer", at: "~/.local/bin/cursor-agent",
    digest: "Checked by the Cursor installer",
    needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
    gone: "Uninstalling is done from Cursor. Connect only detaches.",
  },
  {
    name: "Droid", logo: "factory.svg", who: "Factory",
    said: "Factory's harness for long running work",
    version: "0.21.0", source: "app.factory.ai",
    how: "curl -fsSL https://app.factory.ai/cli | sh", at: "~/.factory/bin/droid",
    digest: "sha256:ae51…7d92",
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
        version: "0.12.0", source: "registry.npmjs.org",
        how: "npm install -g @google/gemini-cli", at: "/opt/homebrew/bin/gemini",
        digest: "sha256:2c8a…b41f",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
      {
        name: "Qwen Code", logo: "qwen.svg", who: "Alibaba",
        said: "A harness tuned for the Qwen models",
        version: "0.6.1", source: "registry.npmjs.org",
        how: "npm install -g @qwen-code/qwen-code", at: "/opt/homebrew/bin/qwen",
        digest: "sha256:58d1…0e73",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
      {
        name: "Copilot CLI", logo: "copilot.svg", who: "GitHub",
        said: "Copilot where you already work, at the prompt",
        version: "0.9.0", source: "registry.npmjs.org",
        how: "npm install -g @github/copilot", at: "/opt/homebrew/bin/copilot",
        digest: "sha256:b902…6ca8",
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
        version: "0.7.3", source: "registry.npmjs.org",
        how: "npm install -g @sourcegraph/amp", at: "/opt/homebrew/bin/amp",
        digest: "sha256:33fa…14b6",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
      {
        name: "Continue", mark: "continue.dev.png", who: "Continue",
        said: "Runs the same setup at the prompt and in your editor",
        version: "1.3.0", source: "registry.npmjs.org",
        how: "npm install -g @continuedev/cli", at: "/opt/homebrew/bin/cn",
        digest: "sha256:6e47…af20",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
      {
        name: "Crush", mark: "charm.sh.jpg", who: "Charm",
        said: "A terminal harness that works with whatever model you point it at",
        version: "0.5.2", source: "github.com/charmbracelet/crush",
        how: "brew install charmbracelet/tap/crush", at: "/opt/homebrew/bin/crush",
        digest: "sha256:91cd…7e08",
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
        version: "0.90.0", source: "pypi.org",
        how: "uv tool install aider-chat", at: "~/.local/bin/aider",
        digest: "sha256:0f5b…3d19",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the tool. Your settings and history stay.",
      },
      {
        name: "Goose", mark: "goose-docs.ai.png", who: "Block",
        said: "An open harness that runs on your machine and extends itself",
        version: "1.6.0", source: "github.com/block/goose",
        how: "brew install block-goose-cli", at: "/opt/homebrew/bin/goose",
        digest: "sha256:c8e2…5b74",
        needs: ["Read and write files in the folder you open it in", "Reach the models and tools Connect gives it"],
        gone: "Uninstalling removes the binary. Your settings and history stay.",
      },
    ],
  },
];

/* Two letters of its own name, for the rows with no mark to wear. The same
   rule the providers catalogue uses, so a row without a logo looks the same
   wherever it stands. */
export const letterFace = (name: string): string =>
  name.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase();

const faced = (a: Agent, aisle?: string): Agent => ({
  ...a,
  ...(aisle ? { aisle } : {}),
  ...(a.logo || a.mark ? {} : { letters: letterFace(a.name) }),
});

export const AGENTS: Agent[] = SHELVES.flatMap((s) => s.of.map((a) => faced(a, s.name)));

/** Everything Connect has facts about, starters and catalogue alike. The
 *  install panel reads from here, so a starter that is not installed can be
 *  offered on the same terms as anything else. */
export const KNOWN: Agent[] = [...STARTERS.map((a) => faced(a)), ...AGENTS];

export const factsFor = (name: string): Agent | undefined => KNOWN.find((a) => a.name === name);

/* Agents Connect finds on the Mac under a name no catalogue row carries. */
const FOUND_AS: Record<string, { logo: string } | { mark: string }> = {
  "DeepSeek Harness": { logo: "deepseek.svg" },
  OpenClaw: { mark: "openclaw.ai.svg" },
};

/** The face an agent wears wherever it is listed, known or not. */
export const agentFace = (name: string): { logo: string } | { mark: string } | { letters: string } => {
  const facts = factsFor(name);
  if (facts?.logo) return { logo: facts.logo };
  if (facts?.mark) return { mark: facts.mark };
  return FOUND_AS[name] ?? { letters: letterFace(name) };
};
