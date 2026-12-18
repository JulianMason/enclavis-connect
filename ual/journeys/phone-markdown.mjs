import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { seedSession, steps as remote } from "./phone-remote.mjs";
import { delegatedModel, delegationProvider } from "../lib/delegation.mjs";
import { pause, phoneSteps, stopShown, tap, write } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
export { beforeStart } from "./phone-files.mjs";

export const title = "Read a long formatted OpenCode reply on a narrow phone";
export const needs = ["opencode"];
const route = `${delegationProvider}/${delegatedModel}`;
const identifier = "NorthQuayHarbourWeatherObservationStationAnnualMaintenanceInspectionRecord";
const question = `**Watch** \`${identifier}\` Read WATCH.md with the read tool. Reply with its complete Markdown verbatim, from the heading to the last period. No wrapper or explanation.`;
const report = [
  "## Harbour watch",
  `**Station** \`${identifier}\` 港口 café 🌊`,
  "- Inspect the north lantern.\n- Check the tide gauge.\n- Record the wind speed.",
  ...["Dawn", "Morning", "Noon", "Afternoon", "Dusk", "Midnight"].map(time =>
    `**${time}** Walk from the harbour office to the end of the north pier. Check the glass for salt and the hinges for rust. Record the tide and compare it with the reading on the previous watch.`),
  "**Handover** Set the log to `closed`.",
].join("\n\n");

// Runs in the phone. Check text fragments too: overflow:hidden can hide a broken line from page metrics.
async function inspect(which, identifier) {
  const viewport = document.querySelector('[data-slot=enclavis-session-viewport]');
  const dock = document.querySelector('[data-component=session-composer-dock]');
  const prompt = which === "prompt";
  const scope = prompt ? '[data-slot=user-message-text]' : '[data-component=text-part] [data-slot=text-part-body]';
  const scroll = viewport?.querySelector('[data-slot=session-timeline-scroll] > .scroll-view__viewport');
  if (!scroll) return;
  const md = [...scroll.querySelectorAll(scope + ' [data-component=markdown]')].find(node => node.textContent.includes(identifier));
  if (!md || !dock) return;
  if (prompt && md.closest('[data-slot=user-message-fold][data-folded]')) return { folded: true };
  const anchor = { prompt: "code", start: "h2", middle: "strong", end: "code" }[which];
  const target = [...md.querySelectorAll(anchor)].find(node => node.textContent ===
    { prompt: identifier, start: "Harbour watch", middle: "Noon", end: "closed" }[which]);
  if (!target) return;
  await document.fonts.ready;
  if (!target.isConnected) return;
  const box = viewport.getBoundingClientRect(), composer = dock.getBoundingClientRect();
  const body = md.getBoundingClientRect();
  const clip = md.closest('[data-slot=user-message-text]')?.getBoundingClientRect() ?? box;
  const pane = scroll.getBoundingClientRect();
  const inside = r => r.left >= Math.max(0, box.left, pane.left, body.left, clip.left) - 1 &&
    r.right <= Math.min(innerWidth, box.right, pane.right, body.right, clip.right) + 1;
  const range = document.createRange();
  range.selectNodeContents(md);
  const lines = [...range.getClientRects()].filter(r => r.width && r.height);
  const wrapped = [...md.querySelectorAll("code")].find(node => node.textContent === identifier);
  if (!wrapped) return;
  range.selectNodeContents(wrapped);
  const wraps = new Set([...range.getClientRects()].map(r => Math.round(r.top))).size;
  const visible = [...target.getClientRects()].every(r => inside(r) && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 &&
    target.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)));
  const bold = [...md.querySelectorAll("strong")].map(node => node.textContent).join();
  const formatted = prompt ? bold === "Watch" && getComputedStyle(md).whiteSpace === "normal" :
    bold === "Station,Dawn,Morning,Noon,Afternoon,Dusk,Midnight,Handover" && md.querySelectorAll("ul > li").length === 3 &&
    md.textContent.includes("港口 café 🌊") && md.textContent.trim().endsWith("closed.") && body.height > box.height * 2;
  const fits = innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth + 1 && box.top >= 0 && box.height > 0 &&
    box.left >= -1 && box.right <= innerWidth + 1 && composer.left >= -1 && composer.right <= innerWidth + 1 &&
    composer.height > 0 && composer.top >= box.bottom - 1 && composer.bottom <= innerHeight + 1 &&
    [viewport, scroll, dock, md].every(node => node.scrollWidth <= node.clientWidth + 1) && lines.length && lines.every(inside);
  return { which, width: innerWidth, height: innerHeight, viewport: box.height, replyHeight: body.height, wraps,
    theme: document.documentElement.dataset.colorScheme, offset: scroll.scrollTop, targetTop: target.getBoundingClientRect().top,
    formatted, fits, visible, ok: !!(target.isConnected && target.getClientRects().length && visible && formatted && fits && wraps > 1) };
}

// Real finger drags release follow mode. Re-query after each drag because rows can unmount.
async function reach(browser, which) {
  const sample = () => browser.evaluate(`(${inspect})('${which}', ${JSON.stringify(identifier)})`);
  let view;
  for (let attempt = 0; attempt < 36; attempt++) {
    view = await sample();
    if (view?.visible) {
      await pause(240);
      const settled = await sample();
      if (settled?.visible && Math.abs(settled.targetTop - view.targetTop) < 1 && Math.abs(settled.offset - view.offset) < 1) return settled;
      continue;
    }
    if (view?.folded) {
      await tap(browser, '[data-slot=user-message-fold-toggle][aria-expanded=false]');
      continue;
    }
    const box = await browser.evaluate(`document.querySelector('[data-slot=session-timeline-scroll] > .scroll-view__viewport')?.getBoundingClientRect().toJSON()`);
    if (!box) break;
    const earlier = view ? view.targetTop < box.y + box.height / 2 : which === "prompt";
    const drag = async (type, ratio) => browser.send("Input.dispatchTouchEvent", { type, touchPoints: ratio == null ? [] :
      [{ x: box.x + box.width / 2, y: box.y + box.height * (earlier ? ratio : 1 - ratio) }] });
    await drag("touchStart", .3);
    for (let i = 1; i <= 8; i++) { await drag("touchMove", .3 + i * .05); await pause(28); }
    await pause(150);
    await drag("touchEnd");
    await pause(280);
  }
  return { ...view, ok: false, traversalFailed: true };
}

export const steps = [
  {
    setup: `Seed one scratch thread on ${route} and a watch log.`,
    run: async (ctx, state) => {
      const path = await seedSession(ctx, route, held => {
        const provider = held.provider?.[delegationProvider], id = delegatedModel;
        if (!provider?.models?.[id]) fail(`No delegated ${delegatedModel} model.`);
        return { ...held, enabled_providers: [delegationProvider], provider: { [delegationProvider]: { ...provider, models: { [id]: provider.models[id] } } } };
      });
      writeFileSync(join(ctx.work, "WATCH.md"), report, { flag: "wx" });
      const list = await ctx.type("opencode session list --format json");
      const sessions = list.code === 0 && JSON.parse(list.out);
      if (sessions.length !== 1 || !/^ses_[\w-]+$/.test(sessions[0].id)) fail("Expected one scratch session.");
      state.session = sessions[0].id;
      return path;
    },
  },
  ...remote.slice(1, phoneSteps.length + 3),
  {
    user: "Send a formatted prompt at 320px and read the entire reply, including the last line above the composer.",
    see: "The long identifier wraps in both bubbles. Headings, lists, bold labels and inline code survive scrolling and a reduced screen height.",
    run: async (ctx, { browser, session }) => {
      const resize = height => browser.send("Emulation.setDeviceMetricsOverride", { width: 320, height, deviceScaleFactor: 2, mobile: true });
      await resize(568);
      await write(browser, question);
      const done = () => browser.evaluate(`[...document.querySelectorAll('[data-component=text-part] strong')].some(n => n.textContent === 'Handover')`);
      for (const until = Date.now() + 240_000; Date.now() < until; await pause(400)) {
        if (await done() && !await stopShown(browser)) break;
      }
      const file = join(ctx.dir, "markdown-export.json");
      const saved = await ctx.type('opencode session export --standalone "$SESSION" > "$FILE"', { env: { SESSION: session, FILE: file } });
      if (saved.code) fail("Could not verify the native thread.", await browser.shot("no-export"));
      const { info, messages } = JSON.parse(readFileSync(file, "utf8"));
      const users = messages.filter(row => row.type === "user"), reply = messages.findLast(row => row.type === "assistant");
      const text = reply?.content?.filter(part => part.type === "text").map(part => part.text).join("").trim();
      const onRoute = model => `${model?.providerID}/${model?.id}` === route;
      if (info.id !== session || users.length !== 2 || users[1].text !== question || !reply?.time?.completed || reply.error ||
          (info.model && !onRoute(info.model)) || messages.some(row => (row.model || row.type === "model-switched" || row.type === "assistant") && (!onRoute(row.model) || row.error)) ||
          !messages.slice(messages.indexOf(users[1]) + 1).some(row => row.content?.some(part => part.type === "tool" && part.name === "read" && part.state?.status === "completed")) ||
          `${reply.model?.providerID}/${reply.model?.id}` !== route || text !== report) fail("The live turn did not reproduce the watch log.", await browser.shot("wrong-turn"));
      if (!await done() || await stopShown(browser)) fail("The completed reply did not settle on the phone.", await browser.shot("unfinished"));
      const shots = [], views = [];
      for (const which of ["prompt", "start", "middle", "end"]) {
        if (which === "end") await resize(440);
        for (const value of ["light", "dark"]) {
          await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
          await pause(500);
          const view = await reach(browser, which);
          views.push(view ?? { which, missing: true });
          const proof = ctx.save("markdown-layout.json", JSON.stringify({ route, characters: text.length, views }, null, 2));
          shots.push(await browser.shot(`markdown-${which}-${value}`));
          if (!view?.ok || view.theme !== value || view.height !== (which === "end" ? 440 : 568) ||
              !await browser.evaluate('window.__phone?.blocked.length === 0')) fail(`Markdown layout failed at ${which} (${value}).`, proof, shots);
          if (which === "end" && value === "dark") return [proof, ...shots];
        }
      }
    },
  },
];
