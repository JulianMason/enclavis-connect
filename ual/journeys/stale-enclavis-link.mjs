// A stale Enclavis web link: Home offers Link Enclavis again once no Enclavis web link reaches Connect,
// so one press links it again. Connect keeps when each paired device last held its link, counts a link it
// holds now as reached now, and reports each device stale once it has not reached Connect for a day. A
// browser that lost its key never tells Connect, so that day is the only sign. The day passes here as two
// days taken off what Connect keeps for those links, in the scratch database. Each web is Node 24 with
// sealed-link-web over the real relay; the opened app.enclavis.io page gets a blank page. Controls: an
// aged record with its link live is not stale and hides the line; a second browser that still links keeps
// the line hidden and survives a relink, which retires only the stale web; the retired key is refused.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fullConnect, openBrowser } from "../lib/browser.mjs";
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
  const all = JSON.parse(listed.out).devices;
  return { all, webs: all.filter((each) => each.name === WEB && !each.removedAt), of: (who) => all.find((each) => each.deviceId === who.deviceId), path: listed.path };
};
/** Two days pass for these Enclavis web links: what Connect keeps of when each paired and last held its link moves back two days. */
const twoDaysPass = (ctx, name, webs) => {
  const db = new DatabaseSync(join(ctx.data, "connect.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const back = (at) => at === null ? null : new Date(Date.parse(at) - 2 * DAY).toISOString();
    const read = () => webs.map((each) => db.prepare("SELECT device_id, paired_at, linked_at FROM paired_devices WHERE device_id = ?").get(each.deviceId));
    const before = read();
    for (const row of before) db.prepare("UPDATE paired_devices SET paired_at = ?, linked_at = ? WHERE device_id = ?").run(back(row.paired_at), back(row.linked_at), row.device_id);
    return ctx.save(`${name}.json`, JSON.stringify({ before, after: read() }, null, 2));
  } finally { db.close(); }
};
/** The window reads a web's link: connections.snapshot answers 200 while the link works. */
const reads = (link) => web.controlAction(link, { actionId: "connections.snapshot", operation: "query", input: {} }).then((answer) => answer.status, (error) => error.message);
/** Home, opened fresh: Settings, then Home, so Home reads the paired devices again. Linked, Home is the companion, so it opens full Connect. */
const home = async (browser) => {
  await settings(browser);
  await browser.click("Home");
  await pause(1500);
  await fullConnect(browser);
  await pause(1500);
  return browser.text();
};
const settings = async (browser) => {
  await browser.click("Settings");
  await browser.see("Phone remote", { name: "no-settings" });
};
const offers = (text) => text.includes(linkSay) || staleSay.test(text);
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
/** A browser opens its link again with the key it paired with. */
const open = async (ctx, each) => {
  const link = web.createLink({ relay: web.relayOf(relay), route: each.invite.route, macKey: each.invite.macKey, own: each.own });
  ctx.onStop(() => link.close());
  await Promise.race([link.connect().catch(() => undefined), pause(30_000)]);
  return link;
};
/**
 * The owner presses Link Enclavis where the window shows it. The browser opens app.enclavis.io with the pairing
 * link; a web with its own new key reads it and pairs as Enclavis web; the owner types its six digits in the window.
 */
const linkBrowser = async (ctx, state, name) => {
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
  const each = { own, invite, deviceId: done.deviceId };
  const link = done.deviceId === undefined ? undefined : await open(ctx, each);
  const read = link === undefined ? "not tried" : await reads(link);
  const path = ctx.save(`${name}-web.json`, JSON.stringify({ paired: done, read }, null, 2));
  if (done.deviceId === undefined || read !== 200) fail("The Enclavis web did not pair, link and read Connect.", path, shot);
  return { ...each, link, paths: [path, shot] };
};
/** Waits until Connect no longer holds these links: the time each last held its link stops moving. */
const ended = async (ctx, name, webs) => {
  let last;
  for (let tries = 0; tries < 60; tries += 1) {
    await pause(1500);
    const listed = await devices(ctx, name);
    const now = JSON.stringify(webs.map((each) => listed.of(each)?.linkedAt));
    if (now === last) return listed.path;
    last = now;
  }
  fail("Connect still holds the closed web links after 90 seconds.");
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
    user: "Opens the Connect window, skips the first run, and clicks Link Enclavis on Home. Types the six digits the desktop browser shows.",
    see: "Before the press, Home reads: Opens Enclavis in your browser and links this computer. After it, the window says Paired, Connect lists one Enclavis web that is not stale, and Home no longer shows the line.",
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
      await fullConnect(browser);
      await browser.click("Skip for now");
      await browser.see("Harnesses", { name: "no-home" });
      const first = ctx.save("home-before.txt", await browser.see(linkSay, { name: "no-home-line" }));
      state.desktop = await linkBrowser(ctx, state, "desktop");
      const listed = await devices(ctx, "devices-desktop");
      if (listed.webs.length !== 1 || listed.webs[0].deviceId !== state.desktop.deviceId || listed.webs[0].stale !== false) fail("Connect does not list one working Enclavis web.", listed.path);
      const shown = await home(browser);
      const saved = ctx.save("home-desktop.txt", shown);
      if (offers(shown)) fail("Home still offers Link Enclavis after the web linked.", saved, await browser.shot("home-desktop-offers"));
      return [first, ...state.desktop.paths, listed.path, saved, await browser.shot("home-desktop")];
    },
  },
  {
    user: "Links a second browser, the laptop: Settings, Phone, Link Enclavis, and types the six digits it shows. The desktop browser keeps its link open.",
    see: "Connect lists two Enclavis webs, neither stale nor removed: a press that links again keeps a web that still reaches this computer. Both read Connect. Home shows no line.",
    run: async (ctx, state) => {
      await settings(state.browser);
      state.laptop = await linkBrowser(ctx, state, "laptop");
      const listed = await devices(ctx, "devices-two");
      const ids = listed.webs.map((each) => each.deviceId).sort();
      const desktopRead = await reads(state.desktop.link);
      const calls = ctx.save("two-reads.json", JSON.stringify({ desktop: desktopRead }, null, 2));
      if (JSON.stringify(ids) !== JSON.stringify([state.desktop.deviceId, state.laptop.deviceId].sort()) || listed.webs.some((each) => each.stale)) fail("The second Link Enclavis did not keep the working desktop web.", listed.path);
      if (desktopRead !== 200) fail("The desktop web lost Connect when the laptop linked.", calls);
      const shown = await home(state.browser);
      const saved = ctx.save("home-two.txt", shown);
      if (offers(shown)) fail("Home offers Link Enclavis while two webs link.", saved, await state.browser.shot("home-two-offers"));
      return [...state.laptop.paths, listed.path, calls, saved, await state.browser.shot("home-two")];
    },
  },
  {
    user: "Control. Two days pass while both browsers keep their links open. Opens Home.",
    see: "Connect reports neither web stale: a link Connect holds now is a working link, whatever its record says. Home shows no line, and both webs read Connect.",
    run: async (ctx, state) => {
      const aged = twoDaysPass(ctx, "aged-live", [state.desktop, state.laptop]);
      const read = { desktop: await reads(state.desktop.link), laptop: await reads(state.laptop.link) };
      const calls = ctx.save("live-reads.json", JSON.stringify(read, null, 2));
      if (read.desktop !== 200 || read.laptop !== 200) fail("A live web could not read Connect.", calls);
      const listed = await devices(ctx, "devices-live");
      if (listed.webs.length !== 2 || listed.webs.some((each) => each.stale !== false)) fail("Connect counts a live link stale.", aged, listed.path);
      const shown = await home(state.browser);
      const saved = ctx.save("home-live.txt", shown);
      if (offers(shown)) fail("Home offers Link Enclavis while the webs hold working links.", aged, saved, await state.browser.shot("home-live-offers"));
      return [aged, calls, listed.path, saved, await state.browser.shot("home-live")];
    },
  },
  {
    user: "Both browsers lose their links and do not come back. Two days pass. Opens Home.",
    see: "Connect reports both webs stale. Home shows: Enclavis has not reached this computer since <the day one last did>. Link again to reconnect. With the Link Enclavis button.",
    run: async (ctx, state) => {
      state.desktop.link.close();
      state.laptop.link.close();
      const settled = await ended(ctx, "devices-ending", [state.desktop, state.laptop]);
      const aged = twoDaysPass(ctx, "aged-lost", [state.desktop, state.laptop]);
      const listed = await devices(ctx, "devices-stale");
      if (listed.webs.length !== 2 || listed.webs.some((each) => each.stale !== true)) fail("Connect does not count the silent webs stale.", aged, listed.path);
      const shown = await home(state.browser);
      const saved = ctx.save("home-stale.txt", shown);
      if (!staleSay.test(shown)) fail("Home does not offer Link Enclavis for the stale web links.", aged, saved, await state.browser.shot("home-stale-missing"));
      await state.browser.see("Link Enclavis", { name: "no-stale-button" });
      return [settled, aged, listed.path, saved, ...await both(state.browser, "home-stale")];
    },
  },
  {
    user: "The laptop browser wakes and opens its link again with its own key. Opens Home.",
    see: "Connect reports the laptop web not stale and the desktop web still stale. Home shows no line, since one Enclavis web works.",
    run: async (ctx, state) => {
      state.laptop.link = await open(ctx, state.laptop);
      const read = await reads(state.laptop.link);
      const listed = await devices(ctx, "devices-back");
      const calls = ctx.save("laptop-back.json", JSON.stringify({ laptop: read }, null, 2));
      if (read !== 200) fail("The laptop web could not read Connect again.", calls);
      if (listed.of(state.laptop)?.stale !== false || listed.of(state.desktop)?.stale !== true) fail("Connect does not tell the working web from the stale one.", listed.path);
      const shown = await home(state.browser);
      const saved = ctx.save("home-back.txt", shown);
      if (offers(shown)) fail("Home offers Link Enclavis while the laptop web works.", saved, await state.browser.shot("home-back-offers"));
      return [calls, listed.path, saved, await state.browser.shot("home-back")];
    },
  },
  {
    user: "Links the desktop again with a new browser key: Settings, Phone, Link Enclavis, and types the six digits it shows.",
    see: "Connect lists two Enclavis webs: the new desktop and the laptop, both working. The stale desktop web is removed and its key is refused. The laptop keeps its open link and reads Connect. Home shows no line. Activity shows Removed a phone.",
    run: async (ctx, state) => {
      await settings(state.browser);
      state.relinked = await linkBrowser(ctx, state, "relinked");
      const listed = await devices(ctx, "devices-relinked");
      const ids = listed.webs.map((each) => each.deviceId).sort();
      if (JSON.stringify(ids) !== JSON.stringify([state.relinked.deviceId, state.laptop.deviceId].sort()) || listed.webs.some((each) => each.stale) || !listed.of(state.desktop)?.removedAt) fail("Relinking did not retire only the stale web.", listed.path);
      const laptopRead = await reads(state.laptop.link);
      // The stale desktop's key, on a fresh link: Connect ends the handshake with a sealed Removed.
      const old = await open(ctx, state.desktop);
      for (let tries = 0; tries < 20 && old.state !== "removed"; tries += 1) await pause(300);
      const refused = { state: old.state, read: await reads(old) };
      old.close();
      const calls = ctx.save("relinked-reads.json", JSON.stringify({ laptop: laptopRead, oldDesktop: refused }, null, 2));
      if (laptopRead !== 200) fail("The laptop web lost Connect when the desktop linked again.", calls);
      if (refused.state !== "removed" || refused.read === 200) fail("Connect still accepts the stale desktop's key.", calls);
      const shown = await home(state.browser);
      const saved = ctx.save("home-relinked.txt", shown);
      if (offers(shown)) fail("Home still offers Link Enclavis after the relink.", saved, await state.browser.shot("home-relinked-offers"));
      await state.browser.click("Activity");
      const activity = ctx.save("activity.txt", await state.browser.see("Removed a phone", { name: "no-removed-row" }));
      return [...state.relinked.paths, listed.path, calls, saved, await state.browser.shot("home-relinked"), activity, await state.browser.shot("activity")];
    },
  },
];
