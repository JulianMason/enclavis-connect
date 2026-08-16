import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { assertOwnedDirectory, BoundedOperationError, requestJson, removeOwnedDirectory, runBounded, spawnOwnedChild, terminateOwnedChild } from "./bounded-io.mjs";

const chromeCandidates = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];

const getJson = (port, path) => requestJson({ port, path, timeoutMs: 2_000 });

export class CdpConnection {
  #socket;
  #nextId = 1;
  #pending = new Map();
  #events = new Map();
  #closed = false;
  #requestTimeoutMs;
  #WebSocket;

  constructor(url, { requestTimeoutMs = 5_000, connectTimeoutMs = 5_000, WebSocketClass = globalThis.WebSocket } = {}) {
    this.url = url;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#WebSocket = WebSocketClass;
    this.connectTimeoutMs = connectTimeoutMs;
  }

  async connect() {
    if (!this.#WebSocket) throw new Error("Chrome DevTools Protocol requires WebSocket support");
    const socket = new this.#WebSocket(this.url);
    this.#socket = socket;
    socket.addEventListener("close", () => this.#fail(new Error("Chrome DevTools Protocol WebSocket closed")), { once: true });
    socket.addEventListener("error", () => this.#fail(new Error("Chrome DevTools Protocol WebSocket failed")), { once: true });
    await runBounded(`CDP WebSocket connect ${this.url}`, this.connectTimeoutMs, () => new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Chrome DevTools Protocol WebSocket failed")), { once: true });
      socket.addEventListener("close", () => reject(new Error("Chrome DevTools Protocol WebSocket closed")), { once: true });
    }), { onTimeout: (timeout) => this.#fail(timeout) });
    socket.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.id !== undefined) {
          const pending = this.#pending.get(message.id);
          if (!pending) return;
          this.#pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error(`CDP ${pending.method} failed: ${message.error.message}`)); else pending.resolve(message.result);
        } else this.#events.get(message.method)?.forEach((listener) => listener(message.params));
      } catch (error) {
        this.#fail(new Error("Chrome DevTools Protocol message handling failed", { cause: error }));
      }
    });
    return this;
  }

  #fail(reason) {
    if (this.#closed) return;
    this.#closed = true;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.#pending.clear();
    try { this.#socket?.close(); } catch {}
  }

  on(method, listener) {
    const listeners = this.#events.get(method) ?? [];
    listeners.push(listener);
    this.#events.set(method, listeners);
  }

  send(method, params = {}, timeoutMs = this.#requestTimeoutMs) {
    if (this.#closed || !this.#socket) return Promise.reject(new Error(`CDP ${method} cannot send on a closed WebSocket`));
    const id = this.#nextId++;
    const operation = new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject });
      try { this.#socket.send(JSON.stringify({ id, method, params })); } catch (error) { this.#pending.delete(id); reject(new Error(`CDP ${method} could not send`, { cause: error })); }
    });
    return runBounded(`CDP method ${method}`, timeoutMs, () => operation, { onTimeout: (timeout) => this.#fail(timeout) });
  }

  async evaluate(expression, awaitPromise = true) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "Chrome page evaluation failed");
    return result.result?.value;
  }

  close() { this.#fail(new Error("Chrome DevTools Protocol observer closed")); }
}

const waitFor = async (predicate, timeoutMs, intervalMs = 100) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  let lastError;
  while (Date.now() < deadline) {
    try { last = await predicate(); if (last) return last; } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Chrome observer timed out: ${String(last).slice(0, 500)}`, { cause: lastError });
};

export const launchChromeObserver = async ({ headless = true } = {}) => {
  const executable = chromeCandidates.find((candidate) => existsSync(candidate));
  if (!executable) throw new Error("Chrome observer requires Google Chrome or Brave Browser in /Applications");
  const profile = assertOwnedDirectory(mkdtempSync(join(tmpdir(), "enclavis-connect-cdp-profile-")), "enclavis-connect-cdp-profile-");
  const child = spawnOwnedChild(executable, [ ...(headless ? ["--headless=new"] : []), "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: userInfo().homedir }, label: "Chrome observer" });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  let cdp;
  try {
    const port = await waitFor(() => Number(stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1] ?? 0) || undefined, 10_000);
    const targets = await waitFor(() => getJson(port, "/json/list").then((items) => items.find((item) => item.type === "page" && item.webSocketDebuggerUrl)), 5_000);
    cdp = await new CdpConnection(targets.webSocketDebuggerUrl).connect();
    await cdp.send("Page.enable");
    await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true });
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  } catch (error) {
    cdp?.close();
    try { await terminateOwnedChild(child, { label: "Chrome observer", gracefulMs: 1_000, hardMs: 1_000 }); } finally { removeOwnedDirectory(profile, "enclavis-connect-cdp-profile-"); }
    throw new Error("Chrome observer startup failed", { cause: error });
  }
  const lifecycleEvents = [];
  const requestTrace = { status: 0, inFlight: 0, maxInFlight: 0 };
  const statusResponses = [];
  const statusRequestIds = new Set();
  cdp.on("Page.lifecycleEvent", (event) => lifecycleEvents.push({ name: event.name, timestamp: event.timestamp }));
  cdp.on("Network.requestWillBeSent", (event) => { if (event.request.url.endsWith("/v1/ui/status")) { statusRequestIds.add(event.requestId); requestTrace.status += 1; requestTrace.inFlight += 1; requestTrace.maxInFlight = Math.max(requestTrace.maxInFlight, requestTrace.inFlight); } });
  cdp.on("Network.loadingFinished", (event) => { if (statusRequestIds.delete(event.requestId)) { requestTrace.inFlight = Math.max(0, requestTrace.inFlight - 1); void cdp.send("Network.getResponseBody", { requestId: event.requestId }).then(({ body }) => { const snapshot = JSON.parse(body); statusResponses.push(snapshot); }).catch(() => undefined); } });
  cdp.on("Network.loadingFailed", (event) => { if (statusRequestIds.delete(event.requestId)) requestTrace.inFlight = Math.max(0, requestTrace.inFlight - 1); });
  cdp.on("Page.javascriptDialogOpening", () => { void cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined); });
  const close = async () => {
    cdp.close();
    try { await terminateOwnedChild(child, { label: "Chrome observer", gracefulMs: 2_000, hardMs: 2_000 }); } finally { removeOwnedDirectory(profile, "enclavis-connect-cdp-profile-"); }
  };
  return { browser: executable.includes("Brave") ? "Brave" : "Chrome", profile, child, cdp, lifecycleEvents, requestTrace, statusResponses, close };
};

export const navigateAndObserve = async (observer, url, expectedText = []) => {
  await observer.cdp.send("Page.navigate", { url });
  const observation = await waitFor(() => observer.cdp.evaluate(`(() => { const dot = document.querySelector(".dot"); const indicator = dot?.dataset.indicatorState ?? ""; const indicatorColor = dot ? getComputedStyle(dot).backgroundColor : ""; return JSON.stringify({url:location.href,ready:document.readyState,text:document.body?.innerText ?? "",projection:{daemon:document.querySelector("#daemon-status")?.textContent ?? "",indicator,indicator_color:indicatorColor,connections:document.querySelector("#connections")?.textContent ?? "",catalogue:document.querySelector("#catalogue")?.textContent ?? "",agents:document.querySelector("#agents")?.textContent ?? "",transport:document.querySelector("#transport")?.textContent ?? ""},statusRequests:performance.getEntriesByType("resource").filter((entry)=>entry.name.endsWith("/v1/ui/status")).length}); })()`).then((value) => { const parsed = JSON.parse(value); return expectedText.every((text) => parsed.text.includes(text)) ? parsed : undefined; }), 20_000);
  return observation;
};

export const clickUi = async (observer, id) => observer.cdp.evaluate(`document.getElementById(${JSON.stringify(id)})?.click()`);
export const readPublicStatus = async (observer) => waitFor(() => observer.statusResponses.at(-1), 2_000);
 export const observeUi = async (observer) => observer.cdp.evaluate(`(() => { const dot = document.querySelector(".dot"); return JSON.stringify({url:location.href,visibility:document.visibilityState,active:document.hasFocus(),text:document.body?.innerText ?? "",projection:{daemon:document.querySelector("#daemon-status")?.textContent ?? "",indicator:dot?.dataset.indicatorState ?? "",indicator_color:dot ? getComputedStyle(dot).backgroundColor : "",connections:document.querySelector("#connections")?.textContent ?? "",catalogue:document.querySelector("#catalogue")?.textContent ?? "",agents:document.querySelector("#agents")?.textContent ?? "",transport:document.querySelector("#transport")?.textContent ?? ""},statusRequests:performance.getEntriesByType("resource").filter((entry)=>entry.name.endsWith("/v1/ui/status")).length}); })()`).then((value) => JSON.parse(value));
export const setHidden = async (observer) => {
  await observer.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await observer.cdp.evaluate("window.__c0HiddenWindow = window.open('about:blank', '__enclavis_connect_c0_background__'); void 0");
  const popup = await waitFor(async () => (await observer.cdp.send("Target.getTargets")).targetInfos.find((target) => target.type === "page" && target.url === "about:blank"), 5_000);
  await observer.cdp.send("Target.activateTarget", { targetId: popup.targetId });
  return waitFor(async () => { const state = await observeUi(observer); return state.visibility === "hidden" && state.active === false ? state : undefined; }, 5_000);
};
export const setActive = async (observer) => {
  await observer.cdp.evaluate("window.__c0HiddenWindow?.close(); window.focus()");
  await observer.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  return waitFor(async () => { const state = await observeUi(observer); return state.visibility === "visible" && state.active === true ? state : undefined; }, 5_000);
};
export const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const observer = await launchChromeObserver();
  try {
    console.log(JSON.stringify(await navigateAndObserve(observer, process.argv[2], process.argv.slice(3))));
  } finally { await observer.close(); }
}
