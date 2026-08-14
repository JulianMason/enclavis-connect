import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";

const chromeCandidates = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];

const getJson = (port, path) => new Promise((resolve, reject) => {
  const req = request({ hostname: "127.0.0.1", port, path }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => { body += chunk; });
    response.on("end", () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
  });
  req.on("error", reject);
  req.end();
});

class CdpConnection {
  #socket;
  #nextId = 1;
  #pending = new Map();
  #events = new Map();

  constructor(url) { this.url = url; }

  async connect() {
    const socket = new WebSocket(this.url);
    this.#socket = socket;
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Chrome DevTools Protocol WebSocket failed")), { once: true });
    });
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result);
      } else this.#events.get(message.method)?.forEach((listener) => listener(message.params));
    });
    return this;
  }

  on(method, listener) {
    const listeners = this.#events.get(method) ?? [];
    listeners.push(listener);
    this.#events.set(method, listeners);
  }

  send(method, params = {}) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, awaitPromise = true) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "Chrome page evaluation failed");
    return result.result?.value;
  }

  close() { try { this.#socket.close(); } catch {} }
}

const waitFor = async (predicate, timeoutMs, intervalMs = 100) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await predicate(); if (last) return last; } catch {}
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Chrome observer timed out: ${String(last).slice(0, 500)}`);
};

export const launchChromeObserver = async () => {
  const executable = chromeCandidates.find((candidate) => existsSync(candidate));
  if (!executable) throw new Error("Chrome observer requires Google Chrome or Brave Browser in /Applications");
  const profile = mkdtempSync(join(tmpdir(), "enclavis-connect-cdp-profile-"));
  if (!profile.startsWith(join(tmpdir(), "enclavis-connect-cdp-profile-"))) throw new Error("refusing an unvalidated Chrome profile path");
  const child = spawn(executable, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const port = await waitFor(() => Number(stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1] ?? 0) || undefined, 10_000);
  const targets = await waitFor(() => getJson(port, "/json/list").then((items) => items.find((item) => item.type === "page" && item.webSocketDebuggerUrl)), 5_000);
  const cdp = await new CdpConnection(targets.webSocketDebuggerUrl).connect();
  await cdp.send("Page.enable");
  await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true });
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const lifecycleEvents = [];
  const requestTrace = { status: 0, inFlight: 0, maxInFlight: 0 };
  const statusRequestIds = new Set();
  cdp.on("Page.lifecycleEvent", (event) => lifecycleEvents.push({ name: event.name, timestamp: event.timestamp }));
  cdp.on("Network.requestWillBeSent", (event) => { if (event.request.url.endsWith("/v1/ui/status")) { statusRequestIds.add(event.requestId); requestTrace.status += 1; requestTrace.inFlight += 1; requestTrace.maxInFlight = Math.max(requestTrace.maxInFlight, requestTrace.inFlight); } });
  cdp.on("Network.loadingFinished", (event) => { if (statusRequestIds.delete(event.requestId)) requestTrace.inFlight = Math.max(0, requestTrace.inFlight - 1); });
  cdp.on("Network.loadingFailed", (event) => { if (statusRequestIds.delete(event.requestId)) requestTrace.inFlight = Math.max(0, requestTrace.inFlight - 1); });
  cdp.on("Page.javascriptDialogOpening", () => { void cdp.send("Page.handleJavaScriptDialog", { accept: true }); });
  const close = async () => {
    try { await cdp.send("Browser.close"); } catch { try { child.kill("SIGTERM"); } catch {} }
    if (child.exitCode === null) { try { child.kill("SIGTERM"); } catch {} await Promise.race([new Promise((resolve) => child.once("exit", resolve)), wait(2_000)]); }
    if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch {} await Promise.race([new Promise((resolve) => child.once("exit", resolve)), wait(2_000)]); }
    cdp.close();
    rmSync(profile, { recursive: true, force: true });
  };
  return { browser: executable.includes("Brave") ? "Brave" : "Chrome", profile, child, cdp, lifecycleEvents, requestTrace, close };
};

export const navigateAndObserve = async (observer, url, expectedText = []) => {
  await observer.cdp.send("Page.navigate", { url });
  const observation = await waitFor(() => observer.cdp.evaluate(`JSON.stringify({url:location.href,ready:document.readyState,text:document.body?.innerText ?? "",projection:{daemon:document.querySelector("#daemon-status")?.textContent ?? "",connections:document.querySelector("#connections")?.textContent ?? "",catalogue:document.querySelector("#catalogue")?.textContent ?? "",agents:document.querySelector("#agents")?.textContent ?? "",transport:document.querySelector("#transport")?.textContent ?? ""},statusRequests:performance.getEntriesByType("resource").filter((entry)=>entry.name.endsWith("/v1/ui/status")).length})`).then((value) => { const parsed = JSON.parse(value); return expectedText.every((text) => parsed.text.includes(text)) ? parsed : undefined; }), 20_000);
  return observation;
};

export const clickUi = async (observer, id) => observer.cdp.evaluate(`document.getElementById(${JSON.stringify(id)})?.click()`);
export const readPublicStatus = async (observer) => observer.cdp.evaluate(`fetch("/v1/ui/status", {method:"POST", headers:{Authorization:"Bearer "+sessionStorage.getItem("enclavis-connect-session")}}).then((response)=>response.json())`);
export const observeUi = async (observer) => observer.cdp.evaluate(`JSON.stringify({url:location.href,visibility:document.visibilityState,active:document.hasFocus(),text:document.body?.innerText ?? "",projection:{daemon:document.querySelector("#daemon-status")?.textContent ?? "",connections:document.querySelector("#connections")?.textContent ?? "",catalogue:document.querySelector("#catalogue")?.textContent ?? "",agents:document.querySelector("#agents")?.textContent ?? "",transport:document.querySelector("#transport")?.textContent ?? ""},statusRequests:performance.getEntriesByType("resource").filter((entry)=>entry.name.endsWith("/v1/ui/status")).length})`).then((value) => JSON.parse(value));
export const setHidden = async (observer) => observer.cdp.send("Page.setWebLifecycleState", { state: "frozen" });
export const setActive = async (observer) => observer.cdp.send("Page.setWebLifecycleState", { state: "active" });
export const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const observer = await launchChromeObserver();
  try {
    console.log(JSON.stringify(await navigateAndObserve(observer, process.argv[2], process.argv.slice(3))));
  } finally { await observer.close(); }
}
