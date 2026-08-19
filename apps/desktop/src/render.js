const count = (total, one, many) => `${total} ${total === 1 ? one : many}`;

/**
 * One line for each agent Connect knows how to attach.
 *
 * The state is what is true of that agent now, and the button offers the one
 * change that is available from it. The rows are rebuilt only when what they say
 * changes, so a button the owner is reaching for does not move under their hand
 * on every refresh.
 */
const agentRows = (agents, unavailable) => {
  const list = document.querySelector("#agent-list");
  if (!list) return;
  const signature = unavailable ? "unavailable" : agents.map((agent) => `${agent.agentId}\u0000${agent.displayName}\u0000${agent.installed}\u0000${agent.attached}`).join("\u0001");
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  const line = (text) => { const item = document.createElement("li"); item.textContent = text; return item; };
  if (unavailable) { list.replaceChildren(line("Unavailable while connectd is stopped")); return; }
  if (agents.length === 0) { list.replaceChildren(line("No agents Connect knows about are installed on this machine.")); return; }
  list.replaceChildren(...agents.map((agent) => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.className = "agent-name";
    name.textContent = agent.displayName;
    const state = document.createElement("span");
    state.className = "agent-state";
    state.textContent = agent.attached ? (agent.installed ? "Connected" : "Connected, but its program is gone from this machine") : agent.installed ? "Found on this machine" : "Not found on this machine";
    item.append(name, state);
    // An agent the owner connected keeps its button even if its own program is
    // later moved or removed. Disconnecting only puts that agent's settings
    // back, and leaving the owner attached with no way to undo it would be the
    // one state this surface must never reach.
    if (agent.installed || agent.attached) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.agentId = agent.agentId;
      button.dataset.agentName = agent.displayName;
      button.dataset.agentAction = agent.attached ? "detach" : "attach";
      if (!agent.attached) button.className = "primary";
      button.textContent = agent.attached ? "Disconnect" : "Connect";
      item.append(button);
    }
    return item;
  }));
};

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
  agentRows(agents, value === undefined);
  for (const [selector, text] of Object.entries({ "#daemon-status": projection.status, ...details })) {
    const node = document.querySelector(selector);
    if (node.textContent !== text) node.textContent = text;
  }
  return projection;
};
