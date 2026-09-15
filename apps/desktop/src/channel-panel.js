const failureText = (error) => error instanceof Error ? error.message : String(error);

/** Desktop remains a ProductControl client: it prepares and commits no binding itself. */
export const createChannelPanel = ({ host, reconcile }) => {
  const form = document.querySelector("#channel-form");
  const connection = document.querySelector("#channel-connection");
  const agent = document.querySelector("#channel-agent");
  const list = document.querySelector("#channel-list");
  const planBox = document.querySelector("#channel-plan");
  const changes = document.querySelector("#channel-plan-changes");
  const message = document.querySelector("#channel-message");
  let plan;
  const value = (id) => document.querySelector(id)?.value?.trim() ?? "";
  const render = (snapshot) => {
    if (!connection || !agent || !list) return;
    const sources = snapshot?.product?.connections?.toolSources ?? [];
    const agents = (snapshot?.product?.agentAccess?.agents ?? []).filter((entry) => entry.attached && entry.attachmentKind !== "external_mcp_client");
    const selectedConnection = connection.value;
    connection.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "Choose a connected transport" }), ...sources.map((source) => Object.assign(document.createElement("option"), { value: `${source.connectionId}:${source.generation}`, textContent: `${source.label} · generation ${source.generation}` })));
    if ([...connection.options].some((option) => option.value === selectedConnection)) connection.value = selectedConnection;
    const selectedAgent = agent.value;
    agent.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "Choose an attached agent" }), ...agents.map((entry) => Object.assign(document.createElement("option"), { value: entry.agentId, textContent: `${entry.displayName} · generation ${entry.generation}` })));
    if ([...agent.options].some((option) => option.value === selectedAgent)) agent.value = selectedAgent;
    const deliveries = snapshot?.product?.channels?.deliveries ?? [];
    list.replaceChildren(...(deliveries.length === 0 ? [Object.assign(document.createElement("li"), { textContent: "No message channels are configured." })] : deliveries.map((delivery) => {
      const row = document.createElement("li"); const quiet = delivery.routing?.quietHours?.status === "enabled" ? `quiet ${delivery.routing.quietHours.start}–${delivery.routing.quietHours.end} ${delivery.routing.quietHours.timeZone}` : "no quiet hours"; row.textContent = `${delivery.provider} · ${delivery.conversationId} → ${delivery.agentId} · @all ≤ ${delivery.routing?.allFanout?.limit ?? 1} · ${quiet} · ${delivery.status === "ready" ? "Ready" : `Needs attention (${delivery.recoveryState})`}`; return row;
    })));
  };
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const [connectionId, rawGeneration] = value("#channel-connection").split(":"); const connectionGeneration = Number(rawGeneration);
    const quietEnabled = document.querySelector("#channel-quiet-enabled")?.checked === true;
    const quietHours = quietEnabled ? { start: value("#channel-quiet-start"), end: value("#channel-quiet-end"), timeZone: value("#channel-quiet-time-zone") || Intl.DateTimeFormat().resolvedOptions().timeZone } : undefined;
    const command = { kind: "bind", provider: value("#channel-provider"), connectionId, connectionGeneration, accountId: value("#channel-account"), conversationId: value("#channel-conversation"), senderId: value("#channel-sender"), agentId: value("#channel-agent"), allFanoutLimit: Number(value("#channel-fanout-limit")), ...(quietHours === undefined ? {} : { quietHours }) };
    if (!connectionId || !Number.isSafeInteger(connectionGeneration)) { if (message) message.textContent = "Choose a connected transport first."; return; }
    if (message) message.textContent = "Reviewing channel binding…";
    void host.prepareChannel(command).then((result) => {
      if (result.status !== "ready") { if (message) message.textContent = `Connect cannot bind this channel: ${result.reason}.`; return; }
      plan = result; if (changes) changes.replaceChildren(...result.changes.map((change) => Object.assign(document.createElement("li"), { textContent: change }))); if (planBox) planBox.hidden = false; if (message) message.textContent = "Review the exact binding, then approve it.";
    }).catch((error) => { if (message) message.textContent = `Connect could not review this channel: ${failureText(error)}`; });
  });
  document.querySelector("#channel-cancel")?.addEventListener("click", () => { plan = undefined; if (planBox) planBox.hidden = true; if (message) message.textContent = "Channel binding cancelled."; });
  document.querySelector("#channel-approve")?.addEventListener("click", () => {
    if (!plan) return; const pending = plan; if (message) message.textContent = "Binding channel…";
    void host.applyChannel(pending.planId, pending.planDigest, "approve").then((result) => { plan = undefined; if (planBox) planBox.hidden = true; if (message) message.textContent = result.status === "applied" ? "Channel is configured. Connect will report any missing local permission or provider authority here." : `Connect could not bind this channel: ${result.reason}.`; reconcile(); }).catch((error) => { if (message) message.textContent = `Connect could not bind this channel: ${failureText(error)}`; });
  });
  return { render };
};
