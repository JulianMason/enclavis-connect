/** Temporary state for the reviewed agent attachment workflow. */
export const createAgentPanel = ({ host, failureText, rejectionText, reconcile }) => {
  const list = document.querySelector("#agent-list");
  const planBox = document.querySelector("#agent-plan");
  const changes = document.querySelector("#agent-plan-changes");
  const generation = document.querySelector("#agent-plan-generation");
  const message = document.querySelector("#agent-message");
  const approve = document.querySelector("#agent-approve");
  const cancel = document.querySelector("#agent-cancel");
  if (!list || !planBox || !changes || !message || !approve || !cancel) return () => undefined;
  let pending;
  let working;
  const clearPlan = () => { pending = undefined; planBox.hidden = true; if (generation) generation.textContent = ""; changes.replaceChildren(); };
  const reflect = () => {
    for (const button of list.querySelectorAll("button")) {
      const busy = working !== undefined && button.dataset.agentId === working.agentId;
      button.disabled = working !== undefined;
      button.textContent = busy ? working.label : button.dataset.agentAction === "detach" ? "Disconnect" : button.dataset.agentAction === "repair" ? "Repair" : button.dataset.agentAction === "install_agent" ? `Install ${button.dataset.agentName}` : button.dataset.agentAction === "attach_model" ? "Connect models" : button.dataset.agentUpgrade === "true" ? "Add tools" : "Connect models + tools";
    }
  };
  const decide = async (decision) => {
    if (!pending || working !== undefined) return;
    const { planId, planDigest, agentId, name, kind } = pending;
    approve.disabled = true; cancel.disabled = true;
    working = { agentId, label: decision === "approve" ? (kind === "detach" ? "Disconnecting…" : kind === "repair" ? "Repairing…" : kind === "install_agent" ? "Installing…" : "Connecting…") : "Cancelling…" };
    reflect();
    message.textContent = decision !== "approve" ? "Cancelling…" : kind === "detach" ? `Putting ${name}'s own settings back…` : kind === "repair" ? `Rechecking that ${name} can use your models and tools. Connect starts ${name} twice, so this can take a few minutes.` : kind === "install_agent" ? `Downloading, verifying, and checking that ${name} can use your models and tools. Connect starts ${name} twice, so this can take a few minutes.` : kind === "attach_model" ? `Checking that ${name} can use your model. Connect starts ${name} once, so this can take a few minutes.` : `Checking that ${name} can use your models and tools. Connect starts ${name} twice to do it, so this can take a few minutes.`;
    try {
      const result = await host.applyAgent(planId, planDigest, decision);
      clearPlan();
      if (result.planId !== planId || (result.status !== "rejected" && result.planDigest !== planDigest)) { message.textContent = "That answer was about a different change. Review this one again."; return; }
      if (result.status === "applied") message.textContent = result.verification?.mcpToolCanary === "not_configured" ? `${name} is connected to your model. Add tools later with an explicit upgrade.` : `${name} is connected. Start it with the Connect launcher so it can reach your models and tools.`;
      else if (result.status === "installed") message.textContent = `${name} is installed and verified. Connect can attach it when you are ready to connect models and tools.`;
      else if (result.status === "detached") message.textContent = result.settingsLeftBehind === true ? `${name} is disconnected. Connect could not take its own lines out, because the marks naming them are gone from your file. Settings shaped like Connect's, pointed at an address on this machine, are still in it. Connect cannot tell whether they reach this Connect. Check the file yourself.` : `${name} is disconnected. Its own settings were put back.`;
      else if (result.status === "rolled_back") {
        const failedCheck = result.reason === "mcp_canary_failed" ? "passed the model check but did not complete the tool check" : result.reason === "both_canaries_failed" ? "did not complete either the model check or the tool check" : "did not complete the model check";
        const detail = result.reason === "mcp_canary_failed" ? result.canaryDetail?.tool : result.canaryDetail?.model || result.canaryDetail?.tool;
        message.textContent = `${name} ${failedCheck}, so nothing was kept and its own settings were put back.${detail ? ` Diagnostic: ${detail}` : ""}`;
      } else message.textContent = rejectionText[result.reason] ?? "Connect refused that change.";
    } catch (error) { message.textContent = `Connect lost the answer to that change: ${failureText(error)}. Check your agents above before trying again.`; }
    finally { working = undefined; approve.disabled = false; cancel.disabled = false; reflect(); reconcile(); }
  };
  list.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-agent-action]");
    if (!button || working !== undefined) return;
    const { agentId, agentName: name, agentAction: kind } = button.dataset;
    void (async () => {
      clearPlan(); working = { agentId, label: "Preparing…" }; reflect(); message.textContent = "Preparing this change…";
      try {
        const plan = await host.prepareAgent(kind === "install_agent" ? { kind, agentId, desiredAttachment: "attached" } : { kind, agentId });
        if (plan.status !== "ready") { message.textContent = rejectionText[plan.reason] ?? "Connect refused that change."; return; }
        message.textContent = "";
        pending = { planId: plan.planId, planDigest: plan.planDigest, agentId, name, kind };
        if (generation) generation.textContent = plan.command.kind === "detach" ? "This will end the current attachment generation." : plan.command.kind === "install_agent" ? "This installs a verified agent binary, then verifies its model and tool connection in the same approved change." : `This will use attachment generation ${plan.nextGeneration}.`;
        changes.replaceChildren(...plan.changeSummary.redactedChanges.map((text) => Object.assign(document.createElement("li"), { textContent: text })));
        planBox.hidden = false;
      } catch (error) { message.textContent = `Connect could not prepare that change: ${failureText(error)}`; }
      finally { working = undefined; reflect(); }
    })();
  });
  approve.addEventListener("click", () => void decide("approve"));
  cancel.addEventListener("click", () => void decide("deny"));
  return reflect;
};
