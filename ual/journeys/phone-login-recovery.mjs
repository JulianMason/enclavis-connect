import { steps as remote } from "./phone-remote.mjs";
import { both, pause, phoneSteps, rows, signs } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { beforeStart as astraBeforeStart, prepareDelegatedOpenCode } from "./phone-live-reconnect.mjs";
export const beforeStart = (ctx, ...rest) => process.env.UAL_DELEGATION_MODEL === "gpt-6-luna" ? prepareDelegatedOpenCode(ctx, "gpt-6-luna") : astraBeforeStart(ctx, ...rest);

export const title = "Recover the same phone after a failed unlock, then enforce removal";
export const needs = ["opencode"];
const paired = phoneSteps.length + 2;

export const steps = [
  ...remote.slice(0, paired - 1),
  {
    user: "Check the pairing screen before confirming on the Mac.",
    see: "The spent invitation is already gone from the address bar.",
    run: async (ctx, { browser }) => {
      if (!await browser.evaluate(`location.pathname === '/' && !location.hash && !!document.querySelector('[data-slot=enclavis-pair-code]')`)) fail('The invitation remained in the address bar.');
      return ctx.save('invitation.json', JSON.stringify({ clearedBeforeConfirmation: true }));
    },
  },
  remote[paired - 1],
  {
    user: "Reopen with Phone remote off. Turn it back on and retry from the same unlock screen.",
    see: "An actionable error, then the same live session without another invitation.",
    run: async (ctx, state) => {
      const { browser } = state;
      const id = (await rows(browser))[0]?.session;
      if (!id?.startsWith("ses.opencode.")) fail("Missing seed session.");
      const origin = await browser.evaluate("location.origin");
      const devices = async () => {
        const list = await ctx.type("enclavis-connect devices list");
        if (list.code) fail("Could not inspect scratch phones.");
        return JSON.parse(list.out).devices.filter(d => d.kind === "phone" && !d.removedAt);
      };
      const phones = await devices();
      if (phones.length !== 1 || !phones[0].deviceId) fail("Expected one paired scratch phone.");
      state.device = phones[0].deviceId;
      await browser.go(origin + "/");
      await browser.see("Use passkey");
      const before = await signs(browser, state);
      await ctx.check("disabled", "enclavis-connect devices phone off --confirm", /"phone":\s*false/);
      await browser.click("Use passkey");
      await browser.see("Turn on Phone remote", { timeoutMs: 45_000 });
      const failed = await signs(browser, state);
      if (failed <= before || !await browser.evaluate(`!location.hash && !!document.querySelector('[role=alert]') && !document.querySelector('[data-slot=enclavis-harness-logo], [data-component=composer-editor], [data-slot=enclavis-pair-code]')`)) fail("The failed attempt did not stay at the gate.");
      const shots = await both(browser, "remote-off");
      await ctx.check("enabled", "enclavis-connect devices phone on --confirm", /"phone":\s*true/);
      await browser.click("Use passkey");
      for (const until = Date.now() + 60_000; Date.now() < until; await pause(300)) {
        if ((await rows(browser)).some(row => row.session === id)) break;
      }
      const fresh = await browser.evaluate(`fetch('/api/session?limit=50&parentID=null').then(async r => r.ok && (await r.json()).data.some(row => row.id === ${JSON.stringify(id)}))`);
      const after = await devices();
      if (!fresh || !(await rows(browser)).some(row => row.session === id) || await signs(browser, state) <= failed ||
          after.length !== 1 || after[0].deviceId !== state.device) fail("The original session or pairing did not recover.", await browser.shot("failed-retry"));
      return [...shots, ...await both(browser, "recovered")];
    },
  },
  remote[paired],
  {
    user: "Turn off Phone remote while reading the open thread. Turn it on and unlock in the same document.",
    see: "The chat locks after reconnecting to the disabled Mac. It returns only after a fresh passkey check.",
    run: async (ctx, state) => {
      const { browser } = state;
      const before = await signs(browser, state);
      const thread = await browser.evaluate('location.pathname');
      await ctx.check('off-during-chat', 'enclavis-connect devices phone off --confirm', /"phone":\s*false/);
      await browser.see('Turn on Phone remote', { timeoutMs: 45_000, name: 'still-open' });
      if (before !== await signs(browser, state) || !await browser.evaluate(`!!document.querySelector('[role=alert]') && !document.querySelector('[data-component=composer-editor], [data-slot=enclavis-harness-logo]')`)) fail('The open thread did not lock.', await browser.shot('lock-failed'));
      const locked = await both(browser, 'locked');
      await ctx.check('on-after-lock', 'enclavis-connect devices phone on --confirm', /"phone":\s*true/);
      await browser.click('Use passkey');
      const restored = () => browser.evaluate(`location.pathname === ${JSON.stringify(thread)} && !!document.querySelector('[data-component=composer-editor]') && !document.querySelector('[data-component=connect-server]')`);
      for (let i = 0; i < 200 && !await restored(); i++) await pause(300);
      if (!await restored() || await signs(browser, state) <= before || !await browser.evaluate(`fetch('/api/info').then(r => r.ok)`)) fail('Could not reopen the locked thread.', await browser.shot('lock-recovery-failed'));
      return [...locked, ...await both(browser, 'unlocked-thread')];
    },
  },
  {
    user: "Remove this phone on the scratch Mac, then try the old passkey again.",
    see: "The thread disappears. A fresh sign-in cannot reopen it or reuse the invitation.",
    run: async (ctx, state) => {
      const { browser } = state;
      const removed = await ctx.type('enclavis-connect devices remove "$DEVICE"', { env: { DEVICE: state.device } });
      if (removed.code) fail("Could not remove the scratch phone.");
      await browser.see("This phone was removed");
      const before = await signs(browser, state);
      await browser.go(await browser.evaluate('location.origin + "/"'));
      await browser.click("Use passkey");
      await browser.see("This phone was removed", { timeoutMs: 45_000 });
      if (await signs(browser, state) <= before || !await browser.evaluate(`!location.hash && !document.querySelector('[data-component=composer-editor], [data-slot=enclavis-harness-logo], [data-component=connect-server] button')`)) fail("Removal did not hold across a fresh unlock.");
      return both(browser, "removed");
    },
  },
  // End a new invitation without confirming it. Do this last so there is only one passkey during the recovery checks.
  {
    user: "Scan a new invitation. While the matching code is on screen, turn off Phone remote on the Mac.",
    see: "The spent invitation cannot be retried. The unlock screen explains how to obtain a new code.",
    run: async (ctx, state) => {
      const { browser } = state;
      await phoneSteps[1].run(ctx, state);
      const status = async () => {
        const result = await ctx.type('enclavis-connect devices list');
        if (result.code) fail('Could not check the scratch invitation.');
        return JSON.parse(result.out);
      };
      if (!(await status()).pairingUntil) fail('No outstanding invitation.');
      await ctx.check('off-before-scan', 'enclavis-connect devices phone off --confirm', /"phone":\s*false/);
      if ((await status()).pairingUntil) fail('An invitation survived Phone remote being turned off.');
      await phoneSteps[1].run(ctx, state);
      await browser.go(state.link);
      await browser.click('Make passkey and pair');
      await browser.see('Check this code on your Mac', { timeoutMs: 60_000 });
      for (let i = 0; i < 50 && !(await status()).phonePending; i++) await pause(200);
      if (!(await status()).phonePending) fail('The Mac never received the new code.');
      await ctx.check('cancel-pair', 'enclavis-connect devices phone off --confirm', /"phone":\s*false/);
      await browser.see('Ask for a new code', { timeoutMs: 30_000 });
      const gate = `!location.hash && location.pathname === '/' && !document.querySelector('[data-slot=enclavis-pair-code], [data-component=composer-editor]') && document.querySelector('[data-component=connect-server] button')?.innerText.trim() === 'Use passkey'`;
      if (!await browser.evaluate(gate)) fail('Spent invitation was offered again.');
      const failed = await both(browser, 'pair-ended');
      await browser.go(await browser.evaluate('location.origin + "/"'));
      await browser.see('Use passkey');
      const list = await ctx.type('enclavis-connect devices list');
      if (!await browser.evaluate(gate) || list.code || JSON.parse(list.out).devices.some(d => d.kind === 'phone' && !d.removedAt)) fail('The unconfirmed phone became paired or reused its invitation.');
      return [...failed, ...await both(browser, 'pair-reloaded')];
    },
  },
];
