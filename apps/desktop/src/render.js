const count = (total, one, many) => `${total} ${total === 1 ? one : many}`;

export const render = (value) => {
  const healthy = value?.product.daemon.status === "healthy";
  const projection = {
    status: healthy ? "connectd is healthy" : "connectd is unavailable",
    indicator: healthy ? "healthy" : "unavailable",
    indicator_color: healthy ? "rgb(136, 213, 167)" : "rgb(224, 122, 122)",
  };
  const dot = document.querySelector(".dot");
  if (dot?.dataset.indicatorState !== projection.indicator) dot.dataset.indicatorState = projection.indicator;
  // An agent Connect found on this machine is not an agent the owner attached,
  // and counting the two together would tell them they connected something
  // they never did.
  const agents = value?.product.agentAccess.agents ?? [];
  const attached = agents.filter((agent) => agent.attached).length;
  const details = value ? {
    "#transport": `${value.product.daemon.socketTransport} · database owner ${value.database.owner}`,
    "#connections": `${count(value.product.connections.models.length, "model", "models")} · ${count(value.product.connections.toolSources.length, "tool source", "tool sources")}`,
    "#catalogue": `${count(value.product.catalogue.models.length, "model", "models")} · ${count(value.product.catalogue.tools.length, "tool", "tools")}`,
    "#agents": `${count(attached, "attached agent", "attached agents")}`,
  } : {
    "#transport": "Waiting for the one local owner",
    "#connections": "Unavailable while connectd is stopped",
    "#catalogue": "Unavailable while connectd is stopped",
    "#agents": "Unavailable while connectd is stopped",
  };
  for (const [selector, text] of Object.entries({ "#daemon-status": projection.status, ...details })) {
    const node = document.querySelector(selector);
    if (node.textContent !== text) node.textContent = text;
  }
  return projection;
};
