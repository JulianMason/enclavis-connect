import { createVisibleRefreshController } from "./refresh-controller.js";
import { render } from "./render.js";

const invoke = window.__TAURI__?.core?.invoke;

const json = async (response) => {
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  return response.json();
};

const browserHost = async () => {
  let session = sessionStorage.getItem("enclavis-connect-session");
  const ticket = new URLSearchParams(window.location.hash.slice(1)).get("ticket");
  if (ticket) {
    // The one-use ticket is never retained in history or storage.
    history.replaceState(null, document.title, window.location.pathname);
    session = (await json(await fetch("/v1/ui/session", { method: "POST", headers: { Authorization: `Bearer ${ticket}` } }))).token;
    sessionStorage.setItem("enclavis-connect-session", session);
  }
  if (!session) throw new Error("This Connect browser session has expired. Run enclavis-connect again.");
  const call = async (path, options = {}) => {
    const response = await fetch(path, { ...options, headers: { ...(options.headers ?? {}), Authorization: `Bearer ${session}` } });
    if (response.status === 401) sessionStorage.removeItem("enclavis-connect-session");
    return json(response);
  };
  return { status: () => call("/v1/ui/status", { method: "POST" }), lifecycle: (action) => call("/v1/ui/lifecycle", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) }) };
};

const host = invoke
  ? { status: () => invoke("connect_status"), lifecycle: (action) => invoke("connect_lifecycle", { action }) }
  : await browserHost();
const status = document.querySelector("#daemon-status");
const transport = document.querySelector("#transport");
let refreshCount = 0;
const refresh = async () => {
  try {
    const value = await host.status();
    const projection = render(value);
    refreshCount += 1;
    if (document.title !== "Enclavis Connect") document.title = "Enclavis Connect";
    if (invoke) void invoke("set_window_title", { title: "Enclavis Connect", refreshCount, indicatorState: projection.indicator, renderedText: document.body.innerText, indicatorColor: projection.indicator_color, statusSnapshot: value });
    return true;
  } catch (error) {
    const projection = render();
    if (transport.textContent !== "Waiting for the one local owner") transport.textContent = "Waiting for the one local owner";
    if (document.title !== "Enclavis Connect") document.title = "Enclavis Connect";
    if (invoke) void invoke("set_window_title", { title: "Enclavis Connect", refreshCount, indicatorState: projection.indicator, renderedText: document.body.innerText, indicatorColor: projection.indicator_color });
    return false;
  }
};
const action = async (name, message, confirmation) => {
  if (confirmation && !window.confirm(confirmation)) return;
  status.textContent = message;
  try { await host.lifecycle(name); transport.textContent = "Lifecycle action accepted; daemon is settling"; refreshController.reconcile(); }
  catch (error) { status.textContent = `Connect action failed: ${error instanceof Error ? error.message : error}`; }
};
const refreshController = createVisibleRefreshController({
  refresh,
  isActive: () => document.visibilityState === "visible" && document.hasFocus(),
});
document.querySelector("#stop").addEventListener("click", () => void action("stop", "Stopping connectd…"));
document.querySelector("#uninstall-preserve").addEventListener("click", () => void action("uninstall-preserve", "Removing connectd; keeping local data…", "Remove connectd? The application itself stays in Applications and local data will be kept."));
document.querySelector("#uninstall-remove").addEventListener("click", () => void action("uninstall-remove", "Removing connectd and local data…", "Remove connectd and its local data? The application itself stays in Applications. This cannot be undone."));
document.addEventListener("visibilitychange", () => refreshController.handleVisibilityChange());
window.addEventListener("focus", () => refreshController.handleFocus());
window.addEventListener("blur", () => refreshController.handleBlur());
refreshController.start();
