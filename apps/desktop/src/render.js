const count = (total, one, many) => `${total} ${total === 1 ? one : many}`;

const line = (text) => { const item = document.createElement("li"); item.textContent = text; return item; };

/**
 * A list that is rebuilt only when what it says changes.
 *
 * A page that redraws every row on every refresh moves a button under the hand
 * of an owner reaching for it, so the same words leave the same nodes in place.
 */
const rows = (selector, signature, build) => {
  const list = document.querySelector(selector);
  if (!list || list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.replaceChildren(...build());
};

/**
 * One line for each model and tool source the owner connected.
 *
 * The owner can choose a discovered model for a multi-model source, or end the
 * source. Both actions are reviewed by the local owner before they take effect.
 */
const connectionRows = (models, toolSources, catalogueModels, unavailable) => {
  const entries = [
    ...models.map((model) => ({ connectionId: model.connectionId, label: model.label, kind: `Model · ${model.provider}`, modelKey: model.modelKey, choices: catalogueModels.filter((candidate) => candidate.address?.connectionId === model.connectionId) })),
    ...toolSources.map((source) => ({ connectionId: source.connectionId, label: source.label, kind: `Tool source · ${source.protocol}` })),
  ];
  // The signature is written as data, not as one joined string: a label the
  // owner typed cannot then run two rows together into the words of a third.
  const signature = unavailable ? "unavailable" : JSON.stringify(entries.map((entry) => [entry.connectionId, entry.label, entry.kind, entry.modelKey, entry.choices?.map((choice) => [choice.address.operationKey, choice.label])]));
  rows("#connection-list", signature, () => {
    if (unavailable) return [line("Unavailable while connectd is stopped")];
    if (entries.length === 0) return [line("Nothing is connected yet.")];
    return entries.map((entry) => {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.className = "row-name";
      name.textContent = entry.label;
      const state = document.createElement("span");
      state.className = "row-state";
      state.textContent = entry.kind;
      if (entry.choices?.length > 0) {
        const picker = document.createElement("select");
        picker.dataset.modelConnectionId = entry.connectionId;
        picker.append(Object.assign(document.createElement("option"), { value: "", textContent: "Choose a model" }));
        for (const choice of entry.choices) {
          const option = Object.assign(document.createElement("option"), { value: choice.address.operationKey, textContent: choice.label });
          option.selected = choice.address.operationKey === entry.modelKey;
          picker.append(option);
        }
        const choose = document.createElement("button");
        choose.type = "button";
        choose.dataset.modelSelect = "true";
        choose.dataset.connectionId = entry.connectionId;
        choose.dataset.connectionName = entry.label;
        choose.textContent = "Use model";
        item.append(picker, choose);
      }
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.connectionId = entry.connectionId;
      button.dataset.connectionName = entry.label;
      button.textContent = "Disconnect";
      item.append(name, state, button);
      return item;
    });
  });
};

/**
 * One line for each agent Connect knows how to attach.
 *
 * The state is what is true of that agent now.  An attached agent may be
 * repaired after the owner reviews the exact same kind of managed change, or
 * disconnected to restore its prior settings.
 */
const agentRows = (agents, unavailable) => {
  const signature = unavailable ? "unavailable" : JSON.stringify(agents.map((agent) => [agent.agentId, agent.displayName, agent.detecting, agent.installed, agent.acquisitionAvailable, agent.attached, agent.toolsAttached, agent.generation, agent.lastGeneration]));
  rows("#agent-list", signature, () => {
    if (unavailable) return [line("Unavailable while connectd is stopped")];
    if (agents.length === 0) return [line("No agents Connect knows about are installed on this machine.")];
    return agents.map((agent) => {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.className = "row-name";
      name.textContent = agent.displayName;
      const state = document.createElement("span");
      state.className = "row-state";
      state.textContent = agent.detecting ? "Checking this machine…" : agent.attached ? (agent.installed ? "Connected" : "Connected, but its program is gone from this machine") : agent.installed ? "Found on this machine" : "Not found on this machine";
      item.append(name, state);
      if (!agent.installed && agent.acquisitionAvailable === true) {
        const acquire = document.createElement("button");
        acquire.type = "button";
        acquire.dataset.agentId = agent.agentId;
        acquire.dataset.agentName = agent.displayName;
        acquire.dataset.agentAction = "acquire";
        acquire.className = "primary";
        acquire.textContent = `Install ${agent.displayName}`;
        item.append(acquire);
      }
      // An agent the owner connected keeps its button even if its own program is
      // later moved or removed. Disconnecting only puts that agent's settings
      // back, and leaving the owner attached with no way to undo it would be the
      // one state this surface must never reach.
      if (agent.installed || agent.attached) {
        if (agent.attached && agent.installed) {
          const repair = document.createElement("button");
          repair.type = "button";
          repair.dataset.agentId = agent.agentId;
          repair.dataset.agentName = agent.displayName;
          repair.dataset.agentAction = "repair";
          repair.textContent = "Repair";
          item.append(repair);
          if (agent.toolsAttached === false) {
            const upgrade = document.createElement("button");
            upgrade.type = "button";
            upgrade.dataset.agentId = agent.agentId;
            upgrade.dataset.agentName = agent.displayName;
            upgrade.dataset.agentAction = "attach";
            upgrade.dataset.agentUpgrade = "true";
            upgrade.textContent = "Add tools";
            item.append(upgrade);
          }
        }
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.agentId = agent.agentId;
        button.dataset.agentName = agent.displayName;
        button.dataset.agentAction = agent.attached ? "detach" : "attach_model";
        if (!agent.attached) button.className = "primary";
        button.textContent = agent.attached ? "Disconnect" : "Connect models";
        item.append(button);
        if (!agent.attached) {
          const withTools = document.createElement("button");
          withTools.type = "button";
          withTools.dataset.agentId = agent.agentId;
          withTools.dataset.agentName = agent.displayName;
          withTools.dataset.agentAction = "attach";
          withTools.textContent = "Connect models + tools";
          item.append(withTools);
        }
      }
      return item;
    });
  });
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
  const recipeSelect = document.querySelector("#package-recipe");
  if (recipeSelect) {
    recipeSelect.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "Choose an enabled Package recipe" }));
    for (const pkg of value?.product.packages?.packages ?? []) {
      if (pkg.lifecycleState !== "enabled") continue;
      for (const recipe of pkg.recipeRefs ?? []) {
        const option = Object.assign(document.createElement("option"), { value: JSON.stringify({ packageId: recipe.packageId, revision: recipe.revision, contributionId: recipe.contributionId }), textContent: `${recipe.label} · ${recipe.protocol}` });
        recipeSelect.append(option);
      }
    }
  }
  const recoverySelect = document.querySelector("#package-recovery-target");
  if (recoverySelect) {
    recoverySelect.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "No Package recovery needs attention" }));
    for (const pkg of value?.product.packages?.packages ?? []) {
      if (pkg.lifecycleState !== "recovery_required") continue;
      const target = { packageId: pkg.packageId, revision: pkg.revision };
      recoverySelect.append(Object.assign(document.createElement("option"), { value: JSON.stringify(target), textContent: `${pkg.label} revision ${pkg.revision} requires recovery` }));
    }
  }
  const attached = agents.filter((agent) => agent.attached).length;
  const details = value ? {
    "#transport": `${value.product.daemon.socketTransport} · database owner ${value.database.owner}`,
    "#connections": `${count(value.product.connections.models.length, "model", "models")} · ${count(value.product.connections.toolSources.length, "tool source", "tool sources")}`,
    "#catalogue": `${count(value.product.catalogue.modelCount, "model", "models")} · ${count(value.product.catalogue.toolCount, "tool", "tools")}`,
    "#agents": `${count(attached, "attached agent", "attached agents")}`,
  } : {
    "#transport": "Waiting for the one local owner",
    "#connections": "Unavailable while connectd is stopped",
    "#catalogue": "Unavailable while connectd is stopped",
    "#agents": "Unavailable while connectd is stopped",
  };
  connectionRows(value?.product.connections.models ?? [], value?.product.connections.toolSources ?? [], value?.product.catalogue.models ?? [], value === undefined);
  agentRows(agents, value === undefined);
  for (const [selector, text] of Object.entries({ "#daemon-status": projection.status, ...details })) {
    const node = document.querySelector(selector);
    if (node.textContent !== text) node.textContent = text;
  }
  return projection;
};
