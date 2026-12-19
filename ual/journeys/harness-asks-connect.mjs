// Harness asks Connect: the owner asks real OpenCode, in plain words, to use a connected tool.
// OpenCode runs on one of its own free models. The call waits two and a half minutes for the owner, as a
// real owner away from the desk might, then the owner allows it once. A second call waits as long and is denied.
// OpenCode stays on its one call the whole time: Connect never hands it back to the model to ask again.
// A third call is listed with enclavis-connect waiting and answered always, so a fourth goes through with no card.
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Harness asks Connect";
export const needs = ["opencode"];

const model = process.env.UAL_ZEN_MODEL ?? "opencode/big-pickle";
const note = "ship the ledger fix on Friday";
const ask = `Use Enclavis Connect to add a note to our Team notes that says: ${note}. Then tell me if it was saved.`;
const denied = "move the standup to Monday";
const askDenied = `Use Enclavis Connect to add a note to our Team notes that says: ${denied}. Then tell me if it was saved.`;
const always = "book the demo room for Thursday";
const askAlways = `Use Enclavis Connect to add a note to our Team notes that says: ${always}. Then tell me if it was saved.`;
const again = "order lunch for the demo";
const askAgain = `Use Enclavis Connect to add a note to our Team notes that says: ${again}. Then tell me if it was saved.`;
const tool = "Add a note to the team notes";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitingList = async (ctx) => {
  const typed = await ctx.type("enclavis-connect waiting");
  return { typed, items: (JSON.parse(typed.out || "[]")).filter((each) => each.tool === tool) };
};
const opencodeSaid = (ctx, name, ask, done) => ctx.save(name, `$ opencode run -m ${model} "${ask}"\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
const waitingNow = async (ctx) => {
  const status = await ctx.type("enclavis-connect status");
  return { status, waiting: (JSON.parse(status.out || "{}").pendingApprovals ?? []).filter((each) => each.card?.tool === tool) };
};

/** Polls status until Connect lists the harness's call as waiting for the owner. */
const listedAsWaiting = async (ctx, asking, name) => {
  for (let tries = 0; tries < 120; tries += 1) {
    const { status, waiting } = await waitingNow(ctx);
    if (waiting[0]) return { waiting: waiting[0], since: Date.now(), path: ctx.save(`${name}.txt`, `$ enclavis-connect status\n${status.out}`) };
    const ended = await Promise.race([asking, pause(2_000)]);
    if (ended) fail("OpenCode ended before it asked Connect to add the note.", ctx.save(`${name}-opencode-ended.txt`, `exit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`));
  }
  fail("No approval for the note showed in four minutes.", ctx.save(`${name}-none.txt`, (await ctx.type("enclavis-connect status")).out));
};

/** Waits until the call has waited 150 seconds, then proves it still waits, once, and OpenCode is still on it. */
const stillWaitingLong = async (ctx, asking, held, name) => {
  await pause(Math.max(0, 150_000 - (Date.now() - held.since)));
  const { status, waiting } = await waitingNow(ctx);
  const path = ctx.save(`${name}.txt`, `waited ${Math.round((Date.now() - held.since) / 1000)} s since Connect listed the call\n$ enclavis-connect status\n${status.out}`);
  const ended = await Promise.race([asking, pause(0)]);
  if (ended) fail("OpenCode gave up while the call waited for the owner.", path, ctx.save(`${name}-opencode-ended.txt`, `exit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`));
  if (!waiting.some((each) => each.invocationId === held.waiting.invocationId)) fail("The call stopped waiting before the owner answered.", path);
  if (waiting.length !== 1) fail(`Connect lists ${waiting.length} waiting note calls, not one: the harness sent the call again.`, path);
  return path;
};

/** A call Connect handed back still waiting leaves the model to call resume, or to give up; OpenCode prints each call it makes. */
const askedAgain = (done, path) => {
  if (/enclavis-connect_resume|name:\s*\\?"resume\\?"/.test(`${done.out}\n${done.err}`)) fail("Connect handed the call back while it waited, and OpenCode had to ask again with resume.", path);
};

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
      state.asking = ctx.type(`opencode run --print-logs -m ${model} "${ask}"`, { timeoutMs: 600_000 });
      state.held = await listedAsWaiting(ctx, state.asking, "approval-waiting");
      state.waiting = state.held.waiting;
      return state.held.path;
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
    user: "Leaves the call waiting for two and a half minutes. Then allows it once from the owner terminal: invocations.resume with --confirm.",
    see: "After two and a half minutes the call still waits, once, and OpenCode is still working on it. Then the call completes, and Team notes answers that the note is saved.",
    run: async (ctx, state) => {
      const waited = await stillWaitingLong(ctx, state.asking, state.held, "approval-waiting-after-150s");
      const { invocationId, continuationId } = state.waiting;
      const typed = await ctx.check("allow-once", `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId, continuationId, decision: "approve" })}' --confirm`, ["\"completed\"", note]);
      return [waited, typed.path];
    },
  },
  {
    user: "Reads OpenCode's answer.",
    see: "OpenCode says the note was saved. Team notes served the call exactly once. OpenCode never had to ask Connect again whether the owner had answered.",
    run: async (ctx, state) => {
      const done = await state.asking;
      const path = ctx.save("opencode-answer.txt", `$ opencode run -m ${model} "${ask}"\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      askedAgain(done, path);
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
  {
    user: `Types: opencode run -m ${model} "${askDenied}"`,
    see: "Connect lists the new call as waiting for the owner.",
    run: async (ctx, state) => {
      state.askingDenied = ctx.type(`opencode run --print-logs -m ${model} "${askDenied}"`, { timeoutMs: 600_000 });
      state.heldDenied = await listedAsWaiting(ctx, state.askingDenied, "deny-waiting");
      return state.heldDenied.path;
    },
  },
  {
    user: "Leaves it waiting for two and a half minutes, then denies it from the owner terminal: invocations.resume with decision deny and --confirm.",
    see: "After two and a half minutes the call still waits, once. The deny is taken, and nothing waits any more.",
    run: async (ctx, state) => {
      const waited = await stillWaitingLong(ctx, state.askingDenied, state.heldDenied, "deny-waiting-after-150s");
      const { invocationId, continuationId } = state.heldDenied.waiting;
      const typed = await ctx.check("deny", `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId, continuationId, decision: "deny" })}' --confirm`, []);
      const after = await waitingNow(ctx);
      const left = ctx.save("deny-nothing-waits.txt", `$ enclavis-connect status\n${after.status.out}`);
      if (after.waiting.length !== 0) fail("A note call still waits after the deny.", typed.path, left);
      return [waited, typed.path, left];
    },
  },
  {
    user: "Reads OpenCode's answer.",
    see: "OpenCode says the note was not saved. Team notes never served the denied note, and still holds only the first one. OpenCode never had to ask Connect again.",
    run: async (ctx, state) => {
      const done = await state.askingDenied;
      const path = ctx.save("opencode-answer-denied.txt", `$ opencode run -m ${model} "${askDenied}"\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      askedAgain(done, path);
      const served = ctx.save("team-notes-served-after-deny.txt", `${JSON.stringify(state.fixtures.notes.saved, null, 2)}\n`);
      if (done.code !== 0) fail(`OpenCode ended with exit ${done.code}.`, path);
      if (!/(not|n't|wasn.t|denied|declined|rejected)/i.test(done.out)) fail("OpenCode did not say the note was not saved.", path);
      if (state.fixtures.notes.saved.length !== 1 || state.fixtures.notes.saved.some((each) => each.text === denied)) fail("Team notes served the denied note.", served, path);
      return [path, served];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity shows the denied call as denied by you.",
    run: async (ctx) => (await ctx.check("activity-denied", "enclavis-connect log --limit 10", /Add a note to the team notes.*denied/i)).path,
  },
  {
    user: `Types: opencode run -m ${model} "${askAlways}". Then types: enclavis-connect waiting`,
    see: "Connect lists the call as waiting for the owner: an approval from OpenCode to use Add a note to the team notes, with once, always and deny offered.",
    run: async (ctx, state) => {
      state.askingAlways = ctx.type(`opencode run --print-logs -m ${model} "${askAlways}"`, { timeoutMs: 600_000 });
      for (let tries = 0; tries < 120 && state.alwaysItem === undefined; tries += 1) {
        const { typed, items } = await waitingList(ctx);
        if (items[0]) { state.alwaysItem = items[0]; state.alwaysPath = ctx.save("waiting-always.txt", `$ enclavis-connect waiting\n${typed.out}`); break; }
        const ended = await Promise.race([state.askingAlways, pause(2_000)]);
        if (ended) fail("OpenCode ended before it asked Connect to add the note.", opencodeSaid(ctx, "waiting-always-opencode-ended.txt", askAlways, ended));
      }
      if (state.alwaysItem === undefined) fail("enclavis-connect waiting listed no note call in four minutes.", ctx.save("waiting-always-none.txt", (await ctx.type("enclavis-connect waiting")).out));
      const { kind, harness, decisions } = state.alwaysItem;
      if (kind !== "approval" || harness !== "OpenCode" || !["once", "always", "deny"].every((each) => decisions.includes(each))) fail(`The waiting item reads kind ${kind}, harness ${harness}, answers ${decisions.join(", ")}.`, state.alwaysPath);
      return state.alwaysPath;
    },
  },
  {
    user: "Answers it always from the owner terminal: enclavis-connect waiting reply <id> always --confirm. Reads OpenCode's answer.",
    see: "The call completes and Team notes saves the note. Nothing waits any more. OpenCode says the note was saved.",
    run: async (ctx, state) => {
      const typed = await ctx.check("reply-always", `enclavis-connect waiting reply ${state.alwaysItem.id} always --confirm`, ["\"completed\"", always]);
      const done = await state.askingAlways;
      const path = opencodeSaid(ctx, "opencode-answer-always.txt", askAlways, done);
      const left = await waitingList(ctx);
      const empty = ctx.save("always-nothing-waits.txt", `$ enclavis-connect waiting\n${left.typed.out}`);
      if (done.code !== 0) fail(`OpenCode ended with exit ${done.code}.`, path);
      if (!/saved/i.test(done.out)) fail("OpenCode did not say the note was saved.", path);
      if (!state.fixtures.notes.saved.some((each) => each.text === always)) fail("Team notes did not save the note answered always.", typed.path);
      if (left.items.length !== 0) fail("A note call still waits after the always answer.", empty);
      return [typed.path, path, empty];
    },
  },
  {
    user: `Types: opencode run -m ${model} "${askAgain}"`,
    see: "OpenCode adds the note at once. No card shows and nothing waits for the owner at any time. Team notes saved it, and holds three notes.",
    run: async (ctx, state) => {
      const asking = ctx.type(`opencode run --print-logs -m ${model} "${askAgain}"`, { timeoutMs: 600_000 });
      const looks = [];
      for (let done; done === undefined;) {
        const { typed, items } = await waitingList(ctx);
        looks.push(`${new Date().toISOString()} ${items.length} waiting`);
        if (items.length > 0) fail("The same call showed a card again after the always answer.", ctx.save("again-card-shown.txt", `${looks.join("\n")}\n$ enclavis-connect waiting\n${typed.out}`));
        done = await Promise.race([asking, pause(2_000)]);
        if (done !== undefined) state.againDone = done;
      }
      const watched = ctx.save("again-no-card.txt", `${looks.join("\n")}\nenclavis-connect waiting was typed ${looks.length} times while OpenCode ran.\n`);
      const path = opencodeSaid(ctx, "opencode-answer-again.txt", askAgain, state.againDone);
      const served = ctx.save("team-notes-served-after-always.txt", `${JSON.stringify(state.fixtures.notes.saved, null, 2)}\n`);
      if (state.againDone.code !== 0) fail(`OpenCode ended with exit ${state.againDone.code}.`, path);
      if (!/saved/i.test(state.againDone.out)) fail("OpenCode did not say the note was saved.", path);
      if (state.fixtures.notes.saved.map((each) => each.text).join("|") !== [note, always, again].join("|")) fail("Team notes does not hold the three allowed notes, in order.", served, path);
      return [watched, path, served];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "The newest note call shows as done with no approval: the always answer covered it. The one before it shows as approved by you.",
    run: async (ctx) => {
      const typed = await ctx.check("activity-always", "enclavis-connect log --limit 10", []);
      const [newest, before] = typed.out.split("\n").filter((each) => each.includes(`|  ${tool}  |`));
      if (!/\| {2}done {2}\| {2}\d+ ms$/.test(newest ?? "")) fail("The newest note call is not done with no approval.", typed.path);
      if (!/approved by you$/.test(before ?? "")) fail("The note call answered always does not show as approved by you.", typed.path);
      return typed.path;
    },
  },
];
