// Session import: the owner carries a past session from one harness into another, in one project.
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { claudeCodeSession, openCodeExport } from "../lib/sessions.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { screenText } from "../lib/terminal.mjs";

export const title = "Session import";
export const needs = ["opencode", "pi"];

const claudeId = "11111111-1111-4111-8111-111111111111";
const otherId = "33333333-3333-4333-8333-333333333333";
const openCodeId = "ses_4cafe0000000UalSourceOC01";

export const steps = [
  {
    setup: "Past sessions exist: a Claude Code chat and an OpenCode chat in ledger-app, a Claude Code chat in side-app. Each harness can reach a loopback echo model.",
    run: async (ctx, state) => {
      const ledger = join(ctx.work, "ledger-app"); const side = join(ctx.work, "side-app");
      for (const path of [ledger, side, join(ctx.home, ".config/opencode"), join(ctx.home, ".pi/agent")]) mkdirSync(path, { recursive: true });
      claudeCodeSession(ctx.home, ledger, claudeId, "Why do the invoice totals drift by a cent?", "Rounding happens on each line. Sum first, then round once per invoice.");
      claudeCodeSession(ctx.home, side, otherId, "Tidy the side app readme.", "Done.");
      openCodeExport(join(ctx.home, "opencode-source.json"), ledger, openCodeId, "Speed up the ledger report", "Why is the ledger report slow?", "It runs one query per row. Use a single join.");
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const base = `${state.fixtures.origin}/v1`;
      writeFileSync(join(ctx.home, ".config/opencode/opencode.json"), JSON.stringify({ autoupdate: false, share: "disabled", provider: { ual: { npm: "@ai-sdk/openai-compatible", name: "UAL echo", options: { baseURL: base, apiKey: "scratch" }, models: { echo: { name: "Echo" } } } } }));
      writeFileSync(join(ctx.home, ".pi/agent/models.json"), JSON.stringify({ providers: { ual: { baseUrl: base, api: "openai-completions", apiKey: "scratch", models: [{ id: "echo", name: "Echo" }] } } }));
      return (await ctx.check("opencode-import-source", "cd ~/work/ledger-app && opencode import ~/opencode-source.json", "Imported session")).path;
    },
  },
  {
    user: "Types: enclavis-connect brain sessions on --project ~/work/ledger-app --confirm",
    see: "Session reading is on for the ledger-app folder.",
    run: async (ctx) => (await ctx.check("sessions-on", "enclavis-connect brain sessions on --project ~/work/ledger-app --confirm", /Session reading is on for .*ledger-app\./)).path,
  },
  {
    user: "Imports the Claude Code session into OpenCode.",
    see: "Imported into opencode, with a Resume line naming the new session.",
    run: async (ctx, state) => {
      const typed = await ctx.check("import-claude-to-opencode", `cd ~/work/ledger-app && enclavis-connect brain import --from claude-code --session ${claudeId} --to opencode --project ~/work/ledger-app --confirm`, [/Imported into opencode as (ses_\w+)\./, "Resume: opencode --session"]);
      state.openCodeSession = /Imported into opencode as (ses_\w+)\./.exec(typed.out)[1];
      return typed.path;
    },
  },
  {
    user: "Types: opencode session list",
    see: "OpenCode's own list shows \"Imported: Why do the invoice totals drift by a cent?\".",
    run: async (ctx, state) => (await ctx.check("opencode-session-list", "cd ~/work/ledger-app && opencode session list", [state.openCodeSession, "Imported: Why do the invoice totals drift by a cent?"])).path,
  },
  {
    user: "Resumes it: opencode run --session <id> -m ual/echo \"Pick up where we left off.\"",
    see: "OpenCode answers from the imported history: the earlier ask reached the model.",
    run: async (ctx, state) => (await ctx.check("opencode-resume", `cd ~/work/ledger-app && opencode run --session ${state.openCodeSession} -m ual/echo "Pick up where we left off."`, /Resumed with \d+ messages\. Earlier asks: .*Why do the invoice totals drift by a cent\?/)).path,
  },
  {
    user: "Imports the OpenCode session into Pi.",
    see: "Imported into pi, with a Resume line naming the new session.",
    run: async (ctx, state) => {
      const typed = await ctx.check("import-opencode-to-pi", `cd ~/work/ledger-app && enclavis-connect brain import --from opencode --session ${openCodeId} --to pi --project ~/work/ledger-app --confirm`, [/Imported into pi as ([0-9a-f-]{36})\./, "Resume: pi --session"]);
      state.piSession = /Imported into pi as ([0-9a-f-]{36})\./.exec(typed.out)[1];
      return typed.path;
    },
  },
  {
    user: "Types: pi --resume, and looks at Pi's own session picker.",
    see: "The picker lists \"Imported: Why is the ledger report slow?\".",
    run: async (ctx) => {
      const screen = join(ctx.evidence, "pi-resume-picker.typescript");
      await ctx.type(`cd ~/work/ledger-app && (sleep 4; printf '\\033') | TERM=xterm-256color /usr/bin/script -q '${screen}' pi --resume --provider ual --model echo > /dev/null 2>&1`, { timeoutMs: 60_000 });
      const shown = ctx.save("pi-resume-picker.txt", screenText(readFileSync(screen, "utf8")));
      if (!readFileSync(shown, "utf8").includes("Imported: Why is the ledger report slow?")) fail("Pi's picker did not list the imported session.", shown);
      return shown;
    },
  },
  {
    user: "Resumes it: pi --session <id> --provider ual --model echo -p \"Pick up where we left off.\"",
    see: "Pi answers from the imported history: the earlier ask reached the model.",
    run: async (ctx, state) => (await ctx.check("pi-resume", `cd ~/work/ledger-app && pi --session ${state.piSession} --provider ual --model echo -p "Pick up where we left off."`, /Resumed with \d+ messages\. Earlier asks: .*Why is the ledger report slow\?/)).path,
  },
  {
    user: "Tries to import the side-app session while in ledger-app.",
    see: "Connect refuses: \"This session is unavailable in your project.\" Nothing new shows in OpenCode.",
    run: async (ctx) => {
      const refused = await ctx.check("refuse-other-project", `cd ~/work/ledger-app && enclavis-connect brain import --from claude-code --session ${otherId} --to opencode --project ~/work/ledger-app --confirm`, "This session is unavailable in your project.", { code: 1 });
      const list = await ctx.check("opencode-list-after-refusal", "cd ~/work/ledger-app && opencode session list", []);
      if (list.out.includes("Tidy the side app readme")) fail("The refused session reached OpenCode anyway.", list.path);
      return [refused.path, list.path];
    },
  },
  {
    user: "Tries to import from side-app, where session reading is off.",
    see: "Connect refuses: \"Session reading is off or unavailable for this project.\"",
    run: async (ctx) => (await ctx.check("refuse-reading-off", `cd ~/work/side-app && enclavis-connect brain import --from claude-code --session ${otherId} --to opencode --project ~/work/side-app --confirm`, "Session reading is off or unavailable for this project.", { code: 1 })).path,
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity shows both imports as done by You, and both refusals as failed by You.",
    run: async (ctx) => (await ctx.check("activity", "enclavis-connect log --limit 10", [
      /\| {2}You {2}\| {2}Imported claude-code session into opencode: Why do the invoice totals drift by a cent\? {2}\| {2}Past sessions {2}\| {2}done/,
      /\| {2}You {2}\| {2}Imported opencode session into pi: Why is the ledger report slow\? {2}\| {2}Past sessions {2}\| {2}done/,
      /\| {2}You {2}\| {2}This session is unavailable in your project\. {2}\| {2}Past sessions {2}\| {2}failed/,
    ])).path,
  },
];
