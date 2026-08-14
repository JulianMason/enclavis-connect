const status = document.querySelector("#daemon-status");
const transport = document.querySelector("#transport");

const render = (value) => {
  status.textContent = value.product.daemon.status === "healthy" ? "connectd is healthy" : "connectd is unavailable";
  transport.textContent = `${value.product.daemon.socketTransport} · database owner ${value.database.owner}`;
  document.querySelector("#connections").textContent = `${value.product.connections.models.length} models · ${value.product.connections.toolSources.length} tool sources`;
  document.querySelector("#catalogue").textContent = `${value.product.catalogue.models.length} models · ${value.product.catalogue.tools.length} tools`;
  document.querySelector("#agents").textContent = `${value.product.agentAccess.agents.length} attached agents`;
};

const invoke = window.__TAURI__?.core?.invoke;
const refresh = async () => {
  if (!invoke) return;
  try { render(await invoke("connect_status")); }
  catch { status.textContent = "connectd is unavailable"; transport.textContent = "Waiting for the packaged daemon"; }
};
const runUninstall = async (removeState) => {
  if (removeState && !window.confirm("Remove Connect and its local state? This cannot be undone.")) return;
  const button = document.querySelector(removeState ? "#uninstall-remove" : "#uninstall-preserve");
  button.disabled = true;
  status.textContent = removeState ? "Removing Connect state…" : "Stopping Connect…";
  try {
    await invoke("connect_uninstall", { removeState });
    status.textContent = removeState ? "Connect removed; local state deleted" : "Connect stopped; local state preserved";
    transport.textContent = "The packaged daemon is no longer running";
  } catch (error) { status.textContent = `Connect action failed: ${error}`; }
  finally { button.disabled = false; }
};
if (invoke) {
  void refresh();
  setInterval(() => void refresh(), 1_000);
  document.querySelector("#uninstall-preserve").addEventListener("click", () => void runUninstall(false));
  document.querySelector("#uninstall-remove").addEventListener("click", () => void runUninstall(true));
} else {
  status.textContent = "Desktop shell ready";
  transport.textContent = "Open the packaged shell to read connectd status";
  document.querySelector("#connections").textContent = "Awaiting packaged daemon";
  document.querySelector("#catalogue").textContent = "Awaiting packaged daemon";
  document.querySelector("#agents").textContent = "Awaiting packaged daemon";
}
