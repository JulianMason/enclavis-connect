import { join } from "node:path";
import { steps as approval } from "./phone-approve.mjs";
import { pause, phoneSteps, signs } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { asWindow, programAskShown } from "../lib/window-seat.mjs";

export const title = "Phone reconnect: keep the open session and retire a request answered on the Mac";
export const needs = [];

export const steps = [
  // Reuse the window seat, pairing, confirmation and open Laptop request.
  ...approval.slice(0, phoneSteps.length + 3),
  {
    user: "Loses the phone connection, approves in the Mac window, then gets back online.",
    see: "The same session returns, without an approval button, another passkey or a phone reply.",
    run: async (ctx, state) => {
      const { browser, laptop } = state;
      const before = await signs(browser, state);
      const route = await browser.evaluate("location.href");
      const { ask } = await programAskShown(ctx, state, "offline");
      const counts = async (name) => {
        const result = await ctx.check(name, `sqlite3 "${join(ctx.data, "connect.sqlite")}" "SELECT count(*) FILTER (WHERE operation = 'session.permissions' AND stage = 'answered' AND status = 200), count(*) FILTER (WHERE operation LIKE 'permission.reply%' AND stage = 'asked') FROM phone_actions WHERE target LIKE '%${laptop.ask.sessionID}%'"`);
        return result.out.trim().split("|").map(Number);
      };
      const [reads] = await counts("before-drop");
      await browser.evaluate(`window.dispatchEvent(new Event('offline'))`);
      await browser.see("Reconnecting to your Mac", { name: "missing-recovery" });
      const approved = await asWindow(ctx, state.seat, "browser_access.change", "commit", { op: "approve", askId: ask.askId });
      if (approved.status !== 200) fail("The Mac did not answer the request.");
      const ended = await laptop.running;
      await browser.evaluate(`window.dispatchEvent(new Event('online'))`);
      for (let i = 0; i < 40; i++) {
        await pause(500);
        const [total, replies] = await counts(`recovery-${i}`);
        if (replies) fail("The phone sent a reply during recovery.");
        if (total <= reads || /Reconnecting to your Mac|A program on your Mac asks/.test(await browser.text())) continue;
        if (await browser.evaluate("location.href") !== route || await signs(browser, state) !== before) fail("The session changed or the phone signed again.");
        return [ended.path, await browser.shot("recovered-session")];
      }
      fail("The phone did not refresh the session's requests.", await browser.shot("stale-request"));
    },
  },
];
