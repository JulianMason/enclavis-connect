import { steps as remote } from "./phone-remote.mjs";
import { both, pause, phoneSteps, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
export { beforeStart } from "./phone-files.mjs";

export const title = "Phone: notification settings and a private permission prompt boundary";
export const needs = ["opencode"];
export const steps = [
  ...remote.slice(0, phoneSteps.length + 2),
  {
    user: "Open mobile Settings, choose Notifications and change Agent alerts before granting device permission.",
    see: "The live worker is active. Only the separate Allow button can request permission. No session alerts appear.",
    run: async (ctx, { browser }) => {
      const check = () => browser.evaluate(`(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        const button = document.querySelector('[data-action=phone-allow-alerts]');
        const rect = button?.getBoundingClientRect();
        return { permission: Notification.permission, active: reg?.active?.state === 'activated',
          worker: reg?.active?.scriptURL === location.origin + '/sw.js', scope: reg?.scope === location.origin + '/',
          visible: !!rect && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
            button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
          enabled: document.querySelector('[data-action=settings-notifications-agent] input')?.checked,
          alerts: reg?.active && (await reg.getNotifications()).length };
      })()`);
      for (let i = 0; i < 180 && !(await check())?.active; i++) await pause(500);
      const initial = await check();
      if (!initial?.active || !initial.worker || !initial.scope || initial.permission !== 'default' || initial.alerts !== 0) fail('Need a clean origin and an active phone service worker.', ctx.save('worker.json', JSON.stringify(initial ?? null)));
      const scripts = await browser.evaluate(`Promise.all(['/sw.js', '/phone-alerts.js'].map(async path => {
        const response = await fetch(path, { cache: 'no-store' });
        const source = await response.text();
        return response.ok && /javascript/i.test(response.headers.get('content-type')) &&
          (path === '/sw.js' ? /importScripts\\([^)]*phone-alerts\\.js/.test(source) : source.includes('notificationclick'));
      }))`);
      if (scripts?.length !== 2 || !scripts.every(Boolean)) fail('Missing worker import or click handler.', ctx.save('scripts.json', JSON.stringify(scripts ?? null)));
      await browser.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 2, mobile: true });
      await tap(browser, '[data-slot=mobile-tabs-trigger]');
      await tap(browser, '[data-action=mobile-tabs-settings]');
      await tap(browser, '.settings-mobile-menu-trigger');
      const item = `.settings-mobile-menu [data-component=menu-v2-item]`;
      const index = await browser.evaluate(`[...document.querySelectorAll('${item}')].findIndex(node => node.innerText.trim() === 'Notifications')`);
      if (!Number.isInteger(index) || index < 0) fail('No mobile notification menu.', await browser.shot('menu'));
      const point = await browser.evaluate(`(() => {
        const node = document.querySelectorAll('${item}')[${index}];
        node.scrollIntoView({ block: 'center', behavior: 'instant' });
        const box = node.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      })()`);
      for (const type of ['touchStart', 'touchEnd']) await browser.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchStart' ? [point] : [] });
      await browser.see('Device permission');
      await pause(400);
      const before = await check();
      const shots = await both(browser, 'permission-default');
      await tap(browser, '[data-action=settings-notifications-agent] [data-slot=switch-control]');
      const after = await check();
      const proof = ctx.save('permission.json', JSON.stringify({ initial, scripts, before, after }));
      if (!before?.visible || before.enabled !== false || before.permission !== 'default' || !after?.enabled ||
          after.permission !== 'default' || after.alerts !== 0) fail('Changing the category must leave system permission untouched.', proof, shots);
      return [proof, ...shots, ...await both(browser, 'agent-on')];
    },
  },
];
