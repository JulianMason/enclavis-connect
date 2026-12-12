// Harness asks Connect: the owner asks real OpenCode, in plain words, to use a connected tool.
// OpenCode runs on one of its own free models. The call waits for the owner, who allows it once.
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Harness asks Connect";
export const needs = ["opencode"];

const model = process.env.UAL_ZEN_MODEL ?? "opencode/big-pickle";
const note = "ship the ledger fix on Friday";
const ask = `Use Enclavis Connect to add a note to our Team notes that says: ${note}. Then tell me if it was saved.`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const steps = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode is attached to Connect. Connect asks before a tool changes anything, as it does by default.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
    },
  },
  {
    user: `Types: opencode run -m ${model} "${ask}"`,
    see: "OpenCode works on it. Connect holds the call and lists it as waiting for the owner.",
    run: async (ctx, state) => {
      state.asking = ctx.type(`opencode run --print-logs -m ${model} "${ask}"`, { timeoutMs: 420_000 });
      for (let tries = 0; tries < 120; tries += 1) {
        const status = await ctx.type("enclavis-connect status");
        const waiting = JSON.parse(status.out || "{}").pendingApprovals?.find((each) => each.card?.tool === "Add a note to the team notes");
        if (waiting) { state.waiting = waiting; return ctx.save("approval-waiting.txt", `$ enclavis-connect status\n${status.out}`); }
        const ended = await Promise.race([state.asking, pause(2_000)]);
        if (ended) fail("OpenCode ended before it asked Connect to add the note.", ctx.save("opencode-ended.txt", `exit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`));
      }
      fail("No approval for the note showed in four minutes.", ctx.save("no-approval.txt", (await ctx.type("enclavis-connect status")).out));
    },
  },
  {
    user: "Types enclavis-connect link, opens the link and looks at Home, clicks Review, then Allow once.",
    see: "\"OpenCode asks to use Add a note to the team notes\" with the note text. The browser tab cannot answer: it says to answer in the Connect app, and the call still waits.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.see("OpenCode asks to use Add a note to the team notes", { name: "no-ask-on-home" });
      const home = await state.browser.shot("home-asks");
      await state.browser.click("Review");
      await state.browser.see(note, { name: "no-note-text" });
      const review = await state.browser.shot("review");
      await state.browser.click("Allow once");
      await state.browser.see("Answer this in the Connect app on this Mac.", { name: "no-app-only-note" });
      const refused = await state.browser.shot("tab-cannot-answer");
      state.browser.close();
      const status = await ctx.type("enclavis-connect status");
      const still = ctx.save("approval-still-waiting.txt", `$ enclavis-connect status\n${status.out}`);
      if (!JSON.parse(status.out).pendingApprovals?.some((each) => each.invocationId === state.waiting.invocationId)) fail("The call stopped waiting after the browser tab tried to answer.", still, refused);
      return [link, home, review, refused, still];
    },
  },
  {
    user: "Allows the call once from the owner terminal: invocations.resume with --confirm.",
    see: "The call completes, and Team notes answers that the note is saved.",
    run: async (ctx, state) => {
      const { invocationId, continuationId } = state.waiting;
      const typed = await ctx.check("allow-once", `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId, continuationId, decision: "approve" })}' --confirm`, ["\"completed\"", note]);
      return typed.path;
    },
  },
  {
    user: "Reads OpenCode's answer.",
    see: "OpenCode says the note was saved. Team notes served the call exactly once.",
    run: async (ctx, state) => {
      const done = await state.asking;
      const path = ctx.save("opencode-answer.txt", `$ opencode run -m ${model} "${ask}"\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      const served = ctx.save("team-notes-served.txt", `${JSON.stringify(state.fixtures.notes.saved, null, 2)}\n`);
      if (done.code !== 0) fail(`OpenCode ended with exit ${done.code}.`, path);
      if (!/saved/i.test(done.out)) fail("OpenCode did not say the note was saved.", path);
      if (state.fixtures.notes.saved.length !== 1 || state.fixtures.notes.saved[0].text !== note) fail(`Team notes served ${state.fixtures.notes.saved.length} calls, not one with the note.`, served, path);
      return [path, served];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity shows OpenCode's Add a note to the team notes call as done and approved by you.",
    run: async (ctx) => (await ctx.check("activity", "enclavis-connect log --limit 10", /OpenCode {2}\| {2}Add a note to the team notes {2}\| {2}Team notes {2}\| {2}done {2}\| {2}\d+ ms {2}\| {2}approved by you/)).path,
  },
];
