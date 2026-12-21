// A stale Enclavis web link: Home offers Link Enclavis again once the Enclavis web link stops reaching
// Connect, so one press links it again. Connect keeps when each paired device last held its link, and
// counts a link it holds now as reached now. A browser that lost its key never tells Connect, so a web
// link silent for a day counts as lost. The day passes here as two days taken off what Connect keeps
// for that link, in the scratch database. The web is Node 24 with sealed-link-web over the real relay;
// the opened app.enclavis.io page gets a blank page. Control: the same aged record with the web's link
// live hides the line. A relink with a new key leaves one Enclavis web, and the old key is refused.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openBrowser } from "../lib/browser.mjs";
import { pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Link Enclavis again when the Enclavis web link is stale";
export const needs = [];

const WEB = "Enclavis web";
const site = "https://app.enclavis.io/";
const opened = `${site}#connect-link=`;
const linkSay = "Opens Enclavis in your browser and links this computer.";
const staleSay = /Enclavis has not reached this computer since \d{1,2} [A-Z][a-z]{2}\. Link again to reconnect\./;
const DAY = 24 * 60 * 60 * 1000;
const web = await import(join(repo, "packages/sealed-link-web/dist/index.js"));

const devices = async (ctx, name) => {
  const listed = await ctx.check(name, "enclavis-connect devices list");
  return { all: JSON.parse(listed.out).devices, webs: JSON.parse(listed.out).devices.filter((each) => each.name === WEB && !each.removedAt), path: listed.path };
};
/** Two days pass for the Enclavis web links: what Connect keeps of when each paired and last held its link moves back two days. */
const twoDaysPass = (ctx, name) => {
  const db = new DatabaseSync(join(ctx.data, "connect.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const back = (at) => at === null ? null : new Date(Date.parse(at) - 2 * DAY).toISOString();
    const rows = db.prepare("SELECT device_id, paired_at, linked_at FROM paired_devices WHERE name = ? AND removed_at IS NULL").all(WEB);
    for (const row of rows) db.prepare("UPDATE paired_devices SET paired_at = ?, linked_at = ? WHERE device_id = ?").run(back(row.paired_at), back(row.linked_at), row.device_id);
    const after = db.prepare("SELECT device_id, paired_at, linked_at FROM paired_devices WHERE name = ?").all(WEB);
    return ctx.save(`${name}.json`, JSON.stringify({ before: rows, after }, null, 2));
  } finally { db.close(); }
};
/** Home, opened fresh: Settings, then Home, so Home reads the paired devices again. */
const home = async (browser) => {
  await browser.click("Settings");
  await browser.see("Phone remote", { name: "no-settings" });
  await browser.click("Home");
  await browser.see("Harnesses", { name: "no-home" });
  await pause(1500);
  return browser.text();
};
/** Each screen in light, then in dark. */
const both = async (browser, name) => {
  const light = await browser.shot(`${name}-light`);
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await pause(1500);
  const dark = await browser.shot(`${name}-dark`);
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await pause(400);
  return [light, dark];
};
/**
 * The owner presses Link Enclavis on Home. The browser opens app.enclavis.io with the pairing link; a web
 * with its own new key reads it and pairs as Enclavis web; the owner types its six digits in the window.
 */
const linkFromHome = async (ctx, state, name) => {
  const { browser } = state;
  const before = state.opened.length;
  await browser.click("Link Enclavis");
  for (let tries = 0; tries < 60 && state.opened.length === before; tries += 1) await pause(300);
  const address = state.opened[before] ?? "";
  if (!address.startsWith(opened)) fail("Link Enclavis did not open app.enclavis.io with a pairing link.", await browser.shot(`${name}-no-open`));
  const invite = web.readInvite(new URL(decodeURIComponent(address.slice(opened.length))).hash);
  const own = web.newKeyPair();
  let code;
  const paired = web.pairDevice(web.relayOf(relay), invite, own, WEB, (shown) => { code = shown; }).then((done) => done, (error) => ({ error: error.message }));
  for (let tries = 0; tries < 100 && code === undefined; tries += 1) await pause(300);
  if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", await browser.shot(`${name}-no-digits`));
  await pause(1000);
  await browser.click("Type the six digits your browser shows");
  await browser.evaluate(`document.getElementById("phone-digits").select()`);
  await browser.send("Input.insertText", { text: code });
  await browser.click("Confirm");
  await browser.see("Paired", { name: `${name}-not-paired` });
  const done = await Promise.race([paired, pause(30_000).then(() => ({ error: "still waiting for Connect" }))]);
  const shot = await browser.shot(`${name}-paired`);
  await browser.click("Done");
  const link = web.createLink({ relay: web.relayOf(relay), route: invite.route, macKey: invite.macKey, own });
  ctx.onStop(() => link.close());
  const linked = done.deviceId === undefined ? "not tried" : await link.connect().then(() => "linked", (error) => `not linked: ${error.message}`);
  const path = ctx.save(`${name}-web.json`, JSON.stringify({ paired: done, linked }, null, 2));
  if (done.deviceId === undefined || linked !== "linked") fail("The Enclavis web did not pair and link.", path, shot);
  return { link, own, invite, deviceId: done.deviceId, paths: [path, shot] };
};

export const steps = [
  {
    setup: "Connect points at the relay. Every request for app.enclavis.io gets a blank page and is noted with the address after #.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      state.opened = [];
      return relayed.path;
    },
  },
  {
    user: "Opens the Connect window, skips the first run, and clicks Link Enclavis on Home. Types the six digits the browser shows.",
    see: "Before the press, Home reads: Opens Enclavis in your browser and links this computer. After it, the window says Paired, Connect lists one Enclavis web, and Home no longer shows the line.",
    run: async (ctx, state) => {
      const link = await ctx.check("window-link", "enclavis-connect link", "This link opens Connect once");
      state.browser = await openBrowser(ctx);
      const { browser } = state;
      browser.root.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
        if (resourceType === "Document") state.opened.push(request.url + (request.urlFragment ?? ""));
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body: Buffer.from("<!doctype html><title>Enclavis</title>").toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${site}*`, requestStage: "Request" }] });
      await browser.go(link.out.trim().split("\n").at(-1));
      await browser.see("Skip for now", { name: "no-first-run" });
      await browser.click("Skip for now");
      await browser.see("Harnesses", { name: "no-home" });
      const first = ctx.save("home-before.txt", await browser.see(linkSay, { name: "no-home-line" }));
      state.first = await linkFromHome(ctx, state, "first");
      const listed = await devices(ctx, "devices-first");
      if (listed.webs.length !== 1 || listed.webs[0].deviceId !== state.first.deviceId || !listed.webs[0].linkedAt) fail("Connect does not list one Enclavis web that holds its link.", listed.path);
      const after = await home(browser);
      const saved = ctx.save("home-linked.txt", after);
      if (after.includes(linkSay) || staleSay.test(after)) fail("Home still offers Link Enclavis after the web linked.", saved, await browser.shot("home-linked"));
      return [first, ...state.first.paths, listed.path, saved, await browser.shot("home-linked")];
    },
  },
  {
    user: "Control. Two days pass while the Enclavis web keeps its link open. Opens Home.",
    see: "Home shows no Link Enclavis line: a link Connect holds now is a working link, whatever its record says.",
    run: async (ctx, state) => {
      const aged = twoDaysPass(ctx, "aged-live");
      const answer = await web.controlAction(state.first.link, { actionId: "connections.snapshot", operation: "query", input: {} }).catch((error) => ({ status: -1, error: error.message }));
      const read = ctx.save("live-read.json", JSON.stringify({ status: answer.status }, null, 2));
      if (answer.status !== 200) fail("The live web could not read Connect.", read);
      const listed = await devices(ctx, "devices-live");
      const shown = await home(state.browser);
      const saved = ctx.save("home-live.txt", shown);
      if (shown.includes(linkSay) || staleSay.test(shown)) fail("Home offers Link Enclavis while the web holds a working link.", aged, saved, await state.browser.shot("home-live-offers"));
      if (Date.now() - Date.parse(listed.webs[0]?.linkedAt ?? 0) > 60_000) fail("Connect does not count the live link as reached now.", listed.path);
      return [aged, read, listed.path, saved, await state.browser.shot("home-live")];
    },
  },
  {
    user: "The browser loses its key: the Enclavis web's link ends and never comes back. Two days pass. Opens Home.",
    see: "Home shows: Enclavis has not reached this computer since <the day it last did>. Link again to reconnect. With the Link Enclavis button.",
    run: async (ctx, state) => {
      state.first.link.close();
      // Connect keeps the time the link ended; while it still holds the link, each read says now.
      let last; let still;
      for (let tries = 0; tries < 60; tries += 1) {
        await pause(1500);
        const now = (await devices(ctx, "devices-ending")).webs[0]?.linkedAt;
        if (now !== undefined && now === last) { still = now; break; }
        last = now;
      }
      if (still === undefined) fail("Connect still holds the closed web link after 90 seconds.");
      const aged = twoDaysPass(ctx, "aged-lost");
      const shown = await home(state.browser);
      const saved = ctx.save("home-stale.txt", shown);
      if (!staleSay.test(shown)) fail("Home does not offer Link Enclavis for the stale web link.", aged, saved, await state.browser.shot("home-stale-missing"));
      await state.browser.see("Link Enclavis", { name: "no-stale-button" });
      return [aged, saved, ...await both(state.browser, "home-stale")];
    },
  },
  {
    user: "Clicks Link Enclavis on Home. A browser with a new key pairs; types the six digits it shows.",
    see: "Connect lists one Enclavis web: the new one, holding its link. The old one is removed, and its key is refused. The new web reads Connect, and Home no longer shows the line. Activity shows Removed a phone, Enclavis web.",
    run: async (ctx, state) => {
      state.second = await linkFromHome(ctx, state, "second");
      const listed = await devices(ctx, "devices-relinked");
      const retired = listed.all.find((each) => each.deviceId === state.first.deviceId);
      if (listed.webs.length !== 1 || listed.webs[0].deviceId !== state.second.deviceId || !retired?.removedAt) fail("Relinking did not leave exactly one Enclavis web, the new one.", listed.path);
      const read = await web.controlAction(state.second.link, { actionId: "connections.snapshot", operation: "query", input: {} }).catch((error) => ({ status: -1, error: error.message }));
      // The old browser's key, on a fresh link: Connect must turn it away.
      const old = web.createLink({ relay: web.relayOf(relay), route: state.first.invite.route, macKey: state.first.invite.macKey, own: state.first.own });
      ctx.onStop(() => old.close());
      // Connect ends the handshake with a sealed Removed, so the link learns it a moment after it opens.
      await Promise.race([old.connect().catch(() => undefined), pause(30_000)]);
      for (let tries = 0; tries < 20 && old.state !== "removed"; tries += 1) await pause(300);
      const oldRead = await web.controlAction(old, { actionId: "connections.snapshot", operation: "query", input: {} }).then((answer) => answer.status, (error) => error.message);
      const refused = { state: old.state, read: oldRead };
      old.close();
      const calls = ctx.save("relinked-web.json", JSON.stringify({ newWebRead: read.status, oldWeb: refused }, null, 2));
      if (read.status !== 200) fail("The new web could not read Connect.", calls);
      if (refused.state !== "removed" || refused.read === 200) fail("Connect still accepts the old web's key.", calls);
      const shown = await home(state.browser);
      const saved = ctx.save("home-relinked.txt", shown);
      if (shown.includes(linkSay) || staleSay.test(shown)) fail("Home still offers Link Enclavis after the relink.", saved, await state.browser.shot("home-relinked-offers"));
      await state.browser.click("Activity");
      const activity = await state.browser.see("Removed a phone", { name: "no-removed-row" });
      const activitySaved = ctx.save("activity.txt", activity);
      return [...state.second.paths, listed.path, calls, saved, await state.browser.shot("home-relinked"), activitySaved, await state.browser.shot("activity")];
    },
  },
];
