// Attach with the harness's own model: Connect has tools and no model. The owner attaches OpenCode for
// Connect's tools only, OpenCode keeps the model it already has, and uses a Connect tool on it.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { connectNotes } from "../lib/setup.mjs";

export const title = "Attach with the harness's own model";
export const needs = ["opencode"];

const model = process.env.UAL_ZEN_MODEL ?? "opencode/big-pickle";
const note = "book the room for the design review";
const ask = `Use Enclavis Connect to add a note to our Team notes that says: ${note}. Then tell me if it was saved.`;
const tool = "Add a note to the team notes";
const settings = (ctx) => join(ctx.home, ".config/opencode/opencode.jsonc");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const steps = [
  {
    setup: `Connect has the Team notes tool service and no model. The owner's OpenCode settings name its own model, ${model}.`,
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      mkdirSync(join(ctx.home, ".config/opencode"), { recursive: true });
      writeFileSync(settings(ctx), `${JSON.stringify({ $schema: "https://opencode.ai/config.json", model }, null, 2)}\n`);
      return [...await connectNotes(ctx, state.fixtures), ctx.save("settings-before.txt", readFileSync(settings(ctx), "utf8"))];
    },
  },
  {
    user: "From the terminal: prepares an attach of OpenCode and commits it with --confirm.",
    see: "The plan says it adds no model and OpenCode keeps its own. The result says applied, for tools only: the tool test passed and no model was tested.",
    run: async (ctx, state) => {
      const attach = await ctx.change("attach-opencode", "agents.attach", { kind: "attach", agentId: "opencode" }, { timeoutMs: 300_000 });
      const plan = readFileSync(attach.paths[0], "utf8");
      if (!plan.includes("Adds no model. Connect has none yet, so OpenCode keeps using its own models.")) fail("The plan does not say it adds no model.", attach.paths);
      if (attach.result.status !== "applied") fail(`The attach was not applied: ${attach.result.reason ?? attach.result.status}.`, attach.paths);
      const proof = attach.result.verification ?? {};
      if (proof.attachmentMode !== "mcp_only" || proof.mcpToolCanary !== "pass" || proof.modelCanary !== "not_configured") fail("The attach did not prove the tools alone.", attach.paths);
      return attach.paths;
    },
  },
  {
    user: "Opens ~/.config/opencode/opencode.jsonc.",
    see: `Connect's tool server is in it, no Connect model provider, and the model line still says ${model}.`,
    run: async (ctx) => {
      const text = readFileSync(settings(ctx), "utf8");
      const path = ctx.save("settings-after.txt", text);
      const held = JSON.parse(text);
      if (held.mcp?.["enclavis-connect"]?.type !== "remote") fail("There is no Connect tool server in the settings.", path);
      if (held.provider?.["enclavis-connect"] !== undefined) fail("Connect wrote a model provider with no model to give.", path);
      if (held.model !== model) fail("The owner's model line changed.", path);
      return path;
    },
  },
  {
    user: `Types: opencode run "${ask}" (no model named, so OpenCode uses its own).`,
    see: "OpenCode works on it. Connect lists the call as waiting for the owner.",
    run: async (ctx, state) => {
      state.asking = ctx.type(`opencode run --print-logs "${ask}"`, { timeoutMs: 600_000 });
      for (let tries = 0; tries < 120; tries += 1) {
        const status = await ctx.type("enclavis-connect status");
        const waiting = JSON.parse(status.out || "{}").pendingApprovals?.find((each) => each.card?.tool === tool);
        if (waiting) { state.waiting = waiting; return ctx.save("approval-waiting.txt", `$ enclavis-connect status\n${status.out}`); }
        const ended = await Promise.race([state.asking, pause(2_000)]);
        if (ended) fail("OpenCode ended before it asked Connect to add the note.", ctx.save("opencode-ended.txt", `exit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`));
      }
      fail("No approval for the note showed in four minutes.", ctx.save("no-approval.txt", (await ctx.type("enclavis-connect status")).out));
    },
  },
  {
    user: "Allows the call once from the owner terminal: invocations.resume with --confirm.",
    see: "The call completes, and Team notes answers that the note is saved.",
    run: async (ctx, state) => {
      const { invocationId, continuationId } = state.waiting;
      return (await ctx.check("allow-once", `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId, continuationId, decision: "approve" })}' --confirm`, ["\"completed\"", note])).path;
    },
  },
  {
    user: "Reads OpenCode's answer.",
    see: "OpenCode says the note was saved. Team notes served the call exactly once, and Connect's model stand in was never asked.",
    run: async (ctx, state) => {
      const done = await state.asking;
      const path = ctx.save("opencode-answer.txt", `$ opencode run "${ask}"\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      const served = ctx.save("team-notes-served.txt", `${JSON.stringify(state.fixtures.notes.saved, null, 2)}\nmodel stand in calls: ${state.fixtures.model.calls.length}\n`);
      if (done.code !== 0) fail(`OpenCode ended with exit ${done.code}.`, path);
      if (!/saved/i.test(done.out)) fail("OpenCode did not say the note was saved.", path);
      if (state.fixtures.notes.saved.length !== 1 || state.fixtures.notes.saved[0].text !== note) fail(`Team notes served ${state.fixtures.notes.saved.length} calls, not one with the note.`, served, path);
      if (state.fixtures.model.calls.length !== 0) fail("A model call went to the stand in, which Connect never had.", served);
      return [path, served];
    },
  },
];
