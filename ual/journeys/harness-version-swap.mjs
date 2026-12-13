// Harness version swap: OpenCode is attached, then the person updates it to a version Connect never tested.
// Connect checks the new version by itself and keeps it attached, with one quiet line in Activity.
// Then a version that never reaches Connect: Connect asks for Repair with the reason, and one press fixes it.
import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Harness version swap";
export const needs = ["opencode"];

const next = process.env.UAL_OPENCODE_NEXT;
const broken = "2.6.0";
// Connect adds its model to OpenCode, and the person picks it: Connect does not set OpenCode's default model.
const connectModel = "enclavis-connect/echo";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Points the person's opencode at another program, as an update in place does. */
const swap = (ctx, target) => { unlinkSync(join(ctx.bin, "opencode")); symlinkSync(target, join(ctx.bin, "opencode")); };

const opencodeRow = async (ctx) => {
  const status = await ctx.type("enclavis-connect status");
  return { status, row: JSON.parse(status.out).product.agentAccess.agents.find((agent) => agent.agentId === "opencode") };
};

/** Reads status, which makes Connect look at OpenCode again, until Activity has the line or ten minutes pass. */
const activityLine = async (ctx, name, wanted) => {
  for (let tries = 0; tries < 120; tries += 1) {
    await opencodeRow(ctx);
    const log = await ctx.type("enclavis-connect log --limit 10");
    if (log.out.includes(wanted)) return ctx.save(`${name}.txt`, `$ enclavis-connect log --limit 10\n${log.out}`);
    await pause(5_000);
  }
  fail(`Activity did not say "${wanted}" in ten minutes.`, ctx.save(`${name}-none.txt`, (await ctx.type("enclavis-connect log --limit 10")).out), join(ctx.dir, "daemon.log"));
};

const modelCall = async (ctx, state, name) => {
  const before = state.fixtures.model.calls.length;
  const asked = await ctx.check(name, `opencode run -m ${connectModel} "Reply with the single word ok"`, [/^ok\s*$/m], { timeoutMs: 300_000 });
  if (state.fixtures.model.calls.length === before) fail("OpenCode answered, but no call reached Connect's model.", asked.path);
  return asked.path;
};

export const steps = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode is attached to Connect. A newer OpenCode, never tested with this Connect, is on the Mac.",
    run: async (ctx, state) => {
      if (!next) fail("UAL_OPENCODE_NEXT names no newer OpenCode.");
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const setup = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      // OpenCode 1.x prints the bare version; 2.x prints "opencode v2.5.1".
      state.from = /\d+\.\d+\.\d+/.exec((await ctx.check("old-version", "opencode --version", /\d+\.\d+\.\d+/)).out)[0];
      state.to = /\d+\.\d+\.\d+/.exec((await ctx.check("new-version-on-disk", `"${next}" --version`, /\d+\.\d+\.\d+/)).out)[0];
      if (state.from === state.to) fail(`Both OpenCodes are ${state.from}; the swap would change nothing.`);
      return setup;
    },
  },
  {
    setup: "The person updates OpenCode in place: the same opencode command now runs the newer version.",
    run: async (ctx, state) => { swap(ctx, next); return (await ctx.check("swapped-version", "opencode --version", state.to)).path; },
  },
  {
    user: "Waits, then types: enclavis-connect log",
    see: "\"OpenCode updated to <new version>. Still connected.\" No press was needed.",
    run: async (ctx, state) => {
      const line = await activityLine(ctx, "activity-still-connected", `OpenCode updated to ${state.to}. Still connected.`);
      const { row } = await opencodeRow(ctx);
      const shown = ctx.save("status-after-update.txt", `${JSON.stringify(row, null, 2)}\n`);
      if (row?.attached !== true || row.needsRepair === true || row.binaryVersion !== state.to) fail("After the check OpenCode is not attached at the new version.", shown, join(ctx.dir, "daemon.log"));
      return [line, shown];
    },
  },
  {
    user: `Types: opencode run -m ${connectModel} "Reply with the single word ok"`,
    see: "OpenCode answers ok, through Connect's model.",
    run: async (ctx, state) => modelCall(ctx, state, "model-call-after-update"),
  },
  {
    user: "Types enclavis-connect link, opens the link, clicks Activity, then Harnesses.",
    see: "Activity has the line. Harnesses shows OpenCode connected, with no Needs attention.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.click("Activity");
      await state.browser.see(`OpenCode updated to ${state.to}. Still connected.`, { name: "no-activity-line" });
      const activity = await state.browser.shot("activity-still-connected");
      await state.browser.click("Harnesses");
      await state.browser.see("OpenCode", { name: "no-opencode" });
      const harnesses = await state.browser.shot("harnesses-after-update");
      if ((await state.browser.text()).includes("Needs attention")) fail("Harnesses says Needs attention after a passed check.", harnesses);
      return [link, activity, harnesses];
    },
  },
  {
    setup: `Negative case: the opencode command now runs a build that says it is ${broken} but never reaches Connect.`,
    run: async (ctx, state) => {
      const fake = join(ctx.dir, "opencode-broken");
      writeFileSync(fake, `#!/bin/sh\n[ "$1" = --version ] && { echo ${broken}; exit 0; }\nexit 0\n`, { mode: 0o755 });
      swap(ctx, fake);
      return (await ctx.check("broken-version", "opencode --version", broken)).path;
    },
  },
  {
    user: "Waits, then types: enclavis-connect log, and enclavis-connect status.",
    see: `"OpenCode ${broken} did not reach Connect's model when Connect checked it after the update." Status says OpenCode needs repair, with that reason.`,
    run: async (ctx) => {
      const line = await activityLine(ctx, "activity-check-failed", `OpenCode ${broken} did not reach Connect's model when Connect checked it after the update.`);
      const { row } = await opencodeRow(ctx);
      const shown = ctx.save("status-after-broken.txt", `${JSON.stringify(row, null, 2)}\n`);
      if (row?.attached !== false || row.needsRepair !== true || row.repair?.reason !== "version_check_failed") fail("A version that failed its check is not marked for Repair with the reason.", shown);
      return [line, shown];
    },
  },
  {
    setup: "The person puts the newer OpenCode back.",
    run: async (ctx, state) => { swap(ctx, next); return (await ctx.check("restored-version", "opencode --version", state.to)).path; },
  },
  {
    user: "Opens a new link, clicks Harnesses, clicks OpenCode, reads the reason, clicks Repair, then Repair OpenCode.",
    see: "Needs attention. OpenCode's page says what failed when Connect checked it, and to choose Repair. After one Repair: \"OpenCode is repaired.\"",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-needs-attention" });
      await state.browser.click("OpenCode");
      await state.browser.see(`OpenCode ${broken} did not reach Connect's model when Connect checked it after the update. Choose Repair.`, { name: "no-reason" });
      const needs = await state.browser.shot("harness-needs-repair");
      await state.browser.click("Repair");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog" });
      await state.browser.click("Repair OpenCode");
      await state.browser.see("OpenCode is repaired.", { timeoutMs: 300_000, name: "not-repaired" });
      const repaired = await state.browser.shot("repaired");
      await state.browser.click("Done");
      const { row } = await opencodeRow(ctx);
      const shown = ctx.save("status-after-repair.txt", `${JSON.stringify(row, null, 2)}\n`);
      if (row?.attached !== true || row.needsRepair === true) fail("After Repair OpenCode is not attached.", shown);
      return [link, needs, repaired, shown];
    },
  },
  {
    user: `Types: opencode run -m ${connectModel} "Reply with the single word ok"`,
    see: "OpenCode answers ok, through Connect's model.",
    run: async (ctx, state) => modelCall(ctx, state, "model-call-after-repair"),
  },
];
