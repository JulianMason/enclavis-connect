// Connect hosts Droid and answers each ask Droid makes before it runs a command or changes a file.
// A kind of call the owner's setting allows runs with no ask. With that kind set to ask, the ask waits
// for the person in Connect and Deny blocks it. A file outside the project still asks with every kind
// allowed. Droid runs with no --auto flag on the loopback stand in model in ual/lib/fixtures.mjs.
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Droid asks under the owner's setting";
export const needs = [];

const version = process.env.UAL_DROID_VERSION ?? "1.33.0";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const trust = (ctx, name, key, value) => ctx.check(name, `enclavis-connect control trust.change commit '${JSON.stringify({ scope: "home", key, value })}' --confirm`, []);
const droidAsks = async (ctx) => (JSON.parse((await ctx.type("enclavis-connect status")).out || "{}").pendingApprovals ?? []).filter((each) => each.card?.harness === "Droid");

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

/** Types the ask, waits for Droid's ask in Connect, taps Deny from the owner terminal, and reads how Droid ended. */
const deniedInConnect = async (ctx, name, words, tool) => {
  const line = `enclavis-connect run droid '${words}'`;
  const asking = ctx.type(line, { timeoutMs: 300_000 });
  let waiting;
  for (let tries = 0; tries < 120 && waiting === undefined; tries += 1) {
    waiting = (await droidAsks(ctx)).find((each) => each.card?.tool === `Droid's own ${tool} tool`);
    if (waiting === undefined && await Promise.race([asking, pause(2_000)])) break;
  }
  if (waiting === undefined) { const ended = await asking; fail(`Droid's ask for its ${tool} tool did not wait in Connect.`, ctx.save(`${name}-no-ask.txt`, `$ ${line}\nexit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`)); }
  const card = ctx.save(`${name}-waiting.json`, `${JSON.stringify(waiting, null, 2)}\n`);
  const denied = await ctx.check(`${name}-deny`, `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId: waiting.invocationId, continuationId: waiting.continuationId, decision: "deny" })}' --confirm`, []);
  const ended = await asking;
  return { waiting, paths: [card, denied.path, ctx.save(`${name}-droid.txt`, `$ ${line}\nexit ${ended.code}\n--- stdout\n${ended.out}\n--- stderr\n${ended.err}`)] };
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
    user: "Turns on Never ask, allow everything, then asks Droid to create a file in a folder beside the project, and denies the ask.",
    see: "Droid's ask for a file outside the project still waits in Connect. Deny blocks it: the file is not there.",
    run: async (ctx) => {
      const all = await trust(ctx, "allow-all", "allow_all", true);
      const outside = join(dirname(ctx.work), "outside", "droid-outside.txt");
      mkdirSync(dirname(outside), { recursive: true });
      const { waiting, paths } = await deniedInConnect(ctx, "outside", `Create the file \`${outside}\` that says \`not here\``, "Create");
      if (existsSync(outside)) fail("The denied file was written outside the project.", ...paths);
      if (!JSON.stringify(waiting).includes("droid-outside.txt")) fail("The ask in Connect does not name the file outside the project.", paths[0]);
      const back = await trust(ctx, "allow-all-off", "allow_all", false);
      return [all.path, ...paths, back.path];
    },
  },
];
