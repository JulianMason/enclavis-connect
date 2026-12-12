// A real browser the journey clicks through: Chrome with a scratch profile, driven over the
// DevTools protocol with real mouse and key events, or touch as an iPhone. Set UAL_CHROME to use
// another Chrome.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "./scratch.mjs";

const chromePath = () => process.env.UAL_CHROME ?? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"].find(existsSync);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const openBrowser = async (ctx, { width = 1280, height = 860, profile = join(ctx.dir, "browser-profile"), log = join(ctx.dir, "browser.log"), phone = false } = {}) => {
  const chrome = chromePath();
  if (!chrome) fail("No Chrome found. Set UAL_CHROME to a Chrome or Chromium program.");
  mkdirSync(profile, { recursive: true });
  rmSync(join(profile, "DevToolsActivePort"), { force: true });
  const child = ctx.spawn(chrome, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${width},${height}`, "--use-mock-keychain", "--password-store=basic", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--hide-scrollbars", "about:blank"], { log });
  let port;
  for (let i = 0; i < 80 && !port; i += 1) {
    await pause(250);
    if (existsSync(join(profile, "DevToolsActivePort"))) port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
    if (child.exitCode !== null) fail("Chrome stopped while starting.", log);
  }
  if (!port) fail("Chrome did not open its debugging port.", log);
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  let onLoad = () => {};
  const page = await connect(pages.find((each) => each.type === "page").webSocketDebuggerUrl, "page", (message) => { if (message.method === "Page.loadEventFired") onLoad(); });
  // The browser itself: what it sets up reaches every page and worker, such as a service worker's script.
  const root = await connect((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl, "browser");
  const { send } = page;
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
  let shots = 0;
  ctx.onStop(() => { page.close(); root.close(); });
  await send("Page.enable");
  // An iPhone screen at 2x, with touch: the size and agent a phone browser gives.
  if (phone) {
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", platform: "iPhone" });
  }

  const browser = {
    evaluate,
    /** The words on the page, as a person reads them. */
    text: () => evaluate("document.body.innerText"),
    go: async (url) => {
      const loaded = new Promise((resolve) => { onLoad = resolve; });
      // A link that differs from the open page only after # does not load the page; open it fresh.
      if (!(await send("Page.navigate", { url })).loaderId) await send("Page.reload");
      if (!await Promise.race([loaded.then(() => true), pause(30_000).then(() => false)])) fail(`The page did not load in 30 seconds: ${new URL(url).origin}`, log);
    },
    /** Saves what the screen shows now and returns the file path. */
    shot: async (name) => {
      shots += 1;
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      const path = join(ctx.evidence, `screen-${String(shots).padStart(2, "0")}-${name}.png`);
      writeFileSync(path, Buffer.from(data, "base64"));
      return path;
    },
    /** Waits until the page shows the text, or fails with a screenshot of what it showed instead. */
    see: async (wanted, { timeoutMs = 20_000, name = "missing" } = {}) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const shown = await browser.text();
        if (wanted instanceof RegExp ? wanted.test(shown) : shown.includes(wanted)) return shown;
        await pause(300);
      }
      const shot = await browser.shot(name);
      fail(`The window did not show: ${wanted}`, shot, ctx.save(`${name}-page.txt`, await browser.text()));
    },
    /** Waits for the visible, enabled control whose words match, then presses it with a real mouse. */
    click: async (words, { timeoutMs = 20_000 } = {}) => {
      const find = () => evaluate(`(() => {
        const wanted = ${JSON.stringify(words)};
        const seen = (node) => { const box = node.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility !== "hidden"; };
        const said = (node) => (node.innerText || node.getAttribute("aria-label") || "").trim();
        const found = [...document.querySelectorAll("button,a,[role=button],[role=tab],[role=menuitem],[role=option],summary,label")]
          .filter((node) => seen(node) && !node.disabled && said(node).split("\\n").some((line) => line.trim() === wanted));
        const node = found.at(-1); if (!node) return null;
        node.scrollIntoView({ block: "center" });
        const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      })()`);
      let box = await find();
      for (const deadline = Date.now() + timeoutMs; !box && Date.now() < deadline; box = await find()) await pause(300);
      if (!box) fail(`No visible control said "${words}".`, await browser.shot(`no-${words.replace(/\W+/g, "-").toLowerCase()}`));
      if (phone) for (const [type, touchPoints] of [["touchStart", [box]], ["touchEnd", []]]) await send("Input.dispatchTouchEvent", { type, touchPoints });
      else for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
      await pause(300);
    },
    close: () => { page.close(); root.close(); },
    /** The DevTools protocol itself, for what a journey sets up around the page or the whole browser. */
    send, evaluate, on: page.on, root,
  };
  return browser;
};

/** One DevTools socket: send waits for the answer, on hears one event. */
const connect = async (url, name, hear = () => {}) => {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let next = 0; const waiting = new Map(); const listeners = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    hear(message);
    listeners.get(message.method)?.(message.params);
    const pending = waiting.get(message.id);
    if (!pending) return;
    waiting.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result);
  };
  // A browser that stops answering ends the step with a reason, never a run that hangs.
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    next += 1; const id = next;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`The browser ${name} did not answer ${method} in 30 seconds.`)); }, 30_000);
    waiting.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return { send, on: (method, handler) => { listeners.set(method, handler); }, close: () => socket.close() };
};

/** Opens the Connect window the way a headless owner does: enclavis-connect link, then the link. */
export const openWindow = async (ctx, state, { welcome = false } = {}) => {
  const link = await ctx.check("window-link", "enclavis-connect link", "This link opens Connect once");
  state.browser ??= await openBrowser(ctx);
  await state.browser.go(link.out.trim().split("\n").at(-1));
  const shown = await state.browser.see(/Harnesses|Skip for now/, { name: "window-not-open" });
  // A new browser profile with nothing waiting is greeted once with the setup guide. A Connect
  // with no model shows only the guide; a journey that does not test the guide skips it.
  if (welcome) { await state.browser.see("Skip for now", { name: "no-welcome" }); await state.browser.click("Skip for now"); }
  else if (!shown.includes("Harnesses")) { await state.browser.click("Skip for now"); await state.browser.see("Harnesses", { name: "window-not-open" }); }
  return link.path;
};
