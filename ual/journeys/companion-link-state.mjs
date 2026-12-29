// The companion keeps true link state. Linked to the Enclavis web over the real relay (the check page from
// link-enclavis), the companion shows the Updates row from Settings, Check for updates included, and with an
// older version kept, Go back to it. Every press in that row sits inside the narrow companion card at each window
// size Connect uses. This browser window cannot replace the Connect app, so there the press says to open the
// Connect app, in both places. "Last reached" moves on its own while the window stays open. Full Settings says
// Linked to Enclavis and offers Open Enclavis and Unlink, never the link again. Connect stops hard, as an update
// stops it, while the web holds its link: what Connect keeps of the last contact is at most 90 seconds old.
// Last, Connect starts again, Unlink in full Settings drops the link, and the row offers Link Enclavis again.
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser, openWindow } from "../lib/browser.mjs";
import { csp, pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";
import { both, pageScript, tabOf, waitFor } from "./link-enclavis.mjs";

export const title = "Companion link state: Updates in the companion, a live Last reached, Settings says linked, last contact kept on a hard stop";
export const needs = [];

const site = "https://app.enclavis.io/";
const reachedOf = (text) => text.match(/Last reached ([^.]+)\./)?.[1];
const enclavisRow = (browser) => browser.evaluate(`(() => { const row = document.querySelector("[data-find=set-enclavis]"); row?.scrollIntoView({ block: "center" }); return { text: row?.innerText ?? "", presses: [...(row?.querySelectorAll("button") ?? [])].map((each) => each.innerText) }; })()`);
/** The Updates row as the person meets it: its words, and whether Check for updates can be pressed and why not. */
const updatesRow = (browser) => browser.evaluate(`(() => { const row = document.querySelector("[data-find=set-updates]"); row?.scrollIntoView({ block: "center" }); const press = [...(row?.querySelectorAll("button") ?? [])].find((each) => each.innerText === "Check for updates"); return { text: row?.innerText ?? "", press: press ? { off: press.getAttribute("aria-disabled") === "true", why: press.title } : null }; })()`);

/** Each press in the Updates row, and whether its whole box sits inside the card that holds the row. */
const updatesFit = (browser) => browser.evaluate(`(() => {
  const row = document.querySelector("[data-find=set-updates]"); row?.scrollIntoView({ block: "center" });
  const card = row?.closest(".list")?.getBoundingClientRect();
  return [...(row?.querySelectorAll("button") ?? [])].map((each) => {
    const box = each.getBoundingClientRect();
    const inside = !!card && box.left >= card.left - 0.5 && box.right <= card.right + 0.5 && box.top >= card.top - 0.5 && box.bottom <= card.bottom + 0.5;
    return { press: each.innerText, inside, box: [box.left, box.top, box.right, box.bottom].map(Math.round), card: card && [card.left, card.top, card.right, card.bottom].map(Math.round) };
  });
})()`);
/** The Connect window's first size and its smallest (tauri.conf.json), and this browser's own. */
const windowSizes = [[980, 760], [800, 651], [1280, 860]];
const KEPT = ["0.1.0-c4.3", "0.1.0-c4.2"];

export const steps = [
  {
    setup: "Connect points at the relay. Every app.enclavis.io request gets the check page.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      const script = bundled.outputFiles[0].text;
      const link = await ctx.check("window-link", "enclavis-connect link", "This link opens Connect once");
      state.window = link.out.trim().split("\n").at(-1);
      state.browser = await openBrowser(ctx);
      const { browser } = state;
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const js = new URL(request.url).pathname.endsWith(".js");
        const body = js ? script : "<!doctype html><title>Enclavis</title><script type=module src=/link-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: js ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${site}*`, requestStage: "Request" }] });
      // Two service versions kept on this Mac, as an update leaves them: the running one in its version folder behind
      // the connectd link, and an older one. Updates then offers Go back to the older one.
      const runtime = join(ctx.data, "runtime");
      for (const version of KEPT) {
        mkdirSync(join(runtime, version), { recursive: true, mode: 0o700 });
        writeFileSync(join(runtime, version, "runtime-manifest.json"), JSON.stringify({ schema: "ConnectRuntimeIdentityV1", version, schema_version: 1_000_000 }));
      }
      renameSync(join(runtime, "connectd"), join(runtime, KEPT[0], "Enclavis Connect"));
      writeFileSync(join(runtime, KEPT[1], "Enclavis Connect"), "");
      symlinkSync(`${KEPT[0]}/Enclavis Connect`, join(runtime, "connectd"));
      return [relayed.path, link.path];
    },
  },
  {
    user: "Opens the Connect window, clicks Link Enclavis and types the six digits the browser shows.",
    see: "The companion: Linked to Enclavis with Last reached, This computer, and Updates with Check for updates. Light and dark.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.go(state.window);
      await browser.see("Use Connect on its own", { name: "no-link-first" });
      await browser.click("Link Enclavis");
      state.tab = await tabOf(ctx, (each) => each.url.startsWith(site));
      const code = await waitFor(state.tab, "window.code", (value) => /^\d{6}$/.test(value ?? ""));
      if (!/^\d{6}$/.test(code ?? "")) fail("The web showed no six digits.");
      await browser.click("Type the six digits your browser shows");
      await browser.evaluate(`document.getElementById("phone-digits").select()`);
      await browser.send("Input.insertText", { text: code });
      await browser.click("Confirm");
      await browser.see("Show full Connect", { name: "no-companion" });
      const paired = await waitFor(state.tab, "window.paired", (value) => value !== undefined);
      const linked = paired === "paired" ? await state.tab("window.connect()") : "not tried";
      state.linkedAt = Date.now();
      const shown = await browser.see(/Last reached/, { name: "no-last-reached" });
      state.mounted = reachedOf(shown);
      const saved = ctx.save("companion.txt", `${shown}\n--- web: ${paired}, ${linked}\n`);
      if (linked !== "linked") fail("The web did not link.", saved);
      if (!shown.includes("Updates") || !shown.includes("Check for updates")) fail("The companion has no Updates row.", saved, await browser.shot("companion-no-updates"));
      return [saved, ...await both(browser, "companion")];
    },
  },
  {
    user: "Looks at Updates in the companion, in the Connect window's first size, its smallest, and a wide one.",
    see: "The Updates row from Settings with Go back to the kept version and Check for updates, both whole inside the card at every size. This browser window cannot replace the Connect app, so the press says to open the Connect app, as it does in Settings.",
    run: async (ctx, state) => {
      const { browser } = state;
      state.companionUpdates = await updatesRow(browser);
      const fit = [];
      const shots = [];
      for (const [width, height] of windowSizes) {
        await browser.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        await pause(400);
        fit.push({ width, height, presses: await updatesFit(browser) });
        shots.push(await browser.shot(`companion-updates-${width}x${height}`));
      }
      await browser.send("Emulation.clearDeviceMetricsOverride");
      const saved = ctx.save("companion-updates.json", JSON.stringify({ row: state.companionUpdates, fit }, null, 2));
      if (!state.companionUpdates.press) fail("The companion has no Check for updates press.", saved, shots);
      if (!fit.every((each) => each.presses.some((press) => press.press === `Go back to ${KEPT[1]}`))) fail("The companion offers no Go back to the kept version.", saved, shots);
      const out = fit.filter((each) => !each.presses.every((press) => press.inside));
      if (out.length) fail(`A press in the companion's Updates row runs out of its card at ${out.map((each) => `${each.width}x${each.height}`).join(", ")}.`, saved, shots);
      return [saved, ...shots];
    },
  },
  {
    user: "Leaves the companion open for two and a half minutes while the web keeps its link. No reload.",
    see: "Last reached keeps up with the clock the whole time: it is always this minute, or the one before when the minute turned in the last half minute.",
    run: async (ctx, state) => {
      const { browser } = state;
      const minute = (at) => new Date(at).toTimeString().slice(0, 5);
      const seen = [];
      for (let waited = 0; waited < 150_000; waited += 5000) {
        await pause(5000);
        const at = Date.now();
        const shown = reachedOf(await browser.text())?.match(/\d\d:\d\d$/)?.[0];
        seen.push({ at: new Date(at).toISOString(), shown, fresh: [minute(at), minute(at - 32_000)].includes(shown) });
      }
      const late = seen.filter((each) => !each.fresh);
      const saved = ctx.save("last-reached.json", JSON.stringify({ firstShown: state.mounted, late: late.length, seen, webReads: (await state.tab(`control("connections.snapshot", "query", {})`))?.status }, null, 2));
      const shot = await browser.shot("companion-last-reached");
      if (late.length) fail("Last reached fell behind the clock while the web held its link.", saved, shot);
      return [saved, shot];
    },
  },
  {
    user: "Clicks Show full Connect, Skip for now, then Settings.",
    see: "The Enclavis web row says Linked to Enclavis and when it last reached this computer, with Open Enclavis and Unlink as the companion has them. It does not offer Link Enclavis. The Updates row reads as it does in the companion. Light and dark.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.click("Show full Connect");
      await browser.see("Skip for now", { name: "no-first-run" });
      await browser.click("Skip for now");
      await browser.click("Settings");
      await browser.see("Phone remote", { name: "no-settings" });
      const row = await enclavisRow(browser);
      const shots = await both(browser, "settings-enclavis");
      const updates = await updatesRow(browser);
      const shot = await browser.shot("settings-updates");
      const saved = ctx.save("settings.json", JSON.stringify({ enclavis: row, updates, companionUpdates: state.companionUpdates }, null, 2));
      if (!row.text.includes("Linked to Enclavis") || row.text.includes("Opens Enclavis in your browser")) fail("Settings does not say the link is live.", saved, shots[0]);
      if (row.presses.includes("Link Enclavis")) fail("Settings offers Link Enclavis while linked.", saved, shots[0]);
      if (!row.presses.includes("Open Enclavis") || !row.presses.includes("Unlink")) fail("Settings does not offer Open Enclavis and Unlink while linked.", saved, shots[0]);
      if (JSON.stringify(updates) !== JSON.stringify(state.companionUpdates)) fail("Settings and the companion show different Updates rows.", saved, shot);
      return [saved, shot, ...shots];
    },
  },
  {
    user: "Connect stops hard, as an update stops it, while the web still holds its link, two and a half minutes after it linked.",
    see: "What Connect keeps of the last contact with the web is at most 90 seconds before the stop.",
    run: async (ctx, state) => {
      const live = await state.tab(`control("connections.snapshot", "query", {})`);
      for (let left = state.linkedAt + 150_000 - Date.now(); left > 0; left = state.linkedAt + 150_000 - Date.now()) await pause(Math.min(left, 10_000));
      const before = await state.tab(`control("connections.snapshot", "query", {})`);
      const stoppedAt = Date.now();
      await ctx.stopConnect({ crash: true });
      const db = new DatabaseSync(join(ctx.data, "connect.sqlite"));
      let rows;
      try { rows = db.prepare("SELECT device_id, name, paired_at, linked_at FROM paired_devices WHERE name = 'Enclavis web' AND removed_at IS NULL").all(); } finally { db.close(); }
      const kept = Math.max(...rows.map((row) => Date.parse(row.linked_at ?? row.paired_at)));
      const saved = ctx.save("hard-stop.json", JSON.stringify({ webReads: [live?.status, before?.status], linkedAt: new Date(state.linkedAt).toISOString(), stoppedAt: new Date(stoppedAt).toISOString(), rows, keptSecondsBeforeStop: Math.round((stoppedAt - kept) / 1000) }, null, 2));
      if (before?.status !== 200) fail("The web lost its link before the stop.", saved);
      if (stoppedAt - kept > 90_000) fail("Connect kept a last contact older than 90 seconds after a hard stop.", saved);
      return [saved];
    },
  },
  {
    user: "Opens Connect again, goes to Settings, clicks Unlink in the Enclavis web row and confirms.",
    see: "The row stops saying Linked to Enclavis and offers Link Enclavis again. Light and dark.",
    run: async (ctx, state) => {
      const { browser } = state;
      await ctx.start();
      const link = await openWindow(ctx, state);
      await browser.click("Settings");
      await browser.see("Phone remote", { name: "no-settings-again" });
      const before = await enclavisRow(browser);
      await browser.click("Unlink");
      await browser.see("Unlink Enclavis?", { name: "no-unlink-ask" });
      await browser.click("Unlink");
      let after = await enclavisRow(browser);
      for (const deadline = Date.now() + 20_000; !after.presses.includes("Link Enclavis") && Date.now() < deadline; after = await enclavisRow(browser)) await pause(300);
      const shots = await both(browser, "settings-unlinked");
      const saved = ctx.save("settings-unlinked.json", JSON.stringify({ before, after }, null, 2));
      if (!before.presses.includes("Unlink")) fail("Settings did not offer Unlink after Connect started again.", saved, shots[0]);
      if (!after.presses.includes("Link Enclavis") || after.text.includes("Linked to Enclavis")) fail("After Unlink, Settings does not offer Link Enclavis.", saved, shots[0]);
      return [link, saved, ...shots];
    },
  },
];
