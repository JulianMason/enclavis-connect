// The companion keeps true link state. Linked to the Enclavis web over the real relay (the check page from
// link-enclavis), the companion shows the Updates row from Settings, Check for updates included. This browser
// window cannot replace the Connect app, so there the press says to open the Connect app, in both places.
// "Last reached" moves on its own while the window stays open. Full Settings says Linked to Enclavis, not the
// link offer, and keeps Link Enclavis for another browser. Last, Connect stops hard, as an update stops it,
// while the web holds its link: what Connect keeps of the last contact is at most 90 seconds old.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser } from "../lib/browser.mjs";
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
    user: "Looks at Updates in the companion.",
    see: "The Updates row from Settings with Check for updates. This browser window cannot replace the Connect app, so the press says to open the Connect app, as it does in Settings.",
    run: async (ctx, state) => {
      state.companionUpdates = await updatesRow(state.browser);
      const saved = ctx.save("companion-updates.json", JSON.stringify(state.companionUpdates, null, 2));
      if (!state.companionUpdates.press) fail("The companion has no Check for updates press.", saved, await state.browser.shot("companion-no-update-press"));
      return [saved, await state.browser.shot("companion-updates")];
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
    see: "The Enclavis web row says Linked to Enclavis and when it last reached this computer, not the link offer. Link Enclavis stays, for another browser. The Updates row reads as it does in the companion. Light and dark.",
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
];
