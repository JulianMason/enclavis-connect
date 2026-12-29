// Harness update: an old OpenCode from npm is in the person's home. Connect updates it by itself,
// to its newest release with no upper bound, and shows the update in Activity. Then the owner turns it off.
import { cpSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Harness update";
export const needs = [];

const from = process.env.UAL_UPDATE_FROM ?? "1.18.30";
// opencode-ai is OpenCode 1. OpenCode 2 is @opencode/cli: UAL_UPDATE_PACKAGE=@opencode/cli UAL_UPDATE_FROM=2.6.6.
const pkg = process.env.UAL_UPDATE_PACKAGE ?? "opencode-ai";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const node = (ctx) => join(ctx.home, ".nvm/versions/node", process.version);
const npmBin = (ctx) => ({ PATH: `${join(node(ctx), "bin")}:${ctx.env.PATH}` });

export const steps = [
  {
    setup: `The person installed OpenCode ${from} from ${pkg} with npm, under their own Node in their home. Connect starts after it.`,
    run: async (ctx, state) => {
      // A copy of the Node this suite runs on, so npm changes only the scratch home.
      cpSync(dirname(dirname(process.execPath)), node(ctx), { recursive: true, verbatimSymlinks: true });
      if (existsSync(join(ctx.bin, "opencode"))) unlinkSync(join(ctx.bin, "opencode"));
      const installed = await ctx.check("npm-install-old", `npm install --global ${pkg}@${from}`, [], { env: npmBin(ctx), timeoutMs: 600_000 });
      const version = await ctx.check("old-version", "opencode --version", from, { env: npmBin(ctx) });
      await ctx.stop();
      await ctx.start();
      for (let tries = 0; tries < 120; tries += 1) {
        if ((await ctx.type("enclavis-connect status")).code === 0) { state.restarted = Date.now(); return [installed.path, version.path]; }
        await pause(500);
      }
      fail("Connect did not answer after it started again.", join(ctx.dir, "daemon.log"));
    },
  },
  {
    user: "Waits, then types: enclavis-connect log",
    see: `Activity says "Connect updated OpenCode from ${from} to" the newest release "with npm."`,
    run: async (ctx, state) => {
      const wanted = new RegExp(`OpenCode {2}\\| {2}Connect updated OpenCode from ${from.replaceAll(".", "\\.")} to (\\d+\\.\\d+\\.\\d+) with npm\\.`);
      for (let tries = 0; tries < 120; tries += 1) {
        const log = await ctx.type("enclavis-connect log --limit 10");
        const found = wanted.exec(log.out);
        if (found) { state.to = found[1]; return ctx.save("activity-updated.txt", `$ enclavis-connect log --limit 10\n${log.out}`); }
        if (/Connect could not update OpenCode/.test(log.out)) fail("Connect tried and failed to update OpenCode.", ctx.save("activity-failed.txt", log.out), join(ctx.dir, "daemon.log"));
        await pause(5_000);
      }
      fail("No update showed in Activity in ten minutes.", ctx.save("activity-none.txt", (await ctx.type("enclavis-connect log --limit 10")).out), join(ctx.dir, "daemon.log"));
    },
  },
  {
    user: "Types: opencode --version",
    see: "The new version Activity named.",
    run: async (ctx, state) => {
      const typed = await ctx.check("new-version", "opencode --version", state.to, { env: npmBin(ctx) });
      const events = readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes("\"harness_update\""));
      return [typed.path, ctx.save("daemon-update-events.txt", `${events.join("\n")}\n`)];
    },
  },
  {
    user: "Types enclavis-connect link, opens the link, skips the setup guide, and clicks Activity.",
    see: `The OpenCode row says Updated, and "Connect updated OpenCode from ${from} to" the new version.`,
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state, { welcome: true });
      await state.browser.click("Activity");
      await state.browser.see(`Connect updated OpenCode from ${from} to ${state.to} with npm.`, { name: "no-update-row" });
      await state.browser.see("Updated", { name: "no-updated-word" });
      return [link, await state.browser.shot("activity-update")];
    },
  },
  {
    user: "Clicks Settings, then the Harness updates switch.",
    see: "\"Harnesses stay on the version they have until you update them.\" The owner terminal reads the switch as off.",
    run: async (ctx, state) => {
      await state.browser.click("Settings");
      await state.browser.see("Once a day, Connect updates each harness", { name: "no-switch-on" });
      const on = await state.browser.shot("settings-on");
      await state.browser.click("Harness updates");
      await state.browser.see("Harnesses stay on the version they have until you update them.", { name: "no-switch-off" });
      const off = await state.browser.shot("settings-off");
      const read = await ctx.check("switch-off", "enclavis-connect control product.harness_updates query '{}'", /"on":\s*false/);
      state.browser.close();
      return [on, off, read.path];
    },
  },
];
