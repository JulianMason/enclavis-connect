export const render = (value, failureMessage) => {
  const healthy = !failureMessage && value?.product.daemon.status === "healthy";
  const projection = {
    status: failureMessage ?? (healthy ? "connectd is healthy" : "connectd is unavailable"),
    indicator: healthy ? "healthy" : "unavailable",
  };
  const dot = document.querySelector(".dot");
  if (dot?.dataset.indicatorState !== projection.indicator) dot.dataset.indicatorState = projection.indicator;
  const details = value ? {
    "#transport": `${value.product.daemon.socketTransport} · database owner ${value.database.owner}`,
    "#connections": `${value.product.connections.models.length} models · ${value.product.connections.toolSources.length} tool sources`,
    "#catalogue": `${value.product.catalogue.models.length} models · ${value.product.catalogue.tools.length} tools`,
    "#agents": `${value.product.agentAccess.agents.length} attached agents`,
  } : {};
  for (const [selector, text] of Object.entries({ "#daemon-status": projection.status, ...details })) {
    const node = document.querySelector(selector);
    if (node.textContent !== text) node.textContent = text;
  }
  return projection;
};
