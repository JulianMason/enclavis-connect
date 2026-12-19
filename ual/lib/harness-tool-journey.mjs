// One harness at a new version, end to end: the person installs it the way its vendor says, attaches
// it to Connect, asks it in plain words to add a team note, allows the call once, and reads Activity.
// The harness runs on the loopback stand in model through Connect, so no key and no local model is used.
import { cpSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fail } from "./scratch.mjs";
import { startFixtures } from "./fixtures.mjs";
import { attach, connectModelAndNotes } from "./setup.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The person's own Node in their scratch home, a copy of the one this suite runs on, so npm changes only that home. */
export const npmInstall = async (ctx, name, spec, version) => {
  const node = join(ctx.home, ".nvm/versions/node", process.version);
  cpSync(dirname(dirname(process.execPath)), node, { recursive: true, verbatimSymlinks: true });
  const env = { PATH: `${join(node, "bin")}:${ctx.env.PATH}` };
  const installed = await ctx.check("install", `npm install --global ${spec}`, [], { env, timeoutMs: 600_000 });
  // Their Node is on their PATH, ahead of any copy this Mac's own account has.
  rmSync(join(ctx.bin, name), { force: true }); symlinkSync(join(node, "bin", name), join(ctx.bin, name));
  return [installed.path, (await ctx.check("installed-version", `${name} --version`, version, { env })).path];
};

/**
 * The person asks the attached harness in plain words to add one note, allows the call once,
 * and reads the answer. saved: how many notes Team notes holds after this one.
 * waitsLong: the person leaves the call waiting two and a half minutes before allowing it.
 */
export const askSteps = ({ name, ask, note, saved = 1, tag = "", waitsLong = false }) => {
  const words = `Use Enclavis Connect to add a note to our Team notes that says: ${note}. Then tell me if it was saved.`;
  const line = ask(words);
  return [
    {
      user: `Types: ${line}`,
      see: `${name} works on it. Connect holds the call and lists it as waiting for the owner.`,
      run: async (ctx, state) => {
        state.asking = ctx.type(line, { timeoutMs: 420_000 });
        for (let tries = 0; tries < 120; tries += 1) {
          const status = await ctx.type("enclavis-connect status");
          const waiting = JSON.parse(status.out || "{}").pendingApprovals?.find((each) => each.card?.tool === "Add a note to the team notes");
          if (waiting) { state.waiting = waiting; state.since = Date.now(); return ctx.save(`approval-waiting${tag}.txt`, `$ enclavis-connect status\n${status.out}`); }
          const ended = await Promise.race([state.asking, pause(2_000)]);
          if (ended) fail(`${name} ended before it asked Connect to add the note.`, ctx.save(`harness-ended${tag}.txt`, `exit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`), ctx.save(`model-calls${tag}.json`, JSON.stringify(state.fixtures.model.calls, null, 2)));
        }
        fail("No approval for the note showed in four minutes.", ctx.save(`no-approval${tag}.txt`, (await ctx.type("enclavis-connect status")).out));
      },
    },
    ...waitsLong ? [{
      user: "Leaves the call waiting for two and a half minutes.",
      see: `The call still waits, once, and ${name} is still working on it.`,
      run: async (ctx, state) => {
        await pause(Math.max(0, 150_000 - (Date.now() - state.since)));
        const status = await ctx.type("enclavis-connect status");
        const waiting = (JSON.parse(status.out || "{}").pendingApprovals ?? []).filter((each) => each.card?.tool === "Add a note to the team notes");
        const path = ctx.save(`approval-waiting-after-150s${tag}.txt`, `waited ${Math.round((Date.now() - state.since) / 1000)} s since Connect listed the call\n$ enclavis-connect status\n${status.out}`);
        const ended = await Promise.race([state.asking, pause(0)]);
        if (ended) fail(`${name} gave up while the call waited for the owner.`, path, ctx.save(`harness-ended${tag}.txt`, `exit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`));
        if (!waiting.some((each) => each.invocationId === state.waiting.invocationId)) fail("The call stopped waiting before the owner answered.", path);
        if (waiting.length !== 1) fail(`Connect lists ${waiting.length} waiting note calls, not one: ${name} sent the call again.`, path);
        return path;
      },
    }] : [],
    {
      user: "Allows the call once from the owner terminal: invocations.resume with --confirm.",
      see: "The call completes, and Team notes answers that the note is saved.",
      run: async (ctx, state) => {
        const { invocationId, continuationId } = state.waiting;
        return (await ctx.check(`allow-once${tag}`, `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId, continuationId, decision: "approve" })}' --confirm`, ["\"completed\"", note])).path;
      },
    },
    {
      user: `Reads ${name}'s answer.`,
      see: `${name} says the note was saved. Team notes served the call exactly once.`,
      run: async (ctx, state) => {
        const done = await state.asking;
        const path = ctx.save(`harness-answer${tag}.txt`, `$ ${line}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
        const served = ctx.save(`team-notes-served${tag}.txt`, `${JSON.stringify(state.fixtures.notes.saved, null, 2)}\n`);
        if (done.code !== 0) fail(`${name} ended with exit ${done.code}.`, path);
        if (!/The note was saved\./.test(done.out)) fail(`${name} did not say the note was saved.`, path);
        if (state.fixtures.notes.saved.length !== saved || state.fixtures.notes.saved.at(-1).text !== note) fail(`Team notes holds ${state.fixtures.notes.saved.length} notes, not ${saved} ending with this one.`, served, path);
        return [path, served];
      },
    },
  ];
};

/**
 * name: what Activity and the owner terminal call the harness. agentId: Connect's id for it.
 * install(ctx): installs it in the scratch home and returns evidence. version: the version installed.
 * ask(words): the line the person types to ask the attached harness in plain words.
 * waitsLong: the harness keeps a call open while the owner takes minutes to answer.
 */
export const harnessToolSteps = ({ name, agentId, version, how, install, ask, waitsLong = false }) => [
  {
    setup: `The person installed ${name} ${version} ${how}. Connect has a model and the Team notes tool service, and asks before a tool changes anything, as it does by default.`,
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      return [...await install(ctx), ...await connectModelAndNotes(ctx, state.fixtures)];
    },
  },
  {
    user: `Attaches ${name}: control agents.attach prepare, then commit with --confirm.`,
    see: `Connect finds ${name} ${version}, runs its model and tool checks, and keeps the change.`,
    run: async (ctx, state) => {
      try { return await attach(ctx, agentId); } catch (error) { ctx.save("model-calls.json", JSON.stringify(state.fixtures.model.calls, null, 2)); throw error; }
    },
  },
  ...askSteps({ name, ask, note: "ship the ledger fix on Friday", waitsLong }),
  {
    user: "Types: enclavis-connect log",
    see: `Activity shows ${name}'s Add a note to the team notes call as done and approved by you.`,
    run: async (ctx) => (await ctx.check("activity", "enclavis-connect log --limit 10", new RegExp(`${name} {2}\\| {2}Add a note to the team notes {2}\\| {2}Team notes {2}\\| {2}done {2}\\| {2}\\d+ ms {2}\\| {2}approved by you`))).path,
  },
];
