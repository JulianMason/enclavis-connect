// Sheets over the whole window: every confirm and sheet the Connect window opens covers the window,
// wherever the page that asks for it sits, and its Cancel and confirm buttons work.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openWindow } from "../lib/browser.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { fail } from "../lib/scratch.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";

export const title = "Sheets cover the whole Connect window";
export const needs = ["opencode"];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value) => JSON.stringify(value);

/** Presses what the expression finds with a real mouse at its centre, so a covered or clipped control misses. */
const press = async (browser, found, what) => {
  const box = await browser.evaluate(`(() => {
    const node = ${found};
    if (!node) return null; node.scrollIntoView({ block: "center" });
    const box = node.getBoundingClientRect(); const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, hit: node.contains(hit) ? "itself" : hit?.outerHTML.slice(0, 160) };
  })()`);
  if (!box) return false;
  press.last = box.hit;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
  await pause(400);
  return what;
};
const dialogOf = (label) => `[...document.querySelectorAll("[role=dialog]")].filter((each) => each.getAttribute("aria-label") === ${json(label)}).at(-1)`;
const named = (name) => `document.querySelector(${json(`[aria-label="${name}"]`)})`;
/** A button in the open sheet, by its words or its accessible name. */
const inSheet = (label, words) => `(() => { const dialog = ${dialogOf(label)}; return dialog && [...dialog.querySelectorAll("button")].find((each) => !each.disabled && (each.innerText.trim() === ${json(words)} || each.getAttribute("aria-label") === ${json(words)})); })()`;

/** Where the sheet sits: its scrim against the window, what paints at the window's corners and at the title, and the sheet's box. */
const measure = (browser, label) => browser.evaluate(`(() => {
  const dialog = ${dialogOf(label)};
  if (!dialog) return null;
  const scrim = dialog.closest(".sheet-scrim");
  const round = (box) => [box.top, box.bottom, box.left, box.right].map(Math.round);
  const card = dialog.getBoundingClientRect();
  const heading = dialog.querySelector("h3") ?? dialog;
  const head = heading.getBoundingClientRect();
  const corners = [[2, 2], [innerWidth - 3, 2], [2, innerHeight - 3], [innerWidth - 3, innerHeight - 3]].map(([x, y]) => scrim.contains(document.elementFromPoint(x, y)));
  const holders = [];
  for (let node = scrim.parentElement; node && node !== document.documentElement; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.transform !== "none" || style.translate !== "none" || style.filter !== "none" || style.backdropFilter !== "none" || /paint|layout|strict|content/.test(style.contain)) holders.push(node.className || node.tagName);
  }
  return {
    viewport: [0, innerHeight, 0, innerWidth], scrim: round(scrim.getBoundingClientRect()), sheet: round(card),
    onBody: scrim.parentElement === document.body, holders, corners,
    titleOnTop: heading.contains(document.elementFromPoint(head.left + head.width / 2, head.top + head.height / 2)),
    centredBy: Math.round(card.left + card.width / 2 - innerWidth / 2),
    open: [...document.querySelectorAll("[role=dialog]")].map((each) => each.getAttribute("aria-label")),
  };
})()`);
const covers = (place) => place !== null && place.scrim.join() === place.viewport.join() && place.corners.every(Boolean) && place.titleOnTop
  && Math.abs(place.centredBy) <= 2 && place.sheet[0] >= 0 && place.sheet[1] <= place.viewport[1];

/**
 * Opens one sheet, measures it, and presses its Cancel. With a confirm, opens it again, presses the
 * confirm and checks the effect. Each result goes in state.results; a sheet that does not open is noted.
 */
const sheet = async (ctx, state, { page, ready, label, open, cancel, confirm }) => {
  const { browser } = state;
  const name = `sheet-${label.toLowerCase().replace(/\W+/g, "-").replace(/-$/, "")}`;
  if (page) { await browser.click(page); if (ready) await browser.see(ready, { name: `no-${name}-page`, timeoutMs: 30_000 }); await pause(700); }
  const row = { page, label };
  state.results.push(row);
  if (!await open()) { row.opened = false; return; }
  for (let tries = 0; tries < 30 && !await browser.evaluate(`!!(${dialogOf(label)})`); tries += 1) await pause(300);
  await pause(700);
  const place = await measure(browser, label);
  Object.assign(row, { opened: place !== null, covers: covers(place), place, shot: await browser.shot(name) });
  if (place === null) return;
  row.cancelled = !!await press(browser, inSheet(label, cancel), cancel);
  row.cancelHit = press.last;
  await pause(400);
  row.cancelled &&= !await browser.evaluate(`!!(${dialogOf(label)})`);
  ctx.save("sheets.json", JSON.stringify(state.results, null, 2));
  if (!confirm) return;
  await open();
  for (let tries = 0; tries < 30 && !await browser.evaluate(`!!(${dialogOf(label)})`); tries += 1) await pause(300);
  await pause(500);
  await press(browser, inSheet(label, confirm.act), confirm.act);
  let effect = false;
  for (let tries = 0; tries < 30 && !effect; tries += 1) { await pause(300); effect = await browser.evaluate(confirm.done); }
  row.confirmed = effect === true;
  row.afterShot = await browser.shot(`${name}-after`);
  ctx.save("sheets.json", JSON.stringify(state.results, null, 2));
};

/** What a browser tab is told when a change needs the Connect window. */
const refused = `document.body.innerText.includes("Answer this in the Connect app")`;
const checked = (name) => `${named(name)}?.getAttribute("aria-checked")`;

export const steps = [
  {
    setup: "Connect has the loopback model and Team notes, a model delegation named Sheet laptop, and OpenCode attached with a token named Sheet token. A stand in Connect window holds the window seat and turns the API port on, which only the window may do.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      await ctx.stopConnect();
      const started = await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      if (state.seat.status !== 200) fail("The window did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      // The answer holds the key, so only its status is kept.
      const port = await asWindow(ctx, state.seat, "product.api", "commit", { op: "on" });
      const portPath = ctx.save("api-on.txt", `${port.status}\n`);
      if (port.status !== 200) fail("The window could not turn the API port on.", portPath);
      const added = await connectModelAndNotes(ctx, state.fixtures);
      // The delegation's token is never kept: only the exit code is.
      const delegated = await ctx.type(`enclavis-connect control tokens.change commit '${json({ op: "delegate", agentId: "delegation", name: "Sheet laptop" })}' --confirm`);
      const kept = ctx.save("delegate.txt", `exit ${delegated.code}\n`);
      if (delegated.code !== 0) fail("The delegation was not made.", kept);
      const attached = await attach(ctx, "opencode");
      const token = await ctx.type(`enclavis-connect control tokens.change commit '${json({ op: "make", agentId: "opencode", name: "Sheet token" })}' --confirm`);
      const made = ctx.save("token.txt", `exit ${token.code}\n`);
      if (token.code !== 0) fail("The OpenCode token was not made.", made);
      return [started, portPath, ...added, kept, ...attached, made];
    },
  },
  {
    user: "Opens the Connect window in a browser tab. On Settings: Write a note, then Close; Replace key, Keep it, Replace key again and confirms; the API port switch, Keep it, then Turn off; Pair your phone, then Close.",
    see: "Each sheet covers the whole window, centred, with its title on top. Keep it and Close shut it and change nothing. Replace key in a browser tab says to answer it in the Connect app; Turn off turns the port off.",
    run: async (ctx, state) => {
      state.results = [];
      const link = await openWindow(ctx, state);
      const { browser } = state;
      await sheet(ctx, state, { page: "Settings", ready: "Send feedback", label: "Send feedback", open: () => press(browser, `[...document.querySelectorAll("[data-find=set-feedback] button")].find((each) => each.innerText.trim() === "Write a note")`, "Write a note"), cancel: "Close" });
      await sheet(ctx, state, { label: "Replace the key?", open: () => press(browser, `[...document.querySelectorAll("[data-find=set-api] button")].find((each) => each.innerText.trim() === "Replace key")`, "Replace key"), cancel: "Keep it",
        confirm: { act: "Replace key", done: `document.querySelector("#set-api-port")?.innerText.includes("Answer this in the Connect app")` } });
      await sheet(ctx, state, { label: "Turn off the API port?", open: () => press(browser, named("API port"), "API port"), cancel: "Keep it",
        confirm: { act: "Turn off", done: `${checked("API port")} === "false"` } });
      await sheet(ctx, state, { label: "Pair your phone", open: () => press(browser, `[...document.querySelectorAll("button")].find((each) => each.innerText.trim() === "Pair your phone")`, "Pair your phone"), cancel: "Close" });
      return [link];
    },
  },
  {
    user: "On Permissions: the Ask on scheduled runs switch, Keep it, then again and Turn off. On Models: Revoke Sheet laptop, Keep it, then Revoke.",
    see: "Each sheet covers the whole window. Keep it changes nothing. Turn off gives harnesses more room, so a browser tab is told to answer it in the Connect app and the switch stays on. Revoke takes Sheet laptop off the list.",
    run: async (ctx, state) => {
      const { browser } = state;
      const ask = "Ask on scheduled runs";
      await sheet(ctx, state, { page: "Permissions", ready: ask, label: `Turn off ${ask}`, open: () => press(browser, named(`${ask} for every harness`), ask), cancel: "Keep it",
        confirm: { act: "Turn off", done: `${refused} && ${checked(`${ask} for every harness`)} === "true"` } });
      await sheet(ctx, state, { page: "Models", ready: "Sheet laptop", label: "Revoke Sheet laptop?", open: () => press(browser, named("Revoke Sheet laptop"), "Revoke"), cancel: "Keep it",
        confirm: { act: "Revoke", done: `!${named("Revoke Sheet laptop")}` } });
      return [];
    },
  },
  {
    user: "On Harnesses: opens OpenCode, Revoke on Sheet token, Keep it, then Revoke. On Built tools: Bring in a tool, Close; Community tools, Close. On Activity: Send events, Close. On Brain: Brain settings, Close; Learn from past work, Close.",
    see: "Each sheet covers the whole window. Revoke takes Sheet token off the list.",
    run: async (ctx, state) => {
      const { browser } = state;
      await sheet(ctx, state, { page: "Harnesses", ready: "OpenCode", label: "Revoke Sheet token?", open: async () => { if (!await browser.evaluate(`!!${named("Revoke Sheet token")}`)) { await browser.click("OpenCode"); await browser.see("Sheet token", { name: "no-sheet-token" }); } return press(browser, named("Revoke Sheet token"), "Revoke"); }, cancel: "Keep it",
        confirm: { act: "Revoke", done: `!${named("Revoke Sheet token")}` } });
      for (const label of ["Bring in a tool", "Community tools"]) await sheet(ctx, state, { page: "Built tools", ready: label, label, open: () => press(browser, `[...document.querySelectorAll("button")].find((each) => each.innerText.trim() === ${json(label)})`, label), cancel: "Close" });
      await sheet(ctx, state, { page: "Activity", ready: "Send events", label: "Send events", open: () => press(browser, `document.querySelector("[data-find=send-events]")`, "Send events"), cancel: "Close" });
      await sheet(ctx, state, { page: "Brain", label: "Brain settings", open: () => press(browser, named("Brain settings"), "Brain settings"), cancel: "Close" });
      await sheet(ctx, state, { page: "Brain", label: "Learn from past work", open: () => press(browser, `[...document.querySelectorAll("button")].find((each) => each.innerText.trim() === "Learn from past work")`, "Learn from past work"), cancel: "Close" });
      return [];
    },
  },
  {
    user: "Reads the results of every sheet.",
    see: "Every sheet opened, covered the whole window centred with its title on top, and Cancel closed it. Every confirm had its effect.",
    run: async (ctx, state) => {
      const path = ctx.save("sheets.json", JSON.stringify(state.results, null, 2));
      const shots = state.results.flatMap((row) => [row.shot, row.afterShot]).filter(Boolean);
      const table = state.results.map((row) => `${row.page ?? ""} | ${row.label} | opened ${row.opened} | covers ${row.covers} | cancel ${row.cancelled} | confirm ${row.confirmed ?? "-"} | scrim ${row.place?.scrim} of ${row.place?.viewport} | on body ${row.place?.onBody} | held by ${row.place?.holders?.join(", ") || "none"}`).join("\n");
      const summary = ctx.save("sheets.txt", `${table}\n`);
      const wrong = state.results.filter((row) => !row.opened || !row.covers || !row.cancelled || row.confirmed === false);
      if (wrong.length) fail(`These sheets are wrong: ${wrong.map((row) => row.label).join("; ")}.`, summary, path, ...shots);
      return [summary, path, ...shots];
    },
  },
];
