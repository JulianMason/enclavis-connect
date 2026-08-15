import { createVisibleRefreshController } from "./refresh-controller.js";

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
const render = (value) => {
  status.textContent = value.product.daemon.status === "healthy" ? "connectd is healthy" : "connectd is unavailable";
  transport.textContent = `${value.product.daemon.socketTransport} · database owner ${value.database.owner}`;
  document.querySelector("#connections").textContent = `${value.product.connections.models.length} models · ${value.product.connections.toolSources.length} tool sources`;
  document.querySelector("#catalogue").textContent = `${value.product.catalogue.models.length} models · ${value.product.catalogue.tools.length} tools`;
  document.querySelector("#agents").textContent = `${value.product.agentAccess.agents.length} attached agents`;
};
const refresh = async () => {
  try {
    render(await host.status());
    refreshCount += 1;
    const title = `Enclavis Connect · refresh ${refreshCount}`;
    transport.textContent += ` · refresh ${refreshCount}`;
    document.title = title;
    if (invoke) void invoke("set_window_title", { title });
    return true;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "connectd is unavailable";
    transport.textContent = "Waiting for the one local owner";
    if (invoke) void invoke("set_window_title", { title: document.title || "Enclavis Connect · unavailable" });
    return false;
  }
};
const action = async (name, message, confirmation) => {
  if (confirmation && !window.confirm(confirmation)) return;
  status.textContent = message;
  try { await host.lifecycle(name); transport.textContent = "Lifecycle action accepted; daemon is settling"; }
  catch (error) { status.textContent = `Connect action failed: ${error instanceof Error ? error.message : error}`; }
};
document.querySelector("#stop").addEventListener("click", () => void action("stop", "Stopping Connect…"));
document.querySelector("#uninstall-preserve").addEventListener("click", () => void action("uninstall-preserve", "Removing the app; preserving local state…"));
document.querySelector("#uninstall-remove").addEventListener("click", () => void action("uninstall-remove", "Removing Connect and local state…", "Remove Connect and its local state? This cannot be undone."));
const refreshController = createVisibleRefreshController({
  refresh,
  isActive: () => document.visibilityState === "visible" && document.hasFocus(),
});
document.addEventListener("visibilitychange", () => refreshController.handleVisibilityChange());
window.addEventListener("focus", () => refreshController.handleFocus());
window.addEventListener("blur", () => refreshController.handleBlur());
refreshController.start();
