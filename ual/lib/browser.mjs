// A real browser the journey clicks through: Chrome with a scratch profile, driven over the
// DevTools protocol with real mouse and key events, or touch as an iPhone. Set UAL_CHROME to use
// another Chrome.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fail } from "./scratch.mjs";

const chromePath = () => process.env.UAL_CHROME ?? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"].find(existsSync);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const openBrowser = async (ctx, { width = 1280, height = 860, profile = join(ctx.dir, "browser-profile"), log = join(ctx.dir, "browser.log"), phone = false, mockKeychain = true, headless = true, noLoginImport = false, observeBrowse = false } = {}) => {
  const chrome = chromePath();
  if (!chrome) fail("No Chrome found. Set UAL_CHROME to a Chrome or Chromium program.");
  const browseProfile = noLoginImport && join(ctx.home, "Library/Application Support/Google/Chrome");
  if (observeBrowse && (!ctx.observeBrowse || !noLoginImport || profile !== browseProfile)) fail("Expected the dedicated Browse profile.");
  if (noLoginImport) {
    if (!ctx.guard || ![browseProfile, join(ctx.dir, "browser-profile")].includes(profile)) fail("Expected an isolated profile.");
    ctx.guard();
    mkdirSync(dirname(profile), { recursive: true, mode: 0o700 });
    if (realpathSync(dirname(profile)) !== dirname(profile)) fail("Unexpected Chrome profile parent.");
    mkdirSync(profile, { mode: 0o700 }); // Exclusive: never reuse even an empty profile.
  } else {
    mkdirSync(profile, { recursive: true });
    rmSync(join(profile, "DevToolsActivePort"), { force: true });
  }
  const child = ctx.spawn(chrome, [...observeBrowse ? [] : headless ? ["--headless=new", "--disable-extensions"] : ["--disable-extensions"], "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${width},${height}`, ...noLoginImport ? ["--disable-background-networking"] : mockKeychain ? ["--use-mock-keychain"] : [], "--password-store=basic", "--no-first-run", "--no-default-browser-check", "--disable-sync", "--hide-scrollbars", "about:blank"], { log });
  let port, endpoint;
  for (let i = 0; i < 80 && !port; i += 1) {
    await pause(250);
    if (existsSync(join(profile, "DevToolsActivePort"))) [port, endpoint] = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n");
    if (child.failed || child.exitCode !== null || child.signalCode !== null) fail("Chrome stopped while starting.", log);
  }
  if (!port) fail("Chrome did not open its debugging port.", log);
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) fail("Invalid Chrome debugging port.");
  const debug = async path => (await fetch(`http://127.0.0.1:${port}/json/${path}`, { signal: AbortSignal.timeout(10_000), redirect: "error" })).json();
  const local = url => {
    if (typeof url !== "string" || !url.startsWith(`ws://127.0.0.1:${port}/devtools/`)) fail("Unexpected Chrome debugging endpoint.");
    return url;
  };
  // Verify the browser socket and its OS process before enumerating any tabs.
  const url = local((await debug("version")).webSocketDebuggerUrl);
  if (noLoginImport && (!/^\/devtools\/browser\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(endpoint) || url !== `ws://127.0.0.1:${port}${endpoint}`)) fail("Wrong Chrome browser socket.");
  const root = await connect(url, "browser");
  ctx.onStop(() => root.close());
  if (noLoginImport) {
    ctx.guard();
    const processes = (await root.send("SystemInfo.getProcessInfo")).processInfo.filter(item => item.type === "browser");
    if (processes.length !== 1 || !child.pid || processes[0].id !== child.pid || child.exitCode !== null || child.signalCode !== null) fail("Wrong Chrome process.");
    ctx.chromePid = child.pid;
  }
  const pages = await debug("list");
  let onLoad = () => {};
  const tab = pages.find(each => each.type === "page" && (!noLoginImport || each.url === "about:blank"));
  if (noLoginImport && (!tab || !/^[\da-f]{32}$/i.test(tab.id) || tab.webSocketDebuggerUrl !== `ws://127.0.0.1:${port}/devtools/page/${tab.id}` ||
      (await root.send("Target.getTargetInfo", { targetId: tab.id })).targetInfo.url !== "about:blank")) fail("Wrong Chrome tab.");
  const page = await connect(local(tab?.webSocketDebuggerUrl), "page", (message) => { if (message.method === "Page.loadEventFired") onLoad(); });
  ctx.onStop(() => page.close());
  const send = (method, params) => { ctx.guard?.(); return page.send(method, params); };
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
  let shots = 0;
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
      const open = async (target) => {
        const loaded = new Promise((resolve) => { onLoad = resolve; });
        await send("Page.navigate", { url: target });
        if (!await Promise.race([loaded.then(() => true), pause(30_000).then(() => false)])) fail(`The page did not load in 30 seconds: ${new URL(target).origin}`, log);
      };
      // A link that differs from the open page only after # does not load the page, and a reload can drop
      // the part after #. Leave the page first, so the link always loads fresh and whole.
      const base = (href) => new URL(href).href.split("#")[0];
      if (base(url) === base(await evaluate("location.href"))) await open("about:blank");
      await open(url);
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
      if (noLoginImport) fail("The isolated page did not show the expected control.");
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
      if (!box && noLoginImport) fail("No matching isolated page control.");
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
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error("Chrome did not connect.")); socket.close(); }, 10_000);
    socket.onopen = () => { clearTimeout(timer); resolve(); };
    socket.onerror = () => { clearTimeout(timer); reject(new Error("Chrome debugging connection failed.")); };
  });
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

/** A Connect not linked to Enclavis first offers the link, and a linked one shows the companion. A journey that tests neither uses full Connect. */
export const fullConnect = async (browser) => {
  const shown = await browser.see(/Harnesses|Skip for now|Use Connect on its own|Show full Connect/, { name: "window-not-open" });
  const way = ["Use Connect on its own", "Show full Connect"].find((words) => shown.includes(words));
  if (way === undefined) return shown;
  await browser.click(way);
  return await browser.see(/Harnesses|Skip for now/, { name: "window-not-open" });
};

/** Opens the Connect window the way a headless owner does: enclavis-connect link, then the link. */
export const openWindow = async (ctx, state, { welcome = false } = {}) => {
  const link = await ctx.check("window-link", "enclavis-connect link", "This link opens Connect once");
  state.browser ??= await openBrowser(ctx);
  await state.browser.go(link.out.trim().split("\n").at(-1));
  const shown = await fullConnect(state.browser);
  // A new browser profile with nothing waiting is greeted once with the setup guide. A Connect
  // with no model shows only the guide; a journey that does not test the guide skips it.
  if (welcome) { await state.browser.see("Skip for now", { name: "no-welcome" }); await state.browser.click("Skip for now"); }
  else if (!shown.includes("Harnesses")) { await state.browser.click("Skip for now"); await state.browser.see("Harnesses", { name: "window-not-open" }); }
  return link.path;
};
