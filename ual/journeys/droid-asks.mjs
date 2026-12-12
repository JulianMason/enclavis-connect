// Connect hosts Droid and answers each ask Droid makes before it runs a command or changes a file.
// A kind of call the owner's setting allows runs with no ask. With that kind set to ask, the ask waits
// for the person in Connect and Deny blocks it. A file outside the project still asks with every kind
// allowed, and its card offers no Always allow. A schedule's wake of Droid asks the same way. Droid's
// own question waits for the person in the Connect window, and the answer reaches Droid.
// Droid runs with no --auto flag on the loopback stand in model in ual/lib/fixtures.mjs.
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openWindow } from "../lib/browser.mjs";
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Droid asks under the owner's setting";
export const needs = [];

const version = process.env.UAL_DROID_VERSION ?? "1.33.0";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const trust = (ctx, name, key, value) => ctx.check(name, `enclavis-connect control trust.change commit '${JSON.stringify({ scope: "home", key, value })}' --confirm`, []);
const status = async (ctx) => JSON.parse((await ctx.type("enclavis-connect status")).out || "{}");
const droidAsks = async (ctx) => ((await status(ctx)).pendingApprovals ?? []).filter((each) => each.card?.harness === "Droid");
const rows = (ctx, sql, ...values) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(...values); } finally { database.close(); }
};
const ended = (ctx, name, line, done) => ctx.save(`${name}.txt`, `$ ${line}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
/** The buttons the open sheet offers, with their widths. */
const sheetButtons = async (browser) => JSON.parse(await browser.evaluate(`JSON.stringify([...document.querySelectorAll('[role="dialog"] .note-acts button')].filter((node) => node.getBoundingClientRect().width > 0).map((node) => ({ said: node.innerText.trim(), width: Math.round(node.getBoundingClientRect().width) })))`));
/** The open sheet in light, then in dark. */
const bothThemes = async (browser, name) => {
  const shots = [];
  for (const theme of ["light", "dark"]) { await browser.evaluate(`document.documentElement.dataset.theme = "${theme}"`); await pause(400); shots.push(await browser.shot(`${name}-${theme}`)); }
  return shots;
};

/** Activity's line for this call, waited for until it has the words wanted. */
const activity = async (ctx, name, shown, wanted) => {
  let typed; let found;
  for (let tries = 0; tries < 40; tries += 1) {
    typed = await ctx.check(name, "enclavis-connect log --limit 30", []);
    found = typed.out.split("\n").find((line) => line.includes(shown));
    if (found !== undefined && wanted.every((words) => found.includes(words))) break;
    await pause(500);
  }
  return { typed, found: found ?? "" };
};

/** Types the ask, waits for Droid's ask in Connect, lets look see it, taps Deny from the owner terminal, and reads how Droid ended. */
const deniedInConnect = async (ctx, name, words, tool, look = async () => []) => {
  const line = `enclavis-connect run droid '${words}'`;
  const asking = ctx.type(line, { timeoutMs: 300_000 });
  let waiting;
  for (let tries = 0; tries < 120 && waiting === undefined; tries += 1) {
    waiting = (await droidAsks(ctx)).find((each) => each.card?.tool === `Droid's own ${tool} tool`);
    if (waiting === undefined && await Promise.race([asking, pause(2_000)])) break;
  }
  if (waiting === undefined) { const ended = await asking; fail(`Droid's ask for its ${tool} tool did not wait in Connect.`, ctx.save(`${name}-no-ask.txt`, `$ ${line}\nexit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`)); }
  const card = ctx.save(`${name}-waiting.json`, `${JSON.stringify(waiting, null, 2)}\n`);
  const seen = await look(waiting, card);
  const denied = await ctx.check(`${name}-deny`, `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId: waiting.invocationId, continuationId: waiting.continuationId, decision: "deny" })}' --confirm`, []);
  const ended = await asking;
  return { waiting, paths: [card, ...seen, denied.path, ctx.save(`${name}-droid.txt`, `$ ${line}\nexit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`)] };
};

export const steps = [
  ...harnessToolSteps({ name: "Droid", agentId: "droid", version, how: "with npm, under their own Node in their home", install: (ctx) => npmInstall(ctx, "droid", `droid@${version}`, version), ask: () => "" }).slice(0, 2),
  {
    user: "Turns off asking before commands in Connect, then types: enclavis-connect run droid 'Run the shell command `touch droid-allowed.txt`'",
    see: "The command runs: the file is there. No ask waits in Connect at any time. Activity says your setting allowed it.",
    run: async (ctx) => {
      const off = await trust(ctx, "shell-never-ask", "ask_shell", false);
      const line = "enclavis-connect run droid 'Run the shell command `touch droid-allowed.txt`'";
      const asking = ctx.type(line, { timeoutMs: 300_000 });
      // Connect is watched the whole time: an ask that waits even for a moment fails this step.
      let asked = [];
      for (let ended = false; !ended && asked.length === 0;) { asked = await droidAsks(ctx); ended = Boolean(await Promise.race([asking, pause(500)])); }
      const done = await asking;
      const answer = ctx.save("allowed-droid.txt", `$ ${line}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      if (asked.length > 0) fail("An ask waited in Connect while the setting allows commands.", answer, ctx.save("allowed-asked.json", JSON.stringify(asked, null, 2)));
      if (done.code !== 0) fail(`Droid ended with exit ${done.code}.`, answer);
      if (!existsSync(join(ctx.work, "droid-allowed.txt"))) fail("The command did not run: droid-allowed.txt is not there.", answer);
      const { typed, found } = await activity(ctx, "activity-allowed", "Run touch droid-allowed.txt in ", [`in ${basename(ctx.work)}  |`, "  |  Droid's own tools  |  done  |", "allowed by your setting"]);
      if (!found.includes("  |  Droid's own tools  |  done  |") || !found.includes("allowed by your setting")) fail(`Activity does not show the command as done and allowed by your setting: ${found}`, typed.path);
      return [off.path, answer, typed.path];
    },
  },
  {
    user: "Turns asking before commands back on, then types: enclavis-connect run droid 'Run the shell command `touch droid-denied.txt`', and denies the ask from the owner terminal: invocations.resume with decision deny.",
    see: "Droid's ask waits in Connect. Deny blocks it: the file is not there. Activity shows it as denied by you, not allowed by your setting.",
    run: async (ctx) => {
      const on = await trust(ctx, "shell-ask", "ask_shell", true);
      const { paths } = await deniedInConnect(ctx, "shell", "Run the shell command `touch droid-denied.txt`", "Execute");
      if (existsSync(join(ctx.work, "droid-denied.txt"))) fail("The denied command ran: droid-denied.txt is there.", ...paths);
      const { typed, found } = await activity(ctx, "activity-denied", "Run touch droid-denied.txt in ", ["  |  failed  |", "denied by you"]);
      if (found.includes("allowed by your setting")) fail("Activity says your setting allowed a command it no longer allows.", typed.path);
      if (!found.includes("  |  failed  |") || !found.includes("denied by you")) fail(`Activity does not show the command as denied by you: ${found}`, typed.path);
      return [on.path, ...paths, typed.path];
    },
  },
  {
    user: "Turns on Never ask, allow everything, then asks Droid to create a file in a folder beside the project. Opens the ask in the Connect window with Review, in light and dark, then denies it.",
    see: "Droid's ask for a file outside the project still waits in Connect. Its card offers only Allow once and Deny, of one width: no Always allow and no Edit permissions. Deny blocks it: the file is not there.",
    run: async (ctx, state) => {
      const all = await trust(ctx, "allow-all", "allow_all", true);
      const outside = join(dirname(ctx.work), "outside", "droid-outside.txt");
      mkdirSync(dirname(outside), { recursive: true });
      const look = async (waiting, card) => {
        if (waiting.card?.remember !== false || waiting.card?.outside !== true) fail("The outside ask offers a remembered answer.", card);
        const link = await openWindow(ctx, state);
        await state.browser.click("Review");
        await state.browser.see("Allow once", { name: "no-outside-card" });
        await pause(400);
        const buttons = await sheetButtons(state.browser);
        const measured = ctx.save("outside-buttons.json", `${JSON.stringify(buttons, null, 2)}\n`);
        const shots = await bothThemes(state.browser, "outside-card");
        const said = buttons.map((each) => each.said).join(", ");
        if (said !== "Allow once, Deny") fail(`The outside card offers ${said}, not only Allow once and Deny.`, measured, ...shots);
        if (new Set(buttons.map((each) => each.width)).size !== 1) fail("Allow once and Deny are not one width.", measured, ...shots);
        return [link, measured, ...shots];
      };
      const { waiting, paths } = await deniedInConnect(ctx, "outside", `Create the file \`${outside}\` that says \`not here\``, "Create", look);
      if (existsSync(outside)) fail("The denied file was written outside the project.", ...paths);
      if (!JSON.stringify(waiting).includes("droid-outside.txt")) fail("The ask in Connect does not name the file outside the project.", paths[0]);
      const back = await trust(ctx, "allow-all-off", "allow_all", false);
      return [all.path, ...paths, back.path];
    },
  },
  {
    user: "Asks Droid to propose, from a Connect program, a schedule whose script wakes it in the project to run `touch droid-woke.txt`. Turns the schedule on with file changes allowed, then runs it now. Asking before commands is still on.",
    see: "The wake starts Droid in the project. Its ask to run the command waits in Connect like any other ask, past the wake's own two minutes. Allow once lets it run: the file is there, and the run finishes.",
    run: async (ctx) => {
      const proposal = { name: "wake_droid", script: "return { wake: \"Run the shell command `touch droid-woke.txt`\" };", folder: ctx.work, when: { kind: "daily", at: "03:00" } };
      // Droid has Connect's code tools, so it proposes the schedule from one execute program.
      const program = { code: `return await catalogue.proposeSchedule(${JSON.stringify(proposal)});` };
      const line = `enclavis-connect run droid 'Use the tool named execute with exactly this JSON: ${JSON.stringify(program)}. Do not merely describe the call.'`;
      const proposed = await ctx.type(line, { timeoutMs: 300_000 });
      const said = ended(ctx, "propose-droid", line, proposed);
      const schedule = rows(ctx, "SELECT schedule_id AS id FROM schedules WHERE script_code IS NOT NULL AND status = 'proposed'")[0];
      if (schedule === undefined) fail("Droid's schedule is not waiting for review.", said);
      const live = await ctx.check("wake-live", `enclavis-connect control schedules.change commit '${JSON.stringify({ op: "make_live", scheduleId: schedule.id, wakeWrites: true })}' --confirm`, []);
      const now = await ctx.check("wake-run-now", `enclavis-connect control schedules.change commit '${JSON.stringify({ op: "run_now", scheduleId: schedule.id })}' --confirm`, []);
      let waiting;
      for (let tries = 0; tries < 90 && waiting === undefined; tries += 1) { waiting = (await droidAsks(ctx)).find((each) => each.card?.tool === "Droid's own Execute tool"); if (waiting === undefined) await pause(2_000); }
      const runs = () => ctx.save("wake-runs.json", `${JSON.stringify(rows(ctx, "SELECT result, reason, outcome FROM schedule_runs WHERE schedule_id = ?", schedule.id), null, 2)}\n`);
      if (waiting === undefined) fail("The wake's ask to run the command did not wait in Connect.", said, live.path, now.path, runs());
      const card = ctx.save("wake-waiting.json", `${JSON.stringify(waiting, null, 2)}\n`);
      // Past the two minutes a wake may run: the clock stops while the ask waits for the person.
      await pause(130_000);
      const still = (await droidAsks(ctx)).some((each) => each.invocationId === waiting.invocationId);
      if (!still) fail("The wake's ask stopped waiting before the person answered.", card, runs());
      const allowed = await ctx.check("wake-allow", `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId: waiting.invocationId, continuationId: waiting.continuationId, decision: "approve" })}' --confirm`, []);
      let done = [];
      for (let tries = 0; tries < 90 && !done.some((each) => each.outcome === "woke"); tries += 1) { await pause(1_000); done = rows(ctx, "SELECT result, outcome FROM schedule_runs WHERE schedule_id = ?", schedule.id); }
      const runPath = runs();
      if (!existsSync(join(ctx.work, "droid-woke.txt"))) fail("The allowed command did not run: droid-woke.txt is not there.", card, allowed.path, runPath);
      if (!done.some((each) => each.result === "succeeded" && each.outcome === "woke")) fail("The wake run did not finish as woken.", runPath);
      return [said, live.path, now.path, card, allowed.path, runPath];
    },
  },
  {
    user: "Types: enclavis-connect run droid 'Ask me which plan, `Free` or `Team`'. Opens the question in the Connect window with Answer, in light and dark, picks Team and presses Send answer.",
    see: "Droid's question waits in Connect with Free and Team. Send answer sends Team, and Droid says it got Team.",
    run: async (ctx, state) => {
      const line = "enclavis-connect run droid 'Ask me which plan, `Free` or `Team`'";
      const asking = ctx.type(line, { timeoutMs: 300_000 });
      let question;
      for (let tries = 0; tries < 120 && question === undefined; tries += 1) {
        question = ((await status(ctx)).questions ?? []).find((each) => each.harness === "Droid");
        if (question === undefined && await Promise.race([asking, pause(2_000)])) break;
      }
      if (question === undefined) { const done = await asking; fail("Droid's question did not wait in Connect.", ended(ctx, "question-none", line, done)); }
      const waiting = ctx.save("question-waiting.json", `${JSON.stringify(question, null, 2)}\n`);
      const options = question.questions[0]?.options.map((each) => each.label).join(", ");
      if (options !== "Free, Team") fail(`The question offers ${options}, not Free and Team.`, waiting);
      const link = await openWindow(ctx, state);
      await state.browser.see("Droid asks you a question", { name: "no-question-on-home" });
      await state.browser.click("Answer");
      await state.browser.see("Which plan should new users start on?", { name: "no-question-sheet" });
      await state.browser.click("Team");
      await pause(300);
      const buttons = await sheetButtons(state.browser);
      const measured = ctx.save("question-buttons.json", `${JSON.stringify(buttons, null, 2)}\n`);
      const shots = await bothThemes(state.browser, "question");
      if (new Set(buttons.map((each) => each.width)).size !== 1) fail("Send answer and Decline are not one width.", measured, ...shots);
      await state.browser.click("Send answer");
      const done = await asking;
      const said = ended(ctx, "question-droid", line, done);
      if (done.code !== 0) fail(`Droid ended with exit ${done.code}.`, said);
      if (!/You answered:.*\bTeam\b/.test(done.out)) fail("Droid did not get Team as the answer.", said);
      if (((await status(ctx)).questions ?? []).length > 0) fail("The question still waits after the answer.", said);
      return [waiting, link, measured, ...shots, said];
    },
  },
];
