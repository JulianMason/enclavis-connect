// Phone Claude Code: the owner finds a past Claude Code session in the phone's list under the Claude
// logo, opens it, sends a message and stops a long answer. Connect runs Claude Code headless for each
// turn. The real Claude Code never runs here: ual/lib/claude-stub.mjs stands in for it, and no model runs.
import { claudeStub } from "../lib/claude-stub.mjs";
import { phoneHarnessSteps } from "../lib/phone-harness.mjs";
import { claudeCodeSession } from "../lib/sessions.mjs";

export const title = "Phone Claude Code";
export const needs = ["opencode"];

const past = "Check the totals module for rounding";

export const steps = phoneHarnessSteps({
  label: "Claude Code", harness: "claude", logo: "claude.svg", past, model: "claude-opus-4-8",
  send: "Say hello from the phone.", answer: /phone-ok/,
  setup: {
    says: "A stand in claude on the PATH that answers a headless turn as Claude Code does and writes it into the transcript. One past Claude Code session in the work folder.",
    run: async (ctx) => {
      claudeCodeSession(ctx.home, ctx.work, "5f0c6a52-1d1e-4c55-9a47-0f8b2e7d0001", past, "The totals round half up.");
      return ctx.save("setup.txt", `stand in claude: ${claudeStub(ctx.bin).slice(ctx.dir.length + 1)}\npast session: .claude/projects/<work>/5f0c6a52-1d1e-4c55-9a47-0f8b2e7d0001.jsonl\n`);
    },
  },
});
