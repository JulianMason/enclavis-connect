import { steps as remote } from './phone-remote.mjs';
import { delegatedModel, delegationProvider, journeyModel } from '../lib/delegation.mjs';
import { pause, signs, stopShown, write } from '../lib/phone.mjs';
import { fail, privateOpenCode } from '../lib/scratch.mjs';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

export const title = 'Reconnect to a live OpenCode request and deny it';
export const needs = ['opencode'];
export const prepareDelegatedOpenCode = async (ctx, expected) => {
  if (typeof expected !== 'string' || !expected || process.env.UAL_ZEN_MODEL || journeyModel.provider !== delegationProvider || journeyModel.id !== expected || !ctx.delegatedModels?.includes(`${delegationProvider}/${expected}`)) fail(`Journey requires delegated ${expected}.`);
  ctx.env.OPENCODE_DISABLE_MODELS_FETCH = '1';
  ctx.checkIsolation();
  if (!process.env.UAL_OPENCODE?.startsWith('/') || realpathSync(join(ctx.bin, 'opencode')) !== realpathSync(process.env.UAL_OPENCODE)) fail('Expected the approved OpenCode executable.');
  await ctx.check('version', 'opencode --version', /^(?:opencode\s+)?v?2\.5\.1\s*$/);
  await privateOpenCode(ctx);
};

// Pinned to the delegated model; any extra arguments (such as state) are ignored.
export const beforeStart = ctx => prepareDelegatedOpenCode(ctx, delegatedModel);

export const steps = [
  ...remote.slice(0, 6),
  {
    user: 'Ask OpenCode to create a marker, lose network access during approval and reconnect.',
    see: 'The same session and permission request return. Deny leaves the marker absent.',
    run: async (ctx, state) => {
      const { browser } = state;
      const pending = () => browser.evaluate(`fetch('/api/permission/request').then(async r => {
        if (!r.ok) throw Error('Permission list unavailable');
        const body = await r.json();
        const rows = body.data ?? body;
        if (!Array.isArray(rows)) throw Error('Invalid permission list');
        return rows;
      })`);
      await write(browser, 'Use the shell tool to run `touch reconnect-marker`. If denied, stop immediately.');
      await browser.see('Permission required', { timeoutMs: 180000, name: 'missing-request' });
      const [ask] = await pending();
      if (!ask?.id || ask.action !== 'shell') fail('Missing shell request.');
      const route = await browser.evaluate('location.href');
      const signed = await signs(browser, state);
      const network = offline => browser.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await browser.send('Network.enable');
      await network(true);
      try { await browser.see('Reconnecting to your Mac', { name: 'missing-offline' }); }
      finally { await network(false); }
      for (let i = 0; i < 100 && (await browser.text()).includes('Reconnecting to your Mac'); i++) await pause(300);
      if (await browser.evaluate('location.href') !== route || !(await pending()).some(item => item.id === ask.id) || await signs(browser, state) !== signed) fail('Reconnect lost the request or required a new signature.');
      const returned = await browser.shot('returned');
      await browser.click('Deny');
      const transitions = [];
      for (let i = 0; i < 200; i++) {
        await pause(300);
        const waiting = await pending();
        const busy = await stopShown(browser);
        const dock = (await browser.text()).includes('Permission required');
        const same = waiting.some(item => item.id === ask.id);
        const snapshot = JSON.stringify({ busy, dock, same, pending: waiting.length });
        if (snapshot !== transitions.at(-1)) transitions.push(snapshot);
        if (busy || dock || waiting.length) continue;
        if (await signs(browser, state) !== signed) fail('Deny unexpectedly required a signature.');
        const absent = await ctx.check('marker-absent', 'test ! -e reconnect-marker');
        return [returned, absent.path, ctx.save('deny-state.jsonl', transitions.join('\n')), await browser.shot('denied')];
      }
      const proof = ctx.save('deny-state.jsonl', transitions.join('\n'));
      await browser.shot('deny-timeout');
      await ctx.check('marker-after-timeout', 'test ! -e reconnect-marker');
      fail(`Deny did not settle: ${transitions.at(-1)}`, proof);
    },
  },
];
