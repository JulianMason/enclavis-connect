// Link Enclavis: one press in the Connect window makes a one time pairing link, turns the phone
// remote on and opens the Enclavis web at https://app.enclavis.io/#connect-link=<the link, encoded>.
// The opened address never reaches the real site: it gets a page that reads it as the web does
// (connectLinkDelivery.ts, readConnectLink) and pairs as Enclavis web with sealed-link-web over the
// real relay. The owner types the six digits it shows. The web links and reads Connect, the same
// link cannot pair twice, and Activity says what the press did. Once linked, the web signs this Connect
// in to the member's Enclavis account with no press on the Mac: Connect begins the sign in, the team
// cloud consents for its member at a stand in Enclavis on loopback, and the web hands the code back.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser } from "../lib/browser.mjs";
import { startEnclavis } from "../lib/enclavis.mjs";
import { csp, pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Link Enclavis from the Connect window";
export const needs = [];

const WEB = "Enclavis web";
const site = "https://app.enclavis.io/";
const opened = `${site}#connect-link=`;
const linkSay = "Opens Enclavis in your browser and links this computer.";

// The Enclavis web at app start: it takes the link after #connect-link=, drops it from the address,
// reads it with readInvite and relayOf as readConnectLink does, and pairs as Enclavis web.
export const pageScript = `
import { controlAction, createLink, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";
const prefix = "#connect-link=";
const decoded = (text) => { try { return decodeURIComponent(text).trim(); } catch { return null; } };
const text = location.hash.startsWith(prefix) ? decoded(location.hash.slice(prefix.length)) : null;
history.replaceState(history.state, "", "/settings/connections");
const url = text === null ? null : URL.parse(text);
const invite = url && (url.protocol === "https:" || url.protocol === "http:") ? readInvite(url.hash) : undefined;
window.read = invite === undefined ? "no pair link" : "read";
if (invite !== undefined) {
  const own = newKeyPair();
  const relay = relayOf(url.host);
  let link;
  window.paired = pairDevice(relay, invite, own, "Enclavis web", (code) => { window.code = code; }).then(() => "paired", (error) => "not paired: " + error.message);
  window.connect = () => { link = createLink({ relay, route: invite.route, macKey: invite.macKey, own }, () => undefined); return link.connect().then(() => "linked"); };
  window.control = (actionId, operation, input) => controlAction(link, { actionId, operation, input }).catch((error) => ({ status: -1, body: error.message }));
}
`;

/** A tab the press opened, found by the address it holds now, with Runtime.evaluate on its own socket. */
export const tabOf = async (ctx, wanted) => {
  const [port] = readFileSync(join(ctx.dir, "browser-profile", "DevToolsActivePort"), "utf8").split("\n");
  let page;
  for (let tries = 0; tries < 60 && !page; tries += 1) {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { redirect: "error" })).json();
    page = pages.find((each) => each.type === "page" && wanted(each));
    if (!page) await pause(300);
  }
  if (!page) fail("No browser tab opened for the Enclavis web.");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  ctx.onStop(() => socket.close());
  let next = 0; const waiting = new Map();
  socket.onmessage = ({ data }) => { const message = JSON.parse(data); waiting.get(message.id)?.(message); waiting.delete(message.id); };
  return async (expression) => {
    next += 1; const id = next;
    const answer = new Promise((resolve) => waiting.set(id, resolve));
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    return (await answer).result?.result?.value;
  };
};
export const waitFor = async (evaluate, expression, done) => {
  let value;
  for (let tries = 0; tries < 100; tries += 1) { value = await evaluate(expression); if (done(value)) return value; await pause(300); }
  return value;
};

/** Each screen in light, then in dark. */
export const both = async (browser, name) => {
  await browser.send("Page.bringToFront");
  const light = await browser.shot(`${name}-light`);
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await pause(400);
  const dark = await browser.shot(`${name}-dark`);
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await pause(400);
  return [light, dark];
};
const account = async (ctx, name) => { const read = await ctx.check(name, "enclavis-connect control enclavis.account query '{}'", "EnclavisAccountSnapshotV1"); return { ...JSON.parse(read.out), path: read.path }; };

/** Connect signs in to a stand in Enclavis on loopback, which also plays the team cloud's consent. */
export const beforeStart = async (ctx, state) => {
  state.enclavis = await startEnclavis();
  ctx.onStop(() => state.enclavis.stop());
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_DEPLOYMENT: state.enclavis.origin, ENCLAVIS_CONNECT_SIGN_IN_ORIGIN: state.enclavis.origin });
};
const enclavisRow = (browser) => browser.evaluate(`(() => { const row = document.querySelector("[data-find=set-enclavis]"); row?.scrollIntoView({ block: "center" }); return row?.innerText ?? ""; })()`);

export const steps = [
  {
    setup: "Connect points at the relay with the phone remote off. Every request for app.enclavis.io gets the check page, built from sealed-link-web, and is noted with the address after #.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      state.opened = [];
      return relayed.path;
    },
  },
  {
    user: "Opens the Connect window for the first time.",
    see: "The first screen shows Link Enclavis with one line: Opens Enclavis in your browser and links this computer. Use Connect on its own opens the first run, and after Skip for now, Home shows the same line.",
    run: async (ctx, state) => {
      const link = await ctx.check("window-link", "enclavis-connect link", "This link opens Connect once");
      state.browser = await openBrowser(ctx);
      const { browser } = state;
      await browser.go(link.out.trim().split("\n").at(-1));
      await browser.see("Use Connect on its own", { name: "no-link-first" });
      await browser.see(linkSay, { name: "no-link-first-line" });
      const shots = await both(browser, "link-first");
      await browser.click("Use Connect on its own");
      await browser.see("Skip for now", { name: "no-first-run" });
      await browser.click("Skip for now");
      await browser.see("Harnesses", { name: "no-home" });
      const home = await browser.see(linkSay, { name: "no-home-line" });
      shots.push(...await both(browser, "home"));
      return [link.path, ctx.save("home-page.txt", home), ...shots];
    },
  },
  {
    user: "Clicks Settings and finds Enclavis web.",
    see: "The row reads Enclavis web, Opens Enclavis in your browser and links this computer, with Link Enclavis.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.click("Settings");
      await browser.see("Phone remote", { name: "no-phone-section" });
      const row = await enclavisRow(browser);
      const saved = ctx.save("settings-row.txt", row);
      if (!row.includes(WEB) || !row.includes(linkSay) || !row.includes("Link Enclavis")) fail("Settings has no Link Enclavis row.", saved, await browser.shot("no-link-row"));
      return [saved, ...await both(browser, "settings-row")];
    },
  },
  {
    user: "Clicks Link Enclavis.",
    see: "The browser opens https://app.enclavis.io/#connect-link= with the pairing link, encoded whole, as the only thing after =. The phone remote is on. The web reads the link, drops it from the address and shows six digits. The window asks for the six digits the browser shows.",
    run: async (ctx, state) => {
      const { browser } = state;
      browser.root.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
        if (resourceType === "Document") state.opened.push(request.url + (request.urlFragment ?? ""));
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Enclavis</title><script type=module src=/link-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${site}*`, requestStage: "Request" }] });
      await browser.click("Link Enclavis");
      for (let tries = 0; tries < 60 && state.opened.length === 0; tries += 1) await pause(300);
      const address = state.opened[0] ?? "";
      const rest = address.startsWith(opened) ? address.slice(opened.length) : "";
      let pairLink = "";
      try { pairLink = decodeURIComponent(rest); } catch { /* not encoded at all */ }
      const exact = rest !== "" && address === opened + encodeURIComponent(pairLink) && /^https:\/\/relay\.enclavis\.io\/pair#p=[^.]+\.[^.]+\.[^.&]+$/.test(pairLink);
      const said = ctx.save("opened-address.txt", `${state.opened.length} page(s) opened\n${address.replace(/(p%3D|p=).*/, "$1<one time code, route and key>")}\nencoded whole: ${exact}\n`);
      if (!exact) fail("Link Enclavis did not open app.enclavis.io with the pairing link encoded whole after #connect-link=.", said, await browser.shot("no-open"));
      state.address = address;
      state.tab = await tabOf(ctx, (each) => each.url.startsWith(site));
      const read = await waitFor(state.tab, "window.read", (value) => value !== undefined);
      const left = await state.tab("location.href");
      const code = await waitFor(state.tab, "window.code", (value) => /^\d{6}$/.test(value ?? ""));
      const page = ctx.save("web-page.json", JSON.stringify({ read, address: left, digits: /^\d{6}$/.test(code ?? "") }, null, 2));
      if (read !== "read" || left !== `${site}settings/connections` || !/^\d{6}$/.test(code ?? "")) fail("The web did not read the link and show six digits.", page);
      state.code = code;
      const phone = await ctx.check("phone-status", "enclavis-connect devices list", "\"phone\"");
      if (!/"phone"\s*:\s*true/.test(phone.out)) fail("The press did not turn the phone remote on.", phone.path);
      const asked = await browser.see("Type the six digits your browser shows", { name: "no-digits-ask" });
      return [said, page, phone.path, ctx.save("window-ask.txt", asked), await browser.shot("digits-ask")];
    },
  },
  {
    user: "Types the six digits the browser shows and clicks Confirm.",
    see: "The window says Paired. The web pairs as Enclavis web, links over the relay and reads Connect's connections with connections.snapshot. A change only the window may make is refused. Connect lists Enclavis web, and Home is the companion: Linked to Enclavis, with no Link Enclavis line.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.click("Type the six digits your browser shows");
      await browser.evaluate(`document.getElementById("phone-digits").select()`);
      await browser.send("Input.insertText", { text: state.code });
      await browser.click("Confirm");
      await browser.see("Paired", { name: "not-paired" });
      const paired = await waitFor(state.tab, "window.paired", (value) => value !== undefined);
      const linked = paired === "paired" ? await state.tab("window.connect()") : "not tried";
      const snapshot = await state.tab(`control("connections.snapshot", "query", {})`);
      const refused = await state.tab(`control("devices.phone", "commit", { op: "pair" })`);
      const web = ctx.save("web-calls.json", JSON.stringify({ paired, linked, snapshot: { status: snapshot?.status }, refused }, null, 2));
      if (paired !== "paired" || linked !== "linked") fail("The web did not pair and link.", web);
      if (snapshot?.status !== 200) fail("The linked web could not read Connect.", web);
      if (refused?.status !== 403) fail("The linked web could make a window only change.", web);
      const listed = await ctx.check("devices", "enclavis-connect devices list");
      const webs = JSON.parse(listed.out).devices.filter((each) => each.name === WEB && !each.removedAt);
      if (webs.length !== 1) fail("Connect does not list one Enclavis web.", listed.path);
      const done = await browser.shot("paired");
      await browser.click("Done");
      await browser.click("Home");
      const home = await browser.see("Show full Connect", { name: "no-companion" });
      const homeSaved = ctx.save("home-after.txt", home);
      if (home.includes(linkSay) || !home.includes("Linked to")) fail("Home is not the companion after the web linked.", homeSaved, await browser.shot("home-not-companion"));
      return [web, listed.path, done, homeSaved, await browser.shot("home-after")];
    },
  },
  {
    user: "The linked web signs this Connect in to the member's Enclavis account. The team cloud consents for its signed in member, and the web hands back the code.",
    see: "Before, the account is signed out and the channel to Enclavis is idle. No browser opens on the Mac. A code returned with a state that is not the attempt's is refused and nothing is signed in. With the attempt's own state the account is ready, the channel opens and Enclavis gets its handshake, with no second press.",
    run: async (ctx, state) => {
      const { enclavis } = state;
      const before = await account(ctx, "account-before");
      if (before.state !== "signed_out" || before.channel?.socketGeneration !== 0) fail("The account was not signed out with an idle channel before the web signed in.", before.path);
      const early = await state.tab(`control("enclavis.finish_sign_in", "commit", { code: "code_guess", state: "not-begun" })`);
      const afterEarly = await account(ctx, "account-after-early");
      const started = await state.tab(`control("enclavis.sign_in", "commit", {})`);
      const challenge = started?.status === 200 ? started.body : {};
      const page = URL.parse(challenge.authorizationUrl ?? "");
      const tabs = await (await fetch(`http://127.0.0.1:${readFileSync(join(ctx.dir, "browser-profile", "DevToolsActivePort"), "utf8").split("\n")[0]}/json/list`, { redirect: "error" })).json();
      const openedOnMac = tabs.filter((each) => each.url.startsWith(enclavis.origin)).length;
      const consent = page === null ? { status: "no page" } : await fetch(`${enclavis.origin}/internal/connect/native-consent`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ member_id: "member_ual", name: "Ada Owner", authorization_id: page.searchParams.get("authorization_id"), state: page.searchParams.get("state"), assurance: "team_cloud_session" }) }).then(async (answer) => ({ status: answer.status, ...await answer.json() }));
      const back = URL.parse(consent.redirect_url ?? "");
      const code = back?.searchParams.get("code") ?? ""; const returned = back?.searchParams.get("state") ?? "";
      const wrong = await state.tab(`control("enclavis.finish_sign_in", "commit", ${JSON.stringify({ code, state: `${returned}x` })})`);
      const afterWrong = await account(ctx, "account-after-wrong-state");
      const exchangedAfterWrong = enclavis.exchanges.length;
      const finished = await state.tab(`control("enclavis.finish_sign_in", "commit", ${JSON.stringify({ code, state: returned })})`);
      const socket = await enclavis.waitReady();
      for (let tries = 0; tries < 40; tries += 1) { const read = JSON.parse((await ctx.type("enclavis-connect control enclavis.account query '{}'")).out || "{}"); if (read.state === "ready" && read.channel?.socketGeneration > 0) break; await pause(250); }
      const after = await account(ctx, "account-after");
      const saved = ctx.save("web-sign-in.json", JSON.stringify({
        before: { state: before.state, socketGeneration: before.channel?.socketGeneration },
        early: { status: early?.status, body: early?.body, state: afterEarly.state, principal: afterEarly.principal ?? null },
        signIn: { status: started?.status, page: page === null ? null : `${page.origin}${page.pathname}`, openedOnMac },
        consent: { status: consent.status, redirect: back === null ? null : `${back.origin}${back.pathname}`, consents: enclavis.consents.length },
        wrongState: { status: wrong?.status, body: wrong?.body, state: afterWrong.state, principal: afterWrong.principal ?? null, socketGeneration: afterWrong.channel?.socketGeneration, exchanges: exchangedAfterWrong },
        finish: { status: finished?.status },
        after: { state: after.state, principal: after.principal ?? null, socketGeneration: after.channel?.socketGeneration, channel: after.channel?.state, handshake: enclavis.kinds.includes("handshake"), socketReady: socket, exchanges: enclavis.exchanges.length },
      }, null, 2));
      if (early?.status !== 409 || afterEarly.state !== "signed_out" || afterEarly.principal !== undefined) fail("A code with no sign in begun was not refused, or the account left signed out.", saved);
      if (started?.status !== 200 || page === null || page.origin !== enclavis.origin || page.pathname !== "/connect/authorize") fail("The linked web could not begin the Enclavis sign in.", saved);
      if (openedOnMac !== 0) fail("The sign in opened a browser page on the Mac.", saved);
      if (consent.status !== 200 || back === null || !code) fail("The team cloud consent gave no code back.", saved);
      if (wrong?.status !== 409 || afterWrong.state === "ready" || afterWrong.principal !== undefined || afterWrong.channel?.socketGeneration !== 0 || exchangedAfterWrong !== 0) fail("A code with the wrong state was not refused, or it signed in.", saved);
      if (finished?.status !== 200 || after.state !== "ready" || after.principal !== "acct_ual_owner" || !(after.channel?.socketGeneration > 0) || !enclavis.kinds.includes("handshake") || !socket) fail("The web finished the sign in, but the account is not ready with an open channel and a handshake.", saved);
      return [before.path, afterEarly.path, afterWrong.path, after.path, saved];
    },
  },
  {
    user: "The same address is opened again in a new tab.",
    see: "The web reads the link, but the relay has no Mac waiting with it: No Mac is waiting with that code. Connect still lists one Enclavis web.",
    run: async (ctx, state) => {
      const { targetId } = await state.browser.root.send("Target.createTarget", { url: state.address });
      const again = await tabOf(ctx, (each) => each.id === targetId);
      const read = await waitFor(again, "window.read", (value) => value !== undefined);
      const paired = await waitFor(again, "window.paired", (value) => value !== undefined);
      const saved = ctx.save("second-use.json", JSON.stringify({ read, paired }, null, 2));
      if (read !== "read" || typeof paired !== "string" || !paired.startsWith("not paired:")) fail("The same pairing link paired twice.", saved);
      const listed = await ctx.check("devices-after-reuse", "enclavis-connect devices list");
      if (JSON.parse(listed.out).devices.filter((each) => each.name === WEB && !each.removedAt).length !== 1) fail("The second use changed the paired devices.", listed.path);
      return [saved, listed.path];
    },
  },
  {
    user: "Clicks Show full Connect, then Activity.",
    see: "Activity shows Turn the phone remote on, from the browser by link, and Paired a phone, Enclavis web.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.click("Show full Connect");
      await browser.click("Activity");
      const shown = await browser.see("Paired a phone", { name: "no-paired-row" });
      const page = ctx.save("activity-page.txt", shown);
      if (!shown.includes(WEB) || !shown.includes("Turn the phone remote on")) fail("Activity does not say the remote went on and the Enclavis web paired.", page);
      return [page, await browser.shot("activity")];
    },
  },
];
