// The phone for a phone remote journey: Chrome as an iPhone, with a passkey store that makes PRF
// keys as iOS 18 does. It loads the built phone app at the relay's own address; only the relay
// socket goes to the network, and the Mac only dials out. Pairing it is shared by every phone journey.
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { openBrowser } from "./browser.mjs";
import { fail, repo } from "./scratch.mjs";

export const relay = "relay.enclavis.io";
export const dist = join(repo, "apps/phone/dist");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".txt": "text/plain", ".wasm": "application/wasm" };
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The relay's live policy, so a journey sees any inline script or style the real phone page would block.
export const csp = "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' wss://relay.enclavis.io; base-uri 'none'; frame-ancestors 'none'; object-src 'none'";
// Runs in each page before its own scripts: notes what the policy blocks, and the colour scheme the
// page has when its body starts, which is the scheme of the first paint.
const probe = `window.__phone = { blocked: [] };
document.addEventListener("securitypolicyviolation", (event) => __phone.blocked.push(event.violatedDirective + " blocked " + (event.blockedURI || "?") + " at " + event.sourceFile + ":" + event.lineNumber));
new MutationObserver((_, observer) => { if (!document.body) return; __phone.firstPaint = document.documentElement.dataset.colorScheme ?? "none"; observer.disconnect(); }).observe(document, { childList: true, subtree: true });`;
const policyHeld = async (browser, name) => {
  const blocked = await browser.evaluate("window.__phone?.blocked ?? []");
  if (blocked.length) fail(`The relay's content security policy blocked part of the phone page:\n${blocked.join("\n")}`, await browser.shot(`${name}-blocked`));
};

/** Each screen in light, then in dark, as the phone's own setting shows it. */
export const both = async (browser, name) => {
  await policyHeld(browser, name);
  const light = await browser.shot(`${name}-light`);
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await pause(400);
  const dark = await browser.shot(`${name}-dark`);
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await pause(400);
  return [light, dark];
};

/** A finger on the first visible element the selector finds. */
export const tap = async (browser, selector, { timeoutMs = 20_000 } = {}) => {
  const find = () => browser.evaluate(`(() => {
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find((each) => each.getBoundingClientRect().height > 0);
    if (!node) return null; node.scrollIntoView({ block: "center" });
    const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  let box = await find();
  for (const deadline = Date.now() + timeoutMs; !box && Date.now() < deadline; box = await find()) await pause(300);
  if (!box) fail(`Nothing on the phone matched ${selector}.`, await browser.shot("nothing-to-tap"));
  for (const [type, touchPoints] of [["touchStart", [box]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
  await pause(300);
};

/** Back to Home from a thread, as a thumb does: the tabs drawer, then Home. */
export const home = async (browser) => {
  await tap(browser, "[data-slot=mobile-tabs-trigger]");
  await tap(browser, "[data-action=mobile-tabs-home]");
  await browser.see("All projects", { name: "no-home" });
};
/** Each Home row with a harness logo: its words, its harness and session, the logo it paints, and where it sits. */
export const rows = (browser) => browser.evaluate(`[...document.querySelectorAll("[data-slot=enclavis-harness-logo]")].filter((logo) => logo.getBoundingClientRect().height > 0).map((logo) => {
  let row = logo.parentElement; while (row.parentElement && !row.innerText.trim().includes("\\n")) row = row.parentElement;
  const box = row.getBoundingClientRect();
  return { text: row.innerText.trim(), harness: logo.dataset.harness, session: logo.dataset.session, dot: !!logo.parentElement.querySelector("[data-slot=project-avatar-unread-dot]"), logo: logo.localName === "svg" ? "svg" : getComputedStyle(logo).maskImage || getComputedStyle(logo).webkitMaskImage, x: box.x + box.width / 2, y: box.y + box.height / 2 };
})`);
/** Waits for the Home row that shows these words. */
export const rowFor = async (browser, words, { timeoutMs = 20_000 } = {}) => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await pause(300)) {
    const found = (await rows(browser)).find((each) => each.text.includes(words));
    if (found) return found;
  }
  return undefined;
};
/** Clears the composer, types a message and taps Send, as a thumb does. */
export const write = async (browser, text) => {
  await tap(browser, "[data-component=composer-editor]");
  // A stopped prompt comes back into the composer, so a person clears it before typing anew.
  await browser.evaluate(`(() => { const node = document.querySelector("[data-component=composer-editor]"); const range = document.createRange(); range.selectNodeContents(node); getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
  for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  const left = await browser.evaluate(`document.querySelector("[data-component=composer-editor]").innerText.trim()`);
  if (left) fail(`The composer did not clear: ${left.slice(0, 80)}`, await browser.shot("composer-not-clear"));
  await browser.send("Input.insertText", { text });
  const typed = await browser.evaluate(`document.querySelector("[data-component=composer-editor]").innerText.trim()`);
  if (typed !== text) fail(`The composer holds other words than were typed: ${typed.slice(0, 120)}`, await browser.shot("composer-mixed"));
  await browser.click("Send");
};

/** True while the composer offers Stop: the run is busy. */
export const stopShown = (browser) => browser.evaluate(`[...document.querySelectorAll("[data-action=composer-submit]")].some((node) => node.innerText.trim() === "Stop")`);
/** How many times the phone's passkey has signed: it rises once for each Face ID answer. */
export const signs = async (browser, state) => (await browser.send("WebAuthn.getCredentials", { authenticatorId: state.authenticator })).credentials.reduce((sum, each) => sum + each.signCount, 0);

/** The phone made ready, then paired up to the six digits it shows: the setup and the first two steps of every phone journey. */
export const phoneSteps = [
  {
    setup: "The phone: Chrome as an iPhone at 2x with touch, and a passkey store with PRF. It loads the built phone app at the relay address. The relay socket itself goes to the real relay.",
    run: async (ctx, state) => {
      if (!existsSync(join(dist, "index.html"))) fail("The phone app is not built. Run node apps/phone/build.mjs first.");
      const browser = await openBrowser(ctx, { phone: true });
      state.browser = browser;
      await browser.send("WebAuthn.enable");
      state.authenticator = (await browser.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } })).authenticatorId;
      // The phone app is not published yet, so the browser gets each of its files from this build.
      // Set on the whole browser, so the service worker's own script comes from the build as well.
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const path = decodeURIComponent(new URL(request.url).pathname);
        const file = join(dist, normalize(path));
        const found = file.startsWith(dist) && existsSync(file) && statSync(file).isFile() ? file : path.startsWith("/api/") ? undefined : join(dist, "index.html");
        const answer = found === undefined
          ? { requestId, responseCode: 404, body: "" }
          : { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: types[extname(found)] ?? "application/octet-stream" }, { name: "content-security-policy", value: csp }], body: readFileSync(found).toString("base64") };
        browser.root.send("Fetch.fulfillRequest", answer).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `https://${relay}/*`, requestStage: "Request" }] });
      // The app's own errors and warnings, kept as evidence.
      state.console = [];
      browser.on("Runtime.consoleAPICalled", ({ type, args }) => { if (type === "error" || type === "warning") state.console.push(`${type}: ${args.map((arg) => arg.value ?? arg.description ?? "").join(" ").slice(0, 400)}`); });
      browser.on("Runtime.exceptionThrown", ({ exceptionDetails }) => state.console.push(`exception: ${(exceptionDetails.exception?.description ?? exceptionDetails.text).slice(0, 400)}`));
      // What Chrome itself logs, such as a content security policy refusal.
      browser.on("Log.entryAdded", ({ entry }) => { if (entry.level === "error" || entry.level === "warning") state.console.push(`${entry.source} ${entry.level}: ${entry.text.slice(0, 400)}`); });
      await browser.send("Runtime.enable");
      await browser.send("Log.enable");
      await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: probe });
      return ctx.save("phone.txt", `iPhone 390x844 at 2x, touch, virtual passkey store with PRF\nApp files from ${dist.slice(repo.length + 1)}\n`);
    },
  },
  {
    user: "Points Connect at the relay, turns the phone remote on and asks for a pairing link.",
    see: `A link to ${relay}/pair that works once.`,
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      const pair = await ctx.check("phone-pair", "enclavis-connect devices phone pair --confirm", `https://${relay}/pair#p=`);
      state.link = pair.out.match(/https:\/\/\S+/)[0];
      return [relayed.path, on.path, pair.path];
    },
  },
  {
    user: "Opens the link on the phone and taps Make passkey and pair.",
    see: "The phone makes its passkey and shows six digits to check on the Mac.",
    run: async (ctx, state) => {
      const { browser } = state;
      // The phone is set to dark when it opens the link, so the first paint must already be dark.
      await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
      await browser.go(state.link);
      await browser.see("Pair this phone", { name: "no-pair-screen" });
      await policyHeld(browser, "pair");
      const firstPaint = await browser.evaluate("window.__phone?.firstPaint");
      if (firstPaint !== "dark") fail(`The phone is set to dark, but the page's first paint was ${firstPaint}.`, await browser.shot("first-paint-not-dark"));
      const openedDark = await browser.shot("pair-opened-dark");
      await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await pause(400);
      const first = [openedDark, ...await both(browser, "pair")];
      await browser.click("Make passkey and pair");
      await browser.see("Check this code on your Mac", { timeoutMs: 60_000, name: "no-pair-code" });
      state.code = await browser.evaluate(`document.querySelector("[data-slot=enclavis-pair-code]")?.innerText.trim()`);
      if (!/^\d{6}$/.test(state.code ?? "")) fail("The phone did not show six digits.", await browser.shot("no-digits"));
      return [...first, ...await both(browser, "pair-code")];
    },
  },
];
