import { existsSync, lstatSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { assertOwnedDirectory, requestJson, removeOwnedDirectory, runBounded, runOwnedCommand, spawnOwnedChild, terminateOwnedChild } from "./bounded-io.mjs";
import { z } from "zod";

const builtInChromeCandidates = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];
const configuredChromeCandidates = () => process.env.ENCLAVIS_CONNECT_CHROME_OBSERVER_PATH
  ? [process.env.ENCLAVIS_CONNECT_CHROME_OBSERVER_PATH]
  : builtInChromeCandidates;
const browserName = (executable) => executable.includes("Brave") ? "Brave" : "Chrome";
const startupFailure = (reason, executable, child) => Object.assign(new Error("Chrome observer startup failed"), {
  code: reason,
  browser: browserName(executable),
  browserExitCode: Number.isSafeInteger(child?.exitCode) && child.exitCode >= 0 ? child.exitCode : undefined,
  childSignal: ["SIGINT", "SIGTERM", "SIGKILL"].includes(child?.signalCode) ? child.signalCode : child?.signalCode ? "other" : "none",
});
const boundedText = (limit) => {
  let value = "";
  return { append: (chunk) => { value += String(chunk); if (value.length > limit) value = value.slice(-limit); }, text: () => value };
};

const getJson = (port, path, signal) => requestJson({ port, path, timeoutMs: 2_000, signal });
const textSchema = z.string();
const textValue = (value) => textSchema.safeParse(value).data;
export const isProductStatusRequest = (url, postData) => {
  if (typeof url !== "string" || !url.endsWith("/v1/ui/action") || typeof postData !== "string") return false;
  try {
    const request = JSON.parse(postData);
    return request?.schema === "connect.control.v1" && request?.actionId === "product.status" && request?.operation === "query" && request?.input && typeof request.input === "object" && !Array.isArray(request.input) && Object.keys(request.input).length === 0;
  } catch { return false; }
};
export const isProductLifecycleRequest = (url, postData) => {
  if (typeof url !== "string" || !url.endsWith("/v1/ui/action") || typeof postData !== "string") return false;
  try {
    const request = JSON.parse(postData);
    return request?.schema === "connect.control.v1" && request?.actionId === "product.lifecycle" && request?.operation === "commit" && request?.input && typeof request.input === "object" && !Array.isArray(request.input) && ["stop", "uninstall-preserve", "uninstall-remove"].includes(request.input.action) && Object.keys(request.input).length === 1;
  } catch { return false; }
};

export class CdpConnection {
  #socket;
  #nextId = 1;
  #pending = new Map();
  #events = new Map();
  #closed = false;
  #requestTimeoutMs;
  #WebSocket;

  constructor(url, { requestTimeoutMs = 5_000, connectTimeoutMs = 5_000, WebSocketClass = globalThis.WebSocket, signal } = {}) {
    this.url = url;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#WebSocket = WebSocketClass;
    this.connectTimeoutMs = connectTimeoutMs;
    this.signal = signal;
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
    }), { signal: this.signal, onTimeout: (timeout) => this.#fail(timeout) });
    socket.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.id !== undefined) {
          const pending = this.#pending.get(message.id);
          if (!pending) return;
          this.#pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error("CDP request failed")); else pending.resolve(message.result);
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
    if (this.#pending.size >= 256) return Promise.reject(new Error("CDP pending request limit reached"));
    const id = this.#nextId++;
    const operation = new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject });
      try { this.#socket.send(JSON.stringify({ id, method, params })); } catch (error) { this.#pending.delete(id); reject(new Error(`CDP ${method} could not send`, { cause: error })); }
    });
    return runBounded(`CDP method ${method}`, timeoutMs, () => operation, { signal: this.signal, onTimeout: (timeout) => this.#fail(timeout) });
  }

  async evaluate(expression, awaitPromise = true) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error("Chrome page evaluation failed");
    return result.result?.value;
  }

  close() { this.#fail(new Error("Chrome DevTools Protocol observer closed")); }
}

const waitWithSignal = (milliseconds, signal) => {
  if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, milliseconds));
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (settle, value) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); settle(value); };
    const onAbort = () => finish(reject, new Error("Chrome observer startup cancelled", { cause: signal.reason }));
    timer = setTimeout(() => finish(resolve), milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
};
const waitFor = async (predicate, timeoutMs, intervalMs = 100, signal) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  let lastError;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Chrome observer startup cancelled", { cause: signal.reason });
    try { last = await predicate(); if (last) return last; } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("BROWSER_OBSERVER_STARTUP_")) throw error;
      lastError = error;
    }
    await waitWithSignal(intervalMs, signal);
  }
  throw new Error("Chrome observer timed out", { cause: lastError });
};

const ownedChildStartIdentity = async (pid) => {
  let output;
  try {
    output = await runOwnedCommand("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeoutMs: 2_000, label: "Chrome observer start identity" });
  } catch (error) {
    // macOS ps exits 1 when the inspected PID has already terminated.
    if (error?.status === 1) return undefined;
    throw error;
  }
  const identity = output.trim();
  return identity || undefined;
};

export const launchChromeObserver = async ({ headless = true, scope, candidates = configuredChromeCandidates() } = {}) => {
  const available = candidates.filter((candidate) => existsSync(candidate));
  const executable = available[0];
  if (!executable) throw startupFailure("BROWSER_OBSERVER_UNAVAILABLE", candidates[0] ?? "Chrome", undefined);
  const profile = assertOwnedDirectory(mkdtempSync(join(tmpdir(), "enclavis-connect-cdp-profile-")), "enclavis-connect-cdp-profile-");
  const child = spawnOwnedChild(executable, [ ...(headless ? ["--headless=new"] : []), "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: userInfo().homedir }, label: "Chrome observer" });
  let startupIdentity;
  let startupClosed = false;
  let startupClosePromise;
  let startupCleanupEscalated = false;
  const startupLease = {
    child,
    profile,
    close: () => startupClosePromise ??= (async () => {
      if (startupClosed) return;
      const identity = startupIdentity ?? await ownedChildStartIdentity(child.pid);
      if (startupIdentity !== undefined && identity !== startupIdentity) {
        throw new Error("Chrome observer process identity changed before cleanup");
      }
      const settlement = await terminateOwnedChild(child, { label: "Chrome observer", gracefulMs: 1_000, hardMs: 1_000 });
      startupCleanupEscalated = settlement?.escalated === true;
      if (await ownedChildStartIdentity(child.pid) !== undefined) throw new Error("Chrome observer process remained after cleanup");
      removeOwnedDirectory(profile, "enclavis-connect-cdp-profile-");
      startupClosed = true;
    })(),
  };
  const startupRegistration = scope?.register("Chrome observer startup", () => startupLease.close());
  if (startupRegistration?.cancelled) { await startupRegistration.settled; throw new Error("Chrome observer startup cancelled", { cause: scope.signal.reason }); }
  const stderr = boundedText(64 * 1024);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr.append(chunk); });
  let cdp;
  let startIdentity;
  try {
    const activePortPath = join(profile, "DevToolsActivePort");
    const port = await waitFor(() => {
      if (child.exitCode !== null || child.signalCode !== null) throw startupFailure("BROWSER_OBSERVER_STARTUP_EXIT", executable, child);
      const portStat = lstatSync(activePortPath, { throwIfNoEntry: false });
      if (portStat === undefined) return undefined;
      if (!portStat.isFile() || portStat.isSymbolicLink() || portStat.size < 1 || portStat.size > 512) throw startupFailure("BROWSER_OBSERVER_STARTUP_ERROR", executable, child);
      const lines = readFileSync(activePortPath, "utf8").trim().split(/\r?\n/);
      const parsedPort = Number(lines[0]);
      if (!Number.isSafeInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535 || !/^\/devtools\/browser\/[0-9a-f-]{36}$/i.test(lines[1] ?? "")) throw startupFailure("BROWSER_OBSERVER_STARTUP_ERROR", executable, child);
      return parsedPort;
    }, 10_000, 100, scope?.signal);
    const targets = await waitFor(() => getJson(port, "/json/list", scope?.signal).then((items) => {
      if (!Array.isArray(items)) return undefined;
      return items.find((item) => {
        if (item?.type !== "page" || typeof item.webSocketDebuggerUrl !== "string") return false;
        try { const endpoint = new URL(item.webSocketDebuggerUrl); return endpoint.protocol === "ws:" && endpoint.hostname === "127.0.0.1" && endpoint.port === String(port); }
        catch { return false; }
      });
    }), 5_000, 100, scope?.signal);
    cdp = await new CdpConnection(targets.webSocketDebuggerUrl, { signal: scope?.signal }).connect();
    startIdentity = await ownedChildStartIdentity(child.pid);
    if (!startIdentity) throw new Error("Chrome observer start identity was empty");
    startupIdentity = startIdentity;
    await cdp.send("Page.enable");
    await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true });
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  } catch (error) {
    cdp?.close();
    const failure = typeof error?.code === "string" && error.code.startsWith("BROWSER_OBSERVER_STARTUP_")
      ? error
      : startupFailure(error?.message === "Chrome observer timed out" ? "BROWSER_OBSERVER_STARTUP_TIMEOUT" : "BROWSER_OBSERVER_STARTUP_ERROR", executable, child);
    try { await startupLease.close(); } catch { throw startupFailure("BROWSER_OBSERVER_STARTUP_ERROR", executable, child); }
    failure.cleanupEscalationCount = startupCleanupEscalated ? 1 : 0;
    const remaining = available.slice(1);
    if (process.env.ENCLAVIS_CONNECT_CHROME_OBSERVER_PATH === undefined && remaining.length > 0) return launchChromeObserver({ headless, scope, candidates: remaining });
    throw failure;
  }
  const lifecycleEvents = [];
  const targetDetachments = [];
  const rememberLifecycle = (value) => { if (lifecycleEvents.length < 256) lifecycleEvents.push(value); };
  const rememberDetachment = (value) => { if (targetDetachments.length < 128) targetDetachments.push(value); };
  const requestTrace = { status: 0, inFlight: 0, maxInFlight: 0, completedRequestCount: 0, completedGeneration: 0 };
  const statusResponses = [];
  const lifecycleResponses = [];
  const rememberStatusResponse = (value) => { if (statusResponses.length < 256) statusResponses.push(value); };
  const statusRequestIds = new Map();
  let nextGeneration = 0;
  const completeStatusResponse = (response) => {
    requestTrace.completedRequestCount += 1;
    requestTrace.completedGeneration = Math.max(requestTrace.completedGeneration, response.generation);
  };
  cdp.on("Page.lifecycleEvent", (event) => { try { rememberLifecycle({ name: event.name, timestamp: event.timestamp }); } catch {} });
  cdp.on("Target.detachedFromTarget", (event) => { try { rememberDetachment({ sessionId: event.sessionId, targetId: event.targetId }); } catch {} });
  cdp.on("Network.requestWillBeSent", (event) => {
    try {
      const url = textValue(event.request?.url);
      const postData = textValue(event.request?.postData);
      const requestId = textValue(event.requestId);
      if (!isProductStatusRequest(url, postData) || requestId === undefined) return;
      const response = { requestId, generation: ++nextGeneration, outcome: undefined, httpStatus: undefined, body: undefined, probeError: undefined };
      if (statusRequestIds.size >= 256) return;
      statusRequestIds.set(requestId, response);
      rememberStatusResponse(response);
      requestTrace.status += 1;
      requestTrace.inFlight += 1;
      requestTrace.maxInFlight = Math.max(requestTrace.maxInFlight, requestTrace.inFlight);
    } catch {}
  });
  cdp.on("Network.requestWillBeSent", (event) => {
    try {
      const url = textValue(event.request?.url);
      const postData = textValue(event.request?.postData);
      const requestId = textValue(event.requestId);
      if (!isProductLifecycleRequest(url, postData) || requestId === undefined || lifecycleResponses.length >= 32) return;
      lifecycleResponses.push({ requestId, action: JSON.parse(postData).input.action, outcome: undefined, httpStatus: undefined });
    } catch {}
  });
  cdp.on("Network.responseReceived", (event) => {
    try {
      const response = statusRequestIds.get(event.requestId) ?? lifecycleResponses.find((entry) => entry.requestId === event.requestId);
      if (response && Number.isSafeInteger(event.response?.status)) response.httpStatus = event.response.status;
    } catch {}
  });
  cdp.on("Network.loadingFinished", async (event) => {
    let response;
    try {
      response = statusRequestIds.get(event.requestId);
      if (!response) return;
      statusRequestIds.delete(event.requestId);
      requestTrace.inFlight -= 1;
      response.outcome = "finished";
      if (response.httpStatus !== 200) throw new Error(`HTTP status ${response.httpStatus ?? "missing"}`);
      const body = await cdp.send("Network.getResponseBody", { requestId: event.requestId });
      const rawBody = textValue(body?.body);
      if (rawBody === undefined || rawBody.length > 128 * 1024) throw new Error("CDP status body exceeded its limit");
      response.body = JSON.parse(rawBody);
    } catch {
      if (!response) return;
      response.probeError = "CDP_STATUS_PROBE_FAILED";
      response.outcome = "finished";
      completeStatusResponse(response);
      return;
    }
    completeStatusResponse(response);
  });
  cdp.on("Network.loadingFailed", (event) => {
    try {
      const response = statusRequestIds.get(event.requestId);
      if (!response) return;
      statusRequestIds.delete(event.requestId);
      requestTrace.inFlight -= 1;
      response.outcome = "failed";
      response.probeError = "CDP_STATUS_REQUEST_FAILED";
      response.failure = { error_text: textValue(event.errorText) ?? "unknown", canceled: event.canceled === true, ...(textValue(event.blockedReason) === undefined ? {} : { blocked_reason: textValue(event.blockedReason) }) };
      completeStatusResponse(response);
    } catch {}
  });
  cdp.on("Network.loadingFinished", (event) => {
    try { const response = lifecycleResponses.find((entry) => entry.requestId === event.requestId); if (response) response.outcome = "finished"; } catch {}
  });
  cdp.on("Network.loadingFailed", (event) => {
    try { const response = lifecycleResponses.find((entry) => entry.requestId === event.requestId); if (response) response.outcome = "failed"; } catch {}
  });
  cdp.on("Page.javascriptDialogOpening", () => { void cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined); });
  let closePromise;
  const close = () => closePromise ??= (async () => {
    const identity = await ownedChildStartIdentity(child.pid);
    if (identity !== startIdentity) throw new Error("Chrome observer process identity changed before cleanup");
    cdp.close();
    await terminateOwnedChild(child, { label: "Chrome observer", gracefulMs: 2_000, hardMs: 2_000 });
    if (await ownedChildStartIdentity(child.pid) !== undefined) throw new Error("Chrome observer process remained after cleanup");
    removeOwnedDirectory(profile, "enclavis-connect-cdp-profile-");
  })();
  if (startupRegistration?.active) startupRegistration.replace(() => close());
  else if (scope?.signal.aborted) throw new Error("Chrome observer startup cancelled", { cause: scope.signal.reason });
  const observer = { browser: browserName(executable), profile, child, start_identity: startIdentity, isolated_profile: true, owned_child: true, cdp, lifecycleEvents, targetDetachments, requestTrace, statusResponses, lifecycleResponses, close };
  return observer;
};

export const navigateAndObserve = async (observer, url, expectedText = [], scope) => {
  const previousDocumentTimeOrigin = await observer.cdp.evaluate("performance.timeOrigin");
  const navigation = await observer.cdp.send("Page.navigate", { url });
  if (textValue(navigation?.errorText) !== undefined) throw new Error("Chrome observer navigation failed");
  // Chromium treats a new one-time ticket in the fragment as a same-document
  // navigation when the observer is already at this origin and path. Reload
  // that URL so the application starts again and redeems the new ticket.
  if (textValue(navigation?.loaderId) === undefined) {
    await waitFor(() => observer.cdp.evaluate("location.href").then((current) => current === url ? true : undefined), 2_000, 25, scope?.signal);
    await observer.cdp.send("Page.reload");
  }
  const observation = await waitFor(() => observer.cdp.evaluate(`(() => { const dot = document.querySelector(".dot"); const indicator = dot?.dataset.indicatorState ?? ""; const indicatorColor = dot ? getComputedStyle(dot).backgroundColor : ""; return JSON.stringify({url:location.href,ready:document.readyState,document_time_origin:performance.timeOrigin,session_ready:Boolean(sessionStorage.getItem("enclavis-connect-session")),startup_ready:document.querySelector("#startup-error")?.hidden !== false,text:document.body?.innerText ?? "",projection:{daemon:document.querySelector("#daemon-status")?.textContent ?? "",indicator,indicator_color:indicatorColor,connections:document.querySelector("#connections")?.textContent ?? "",catalogue:document.querySelector("#catalogue")?.textContent ?? "",agents:document.querySelector("#agents")?.textContent ?? "",transport:document.querySelector("#transport")?.textContent ?? ""}}); })()`).then((value) => { const parsed = JSON.parse(value); return parsed.ready === "complete" && parsed.document_time_origin !== previousDocumentTimeOrigin && parsed.session_ready === true && parsed.startup_ready === true && expectedText.every((text) => parsed.text.includes(text)) ? { ...parsed, statusRequests: observer.requestTrace.status } : undefined; }), 20_000, 100, scope?.signal);
  return observation;
};

/**
 * Choose a Desktop home action and wait for the resulting public panel.
 *
 * Browser tickets deliberately open the neutral home view.  Live runners must
 * therefore use the same visible navigation as an owner before interacting
 * with a panel-specific form.
 */
export const selectPublicPanel = async (observer, { href, expectedText = [], scope } = {}) => {
  if (typeof href !== "string" || !href.startsWith("#")) throw new Error("Desktop panel selection requires a home-action hash");
  try {
    await waitFor(() => observer.cdp.evaluate(`Boolean(sessionStorage.getItem("enclavis-connect-session")) && document.querySelector("#startup-error")?.hidden !== false`).then((ready) => ready === true ? ready : undefined), 20_000, 100, scope?.signal);
    const previousDocumentTimeOrigin = await observer.cdp.evaluate("performance.timeOrigin");
    const clicked = await observer.cdp.evaluate(`(() => {
      const action = [...document.querySelectorAll("a.home-action")].find((candidate) => candidate.getAttribute("href") === ${JSON.stringify(href)});
      if (!action) return false;
      action.click();
      return true;
    })()`);
    if (clicked !== true) throw new Error(`Desktop home action ${href} was unavailable`);
    return await waitFor(() => observer.cdp.evaluate(`JSON.stringify({ ready: document.readyState, documentTimeOrigin: performance.timeOrigin, panel: document.querySelector("#dynamic-panels")?.innerText ?? "" })`).then((value) => {
      const observation = JSON.parse(value);
      return observation.ready === "complete" && observation.documentTimeOrigin !== previousDocumentTimeOrigin && expectedText.every((expected) => observation.panel.includes(expected)) ? observation.panel : undefined;
    }), 20_000, 100, scope?.signal);
  } catch (error) {
    const diagnostic = await observer.cdp.evaluate(`JSON.stringify({ title: document.title, panel: document.querySelector("#dynamic-panels")?.innerText?.slice(0, 256) ?? "", startup: document.querySelector("#startup-error")?.textContent?.slice(0, 256) ?? "", transport: document.querySelector("#transport")?.textContent?.slice(0, 128) ?? "", actions: [...document.querySelectorAll("a.home-action")].map((action) => action.getAttribute("href")) })`).catch(() => undefined);
    throw new Error(`Desktop home action ${href} did not render its panel${typeof diagnostic === "string" ? `: ${diagnostic}` : ""}`, { cause: error });
  }
};

export const clickUi = async (observer, id) => {
  const before = observer.lifecycleResponses?.length ?? 0;
  const clicked = await observer.cdp.evaluate(`Boolean(document.getElementById(${JSON.stringify(id)})) && (document.getElementById(${JSON.stringify(id)}).click(), true)`);
  if (clicked !== true) throw new Error(`public UI action ${id} was unavailable`);
  const response = await waitFor(() => {
    const candidate = observer.lifecycleResponses?.slice(before).find((entry) => entry.outcome !== undefined);
    if (!candidate) return undefined;
    if (candidate.outcome !== "finished" || candidate.httpStatus !== 202) throw new Error(`public UI action ${id} was not accepted: ${JSON.stringify(candidate)}`);
    return candidate;
  }, 5_000);
  return response;
};
export const readPublicStatus = async (observer, { afterGeneration = 0, afterCompletedRequestCount = 0 } = {}) => {
  const response = await waitFor(() => {
    const later = observer.statusResponses.filter((entry) => entry.generation > afterGeneration);
    if (afterGeneration > 0 && later.length > 1) throw new Error(`status refresh overlapped acceptance window: ${later.length} later requests`);
    const candidate = afterGeneration > 0 ? later[0] : observer.statusResponses.at(-1);
    if (!candidate || candidate.outcome === undefined) return undefined;
    if (candidate.outcome !== "finished") throw new Error(`status request generation ${candidate.generation} terminated with ${candidate.outcome}: ${JSON.stringify(candidate.failure ?? null)}`);
    if (candidate.probeError) throw new Error(`status request generation ${candidate.generation} probe failed: ${candidate.probeError}`);
    if (candidate.body === undefined) return undefined;
    if (observer.requestTrace.inFlight !== 0) return undefined;
    if (afterGeneration > 0 && observer.requestTrace.completedRequestCount !== afterCompletedRequestCount + 1) throw new Error("status refresh completion count did not advance by exactly one");
    return candidate;
  }, 2_000);
  observer.lastStatusRead = { generation: response.generation, completedRequestCount: observer.requestTrace.completedRequestCount };
  return response.body;
};
export const observeUi = async (observer) => observer.cdp.evaluate(`(() => { const dot = document.querySelector(".dot"); return JSON.stringify({url:location.href,visibility:document.visibilityState,active:document.hasFocus(),text:document.body?.innerText ?? "",projection:{daemon:document.querySelector("#daemon-status")?.textContent ?? "",indicator:dot?.dataset.indicatorState ?? "",indicator_color:dot ? getComputedStyle(dot).backgroundColor : "",connections:document.querySelector("#connections")?.textContent ?? "",catalogue:document.querySelector("#catalogue")?.textContent ?? "",agents:document.querySelector("#agents")?.textContent ?? "",transport:document.querySelector("#transport")?.textContent ?? ""}}); })()`).then((value) => ({ ...JSON.parse(value), statusRequests: observer.requestTrace.status }));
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
