import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { fullConnect, openBrowser } from "../lib/browser.mjs";
import { fail, harnesses } from "../lib/scratch.mjs";

export const title = "Discover installed harnesses and resume setup without a model";
// The runner applies a delegation when it creates scratch, before the journey's startup hook.
if (process.env.UAL_DELEGATION_FILE) fail("Unset UAL_DELEGATION_FILE for discovery-live.");
const installed = Object.entries(harnesses()).filter(([, path]) => path).map(([id]) => id);
export const needs = installed.length ? installed : ["opencode"];

export const beforeStart = async (ctx) => {
  // Keep the packaged owner command reachable while the scratch daemon sees no harnesses.
  ctx.env.CONNECT = join(ctx.bin, "enclavis-connect");
  const bin = join(ctx.dir, "install-bin");
  mkdirSync(bin, { mode: 0o700 });
  ctx.env.PATH = `${bin}:/usr/bin:/bin`;
  symlinkSync(process.execPath, join(ctx.bin, "node"));
};

// Reveal the real, already-provisioned binaries to the running daemon. The
// provider journey starts on this same empty PATH, but with a usable model.
export const exposeApps = (ctx, names) => {
  ctx.guard?.();
  const bin = join(ctx.dir, "install-bin");
  if (!names.length || names.some(name => !installed.includes(name)) || realpathSync(bin) !== bin || ctx.env.PATH !== `${bin}:/usr/bin:/bin`) fail("Unexpected return path.");
  symlinkSync(process.execPath, join(bin, "node"));
  for (const name of names) symlinkSync(realpathSync(join(ctx.bin, name)), join(bin, name));
};

const discover = async (ctx, name, expected) => {
  for (const until = Date.now() + 30_000; Date.now() < until; await pause(300)) {
    const status = await ctx.type(`exec "$CONNECT" control product.status query '{}'`, { timeoutMs: 10_000 });
    if (status.code) fail("Could not read scratch Connect status.");
    let read;
    try { read = JSON.parse(status.out); } catch { fail("Invalid scratch status."); }
    ctx.verifyStatus?.(read);
    const { product, browser } = read;
    if (read.paused || !product.daemon.diagnostics.database.path.startsWith(`${ctx.data}/`) || product.enclavisAccount.state !== "signed_out" ||
        product.connections.toolSources.length || product.enclavisConnections.toolSources.length ||
        product.enclavisConnections.models.length || product.connections.harnessSignIns?.length || product.agentAccess.agents.some(a => a.attached) ||
        product.usage.status !== "empty") fail("Expected an unused, signed-out scratch Connect.");
    const agents = product.agentAccess.agents.filter(row => row.attachmentKind === "certified_agent");
    if (product.daemon.status !== "healthy" || agents.some(row => row.detecting)) continue;
    const found = agents.filter(row => row.installed);
    const path = ctx.save(`${name}.json`, JSON.stringify(found.map(({ agentId, binaryVersion, supported, attached }) =>
      ({ agentId, binaryVersion, supported, attached })), null, 2));
    if (!isDeepStrictEqual(found.map(row => row.agentId).sort(), [...expected].sort())) fail("Discovery disagrees with the harnesses on the scratch PATH.", path);
    if (agents.some(row => row.attached || row.generation || row.lastGeneration) || product.connections.models.length) fail("Expected no attachments or models.", path);
    const labels = found.filter(row => row.certified && row.supported && !row.needsDetach).map(row => row.displayName).sort();
    if (expected.length !== labels.length) fail("Expected a supported version for each installed harness.", path);
    return { labels, path, origin: browser.origin, pid: product.daemon.diagnostics.processId, startedAt: product.daemon.diagnostics.startedAt };
  }
  fail("Harness discovery did not settle in 30 seconds.");
};

// openWindow skips the guide and records the one-use link. Keep it out of the report.
const openGuide = async (ctx, browser, origin) => {
  const link = await ctx.type('exec "$CONNECT" link', { timeoutMs: 15_000 });
  if (link.code || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !link.out.startsWith(`${origin}/#ticket=`) || !/^http:\/\/127\.0\.0\.1:\d+\/#ticket=[\w-]{43}$/.test(link.out.trim())) fail("No scratch window link.");
  await browser.go(link.out.trim());
  if (await browser.evaluate('location.origin') !== origin) fail('Wrong discovery origin.');
  await fullConnect(browser);
  await browser.see("Set up Enclavis Connect");
};

const checkGuide = async (browser, labels, name, omitted) => {
  await browser.see("Browse all providers");
  if (labels.length) await browser.see(`${labels.length - (omitted ? 1 : 0)} of ${labels.length} selected`);
  const tiles = await browser.evaluate(`Array.from(document.querySelectorAll('[aria-labelledby="setup-found"] button'), button =>
    [button.querySelector('b').innerText, button.disabled ? null : button.getAttribute('aria-pressed')]).sort()`);
  const shot = await browser.shot(name);
  if (!isDeepStrictEqual(tiles, labels.map(label => [label, String(label !== omitted)]))) fail("Setup showed the wrong harnesses or selection.", shot);
  if (!await browser.evaluate(`document.querySelector('.welcome-foot .main:not([aria-disabled=true])')?.innerText.trim() === 'Browse all providers'`)) {
    fail("Expected choosing a provider to be the next step.", shot);
  }
  return shot;
};

// Register last so the debugging socket is still open when cleanup begins.
export const trackBrowser = (ctx, browser) => ctx.onStop(async () => {
  const profile = `--user-data-dir=${join(ctx.dir, 'browser-profile')}`;
  const processes = () => execFileSync('/bin/ps', ['-U', String(process.getuid()), '-ww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 3000 })
    .split('\n').filter(line => line.includes(profile)).map(line => Number(line.trim().split(/\s+/)[0]));
  const before = processes();
  const owners = (await browser.root.send('SystemInfo.getProcessInfo')).processInfo.filter(p => p.type === 'browser');
  if (owners.length !== 1 || !before.includes(owners[0].id) || (ctx.guard && owners[0].id !== ctx.chromePid)) fail('Cannot verify the scratch browser.');
  await browser.root.send('Browser.close');
  const deadline = Date.now() + 10000;
  while (processes().length && Date.now() < deadline) await pause(100);
  const remaining = processes();
  ctx.browserExit = { pid: owners[0].id, before, remaining };
  ctx.save('browser-exit.json', JSON.stringify(ctx.browserExit));
  if (remaining.length) fail('Scratch browser processes remained.');
});

export const steps = [
  {
    user: "Open setup without apps or models, press Look again, then open Harnesses.",
    see: "Setup offers a provider and a way to find an app. Rechecking invents no apps. Harnesses offers installation.",
    run: async (ctx, state) => {
      const empty = await discover(ctx, "empty", []);
      state.empty = empty;
      const browser = await openBrowser(ctx, { mockKeychain: ctx.env.ENCLAVIS_CONNECT_SCRATCH_KEYCHAIN === "mock", noLoginImport: !!ctx.guard });
      trackBrowser(ctx, browser);
      state.browser = browser;
      await openGuide(ctx, browser, empty.origin);
      await browser.see("No apps or models found");
      await browser.click("Look again");
      await browser.see("No apps or models found");
      const guide = await checkGuide(browser, [], "empty-guide");
      await browser.click("Open Harnesses");
      await browser.see(/^Install$/m);
      const list = await browser.shot("harnesses");
      return [empty.path, guide, list];
    },
  },
  {
    user: "Make a real harness executable available on the running daemon’s PATH, then return Home.",
    see: "The guide finds this app without restarting Connect, attaching it or changing any models.",
    run: async (ctx, { browser, empty }) => {
      const name = installed.includes("codex") ? "codex" : installed[0];
      exposeApps(ctx, [name]);
      await browser.click("Home");
      await browser.see("1 of 1 selected");
      const found = await discover(ctx, "install-return", [name]);
      if (!empty.pid || !empty.startedAt || found.pid !== empty.pid || found.startedAt !== empty.startedAt || found.origin !== empty.origin ||
          await browser.evaluate("location.origin") !== empty.origin) fail("Connect changed during install return.");
      const shot = await checkGuide(browser, found.labels, "returned");
      await browser.go("about:blank");
      return [found.path, shot, ctx.save("same-process.json", JSON.stringify({ pid: found.pid, startedAt: found.startedAt, name }))];
    },
  },
  {
    setup: "Restart the same scratch Connect with UAL's links to the installed harness executables on PATH.",
    run: async (ctx) => {
      await ctx.stopConnect({ graceful: !!ctx.verifyStatus });
      ctx.env.PATH = `${ctx.bin}:/usr/bin:/bin`;
      await ctx.start();
    },
  },
  {
    user: "Check setup with the CLI dry run and reopen the guide.",
    see: "The dry run and guide agree on the supported apps. Setup asks for a model provider before attaching anything.",
    run: async (ctx, state) => {
      const { labels, path, origin } = await discover(ctx, "installed", installed);
      const dry = await ctx.type('exec "$CONNECT" setup --dry-run --json');
      let report;
      try { report = JSON.parse(dry.out); } catch { fail("Invalid setup preview."); }
      const offered = report.setUp.filter(row => row.kind === "harness").map(row => row.label).sort();
      if (dry.code || !report.dryRun || report.changed !== 0 || report.failed.length || !isDeepStrictEqual(offered, labels) ||
          !report.needsPerson.some(row => row.fix.includes("Add provider"))) fail("Expected the discovered apps and a missing-model remedy in the dry run.", path);
      state.labels = labels;
      await openGuide(ctx, state.browser, origin);
      return [path, ctx.save("preview.json", JSON.stringify({ offered, changed: report.changed, missingModel: true })), await checkGuide(state.browser, labels, "discovered")];
    },
  },
  {
    user: "Check the guide in a laptop window and a short narrow window. Use Space to deselect and reselect a discovered app.",
    see: "The full provider grid fits at laptop height. At narrow width the last tile and footer can scroll into reach without sideways scrolling.",
    run: async (ctx, { browser, labels }) => {
      const evidence = [];
      for (const [width, height] of [[1280, 773], [420, 550]]) {
        await browser.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        const metrics = await browser.evaluate(`(async () => {
          await document.fonts.ready;
          await new Promise(requestAnimationFrame);
          const body = document.querySelector('.welcome-body');
          const last = document.querySelector('[aria-labelledby="add-model"] .tile:last-child');
          const foot = document.querySelector('.welcome-foot');
          const clipped = [...document.querySelectorAll('.page,.welcome,.welcome-body,.welcome-foot,.welcome .tile,.welcome .btn')]
            .some(el => el.scrollWidth > el.clientWidth + 1);
          const visible = node => { const b = node.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth + 1 && b.top >= 0 && b.bottom <= innerHeight + 1 && node.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)); };
          const overflow = body.scrollHeight - body.clientHeight;
          if (innerWidth < 500) last.scrollIntoView({ block: 'center', behavior: 'instant' });
          const tile = visible(last);
          if (innerWidth < 500) foot.scrollIntoView({ block: 'end', behavior: 'instant' });
          return { clipped, overflow, tile, actions: [...foot.querySelectorAll('button')].every(visible), width: innerWidth, height: innerHeight };
        })()`);
        evidence.push(ctx.save(`layout-${width}.json`, JSON.stringify(metrics ?? null)), await browser.shot(`layout-${width}`));
        if (!metrics?.tile || !metrics.actions || metrics.clipped || metrics.width !== width || metrics.height !== height ||
            (width === 1280 && labels.length <= 4 && metrics.overflow > 1)) fail("Setup controls are clipped.", evidence);
      }
      await browser.send("Emulation.clearDeviceMetricsOverride");
      const focus = async (phase, request = false) => {
        const result = await browser.evaluate(`(async () => {
          await new Promise(requestAnimationFrame);
          const el = [...document.querySelectorAll('[aria-labelledby="setup-found"] button')].find(b => b.querySelector('b')?.textContent === ${JSON.stringify(labels[0])});
          if (${request}) el?.focus();
          return { found: !!el, disabled: el?.disabled, hasFocus: document.hasFocus(), visibility: document.visibilityState,
            activeElement: document.activeElement?.tagName, active: document.activeElement === el, focused: el?.matches(':focus'),
            pressed: el?.getAttribute('aria-pressed'), keys: window.discoveryKeys ?? [] };
        })()`);
        evidence.push(ctx.save(`focus-${phase}.json`, JSON.stringify(result ?? null)));
        return result;
      };
      await focus('before', true);
      await browser.send('Page.bringToFront');
      const ready = state => state?.found && state.disabled === false && state.hasFocus && state.visibility === 'visible' && state.active && state.focused;
      const foreground = await focus('foreground', true);
      if (!ready(foreground) || foreground.pressed !== 'true') fail('No focusable discovered app.', evidence);
      await browser.evaluate(`(() => {
        window.discoveryKeys = [];
        for (const type of ['keydown','keyup']) document.activeElement.addEventListener(type, e => {
          if (e.code === 'Space' && e.key === ' ' && e.isTrusted && e.target === document.activeElement) window.discoveryKeys.push(type);
        });
      })()`);
      for (const omitted of [labels[0], undefined]) {
        for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: " ", code: "Space", windowsVirtualKeyCode: 32 });
        evidence.push(await checkGuide(browser, labels, omitted ? "space-off" : "space-on", omitted));
        const after = await focus(omitted ? 'off' : 'on');
        if (!ready(after) || after.pressed !== String(!omitted) || after.keys.join(',') !== (omitted ? 'keydown,keyup' : 'keydown,keyup,keydown,keyup')) fail('Space did not toggle the focused app.', evidence);
      }
      return evidence;
    },
  },
  {
    user: "Open Anthropic from the guide, inspect the empty API key sheet, then cancel.",
    see: "A Claude plan cannot be borrowed. The key form cannot submit empty and closing it changes no selection or attachment.",
    run: async (ctx, { browser, labels }) => {
      await browser.click("Anthropic");
      await browser.see("Cancel");
      if (!await browser.evaluate(`!!document.querySelector('.sheet #cer-key[type=password]:required:invalid') &&
        !document.querySelector('#cer-way') && !!document.querySelector('.sheet form button[type=submit]:disabled')`)) fail("Expected a key-only form with disabled submission.");
      const sheet = await browser.shot("empty-key");
      await browser.click("Cancel");
      if (!await browser.evaluate(`!document.querySelector('[role=dialog]')`)) fail("Provider sheet stayed open.");
      return [sheet, await checkGuide(browser, labels, "provider-cancelled"), (await discover(ctx, "after-cancel", installed)).path];
    },
  },
  {
    user: "Deselect one app, browse providers, return Home without choosing one, skip setup, then resume it.",
    see: "Home names the discovered app or count. Resume setup keeps the app deselected with no model or harness attached.",
    run: async (ctx, { browser, labels }) => {
      await browser.click(labels[0]);
      const changed = await checkGuide(browser, labels, "deselected", labels[0]);
      await browser.click("Browse all providers");
      await browser.see("Add provider");
      const providers = await browser.shot("providers");
      await browser.click("Home");
      await browser.click("Skip for now");
      await browser.see(`Connect found ${labels.length === 1 ? labels[0] : `${labels.length} apps`}.`);
      const home = await browser.shot("skipped");
      await browser.click("Resume setup");
      const resumed = await checkGuide(browser, labels, "resumed", labels[0]);
      return [changed, providers, home, resumed, (await discover(ctx, "after-resume", installed)).path];
    },
  },
];
