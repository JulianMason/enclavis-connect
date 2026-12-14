import { beforeStart } from './phone-live-reconnect.mjs';
import { steps as remote } from './phone-remote.mjs';
import { pause, phoneSteps, rows, signs } from '../lib/phone.mjs';
import { fail } from '../lib/scratch.mjs';

export { beforeStart };
export const title = 'Phone: unlock repeatedly and recover the same session list';
export const needs = ['opencode'];
export const unlockRepeatedly = {
    user: 'Reopen the paired phone three times and use the passkey each time.',
    see: 'The same session returns and the Mac answers each fresh list request.',
    run: async (ctx, state) => {
      const { browser } = state;
      const id = (await rows(browser))[0]?.session;
      if (!id) fail('No session after pairing.');
      const observations = [];
      for (let attempt = 1; attempt <= 3; attempt++) {
        const before = await signs(browser, state);
        await browser.go(await browser.evaluate('location.origin + "/"'));
        await browser.see('Use passkey');
        const start = Date.now();
        await browser.click('Use passkey');
        for (; Date.now() - start < 60000; await pause(300)) {
          if ((await rows(browser)).some(row => row.session === id)) break;
        }
        if (!(await rows(browser)).some(row => row.session === id) || await signs(browser, state) <= before) fail('The authenticated list did not return.', await browser.shot(`login-${attempt}`));
        const current = await browser.evaluate(`fetch('/api/session?limit=50&parentID=null').then(async response => response.ok && (await response.json()).data.some(item => item.id === ${JSON.stringify(id)}))`);
        if (!current) fail('The session was visible but the Mac did not return it.');
        observations.push({ attempt, elapsedMs: Date.now() - start });
        ctx.save('login-times.json', JSON.stringify(observations));
      }
      return browser.shot('unlocked');
    },
  };

export const steps = [
  ...remote.slice(0, phoneSteps.length + 2),
  unlockRepeatedly,
  remote[phoneSteps.length + 2],
];
