const status = document.querySelector("#daemon-status");
const transport = document.querySelector("#transport");

const render = (value) => {
  status.textContent = value.product.daemon.status === "healthy" ? "connectd is healthy" : "connectd is unavailable";
  transport.textContent = `${value.product.daemon.socketTransport} · database owner ${value.database.owner}`;
  document.querySelector("#connections").textContent = `${value.product.connections.models.length} models · ${value.product.connections.toolSources.length} tool sources`;
  document.querySelector("#catalogue").textContent = `${value.product.catalogue.models.length} models · ${value.product.catalogue.tools.length} tools`;
  document.querySelector("#agents").textContent = `${value.product.agentAccess.agents.length} attached agents`;
};

if (window.__TAURI__?.core?.invoke) {
  window.__TAURI__.core.invoke("connect_status").then(render).catch(() => { status.textContent = "connectd is unavailable"; });
  document.querySelector("#uninstall-preserve").addEventListener("click", () => window.__TAURI__.core.invoke("connect_uninstall", { removeState: false }));
  document.querySelector("#uninstall-remove").addEventListener("click", () => window.__TAURI__.core.invoke("connect_uninstall", { removeState: true }));
} else {
  status.textContent = "Desktop shell ready";
  transport.textContent = "Open the packaged shell to read connectd status";
  document.querySelector("#connections").textContent = "Awaiting packaged daemon";
  document.querySelector("#catalogue").textContent = "Awaiting packaged daemon";
  document.querySelector("#agents").textContent = "Awaiting packaged daemon";
}
