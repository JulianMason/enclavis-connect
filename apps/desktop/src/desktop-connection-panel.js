/**
 * The connections panel.
 *
 * The same review then approve shape as the agents panel. The only change on
 * offer from a row is ending it, because that is the only change Connect makes
 * to a connection so far.
 */
export const createConnectionPanel = ({ host, failureText, disconnectRejectionText, validAuthorizationUrl, validTerminalResultIdentity, refreshController }) => {
  const list = document.querySelector("#connection-list");
  const planBox = document.querySelector("#connection-plan");
  const changes = document.querySelector("#connection-plan-changes");
  const message = document.querySelector("#connection-message");
  const approve = document.querySelector("#connection-approve");
  const cancel = document.querySelector("#connection-cancel");
  const authorization = document.querySelector("#connection-authorization");
  const authorizationLink = document.querySelector("#connection-authorization-link");
  const authorizationComplete = document.querySelector("#connection-authorization-complete");
  const recoveryKey = "enclavis-pending-connection-authorization";
  if (!list || !planBox) return () => undefined;
  let pending;
  let working;

  const clearPlan = () => {
    pending = undefined;
    planBox.hidden = true;
    changes.replaceChildren();
    if (authorization) authorization.hidden = true;
    if (authorizationLink) authorizationLink.removeAttribute("href");
    try { sessionStorage.removeItem(recoveryKey); } catch {}
  };

  // A row is rebuilt whenever the snapshot changes, so the button that belongs
  // to work already under way is found again and held, rather than offering the
  // owner a second go at a change that is still happening.
  const reflect = () => {
    for (const button of list.querySelectorAll("button")) {
      const busy = working !== undefined && button.dataset.connectionId === working.connectionId;
      button.disabled = working !== undefined;
      button.textContent = busy ? working.label : button.dataset.connectionAction === "reauthorize" ? "Sign in again" : "Disconnect";
    }
  };

  // One answer settles one plan. Both buttons stay on screen while the first
  // answer is being carried out, so a second one is refused here rather than
  // sent.
  const decide = async (decision) => {
    if (!pending || working !== undefined) return;
    const { planId, planDigest, connectionId, name, actionId } = pending;
    approve.disabled = true;
    cancel.disabled = true;
    const reauthorizing = actionId === "connections.reauthorize";
    working = { connectionId, label: reauthorizing ? (decision === "approve" ? "Authorizing…" : "Cancelling…") : (decision === "approve" ? "Disconnecting…" : "Cancelling…") };
    reflect();
    message.textContent = reauthorizing ? (decision === "approve" ? `Signing in to ${name}…` : "Cancelling…") : (decision === "approve" ? `Ending ${name}…` : "Cancelling…");
    try {
      const result = await host.applyConnection(planId, planDigest, decision, actionId);
      if (result.status === "authorization_pending") {
        if (result.planId !== planId || result.planDigest !== planDigest || !validAuthorizationUrl(result.authorizationUrl)) {
          throw new Error("authorization result did not match the reviewed change");
        }
        planBox.hidden = true;
        if (reauthorizing && authorization && authorizationLink) {
          authorizationLink.href = result.authorizationUrl;
          authorization.hidden = false;
          try { sessionStorage.setItem(recoveryKey, JSON.stringify({ planId, planDigest, connectionId, name, authorizationUrl: result.authorizationUrl })); } catch {}
          message.textContent = "Authorize in your system browser, then return here.";
          void host.openAuthorization(result.authorizationUrl).catch((error) => { message.textContent = `Connect could not open provider sign-in: ${failureText(error)} Use the link above instead.`; });
        }
        return;
      }
      // The answer must be about the change that was on screen. Anything else is
      // not this approval, whatever it says about itself.
      if (!validTerminalResultIdentity(result, planId, planDigest)) {
        message.textContent = "That answer was about a different change. Review this one again.";
        return;
      }
      clearPlan();
      if (result.status === "applied") message.textContent = reauthorizing ? `${name} is authorized again.` : `${name} is ended. Your agents can no longer reach it, and any key you gave for it is gone from the macOS keychain.`;
      else message.textContent = disconnectRejectionText[result.reason] ?? "Connect refused that change.";
    } catch (error) {
      // The daemon may have ended it before the answer was lost, so the owner is
      // pointed at what is true now rather than told it failed.
      message.textContent = `Connect lost the answer to that change: ${failureText(error)}. Check your connections above before trying again.`;
    } finally {
      working = undefined;
      approve.disabled = false;
      cancel.disabled = false;
      reflect();
      refreshController.reconcile();
    }
  };

  list.addEventListener("click", (event) => {
    const modelButton = event.target.closest("button[data-model-select]");
    if (modelButton) {
      const picker = modelButton.parentElement?.querySelector("select[data-model-connection-id]");
      const modelKey = picker?.value;
      const connectionId = modelButton.dataset.connectionId;
      if (connectionId && modelKey) void host.prepareSelectModel({ kind: "select_model", connectionId, modelKey }).then((plan) => plan.status === "ready" ? host.applyConnection(plan.planId, plan.planDigest, "approve", "connections.select_model") : plan).then(() => refreshController.reconcile()).catch(() => refreshController.reconcile());
      return;
    }
    const button = event.target.closest("button[data-connection-id]");
    if (!button || working !== undefined) return;
    const { connectionId, connectionName: name } = button.dataset;
    const action = button.dataset.connectionAction ?? "disconnect";
    void (async () => {
      clearPlan();
      working = { connectionId, label: "Preparing…" };
      reflect();
      message.textContent = "Preparing this change…";
      try {
        const plan = await host.prepareConnection({ kind: action, connectionId });
        if (plan.status !== "ready") { message.textContent = disconnectRejectionText[plan.reason] ?? "Connect refused that change."; return; }
        message.textContent = "";
        pending = { planId: plan.planId, planDigest: plan.planDigest, connectionId, name, actionId: action === "reauthorize" ? "connections.reauthorize" : "connections.disconnect", action };
        changes.replaceChildren(...plan.changeSummary.redactedChanges.map((text) => {
          const item = document.createElement("li");
          item.textContent = text;
          return item;
        }));
        planBox.hidden = false;
      } catch (error) {
        message.textContent = `Connect could not prepare that change: ${failureText(error)}`;
      } finally {
        working = undefined;
        reflect();
      }
    })();
  });

  approve.addEventListener("click", () => void decide("approve"));
  cancel.addEventListener("click", () => void decide("deny"));
  authorizationComplete?.addEventListener("click", () => void decide("approve"));
  authorizationLink?.addEventListener("click", (event) => { event.preventDefault(); void Promise.resolve(host.openAuthorization(authorizationLink.href)).catch((error) => { message.textContent = `Connect could not open provider sign-in: ${failureText(error)}`; }); });
  try {
    const saved = JSON.parse(sessionStorage.getItem(recoveryKey) ?? "null");
    if (saved?.planId && saved?.planDigest && saved?.connectionId && saved?.authorizationUrl && authorization && authorizationLink) {
      void host.status().then((status) => {
        const models = status.product?.connections?.models ?? [];
        const connected = models.some((model) => model.connectionId === saved.connectionId && model.lifecycleState === "connected");
        const pendingAuthorization = status.product?.connections?.pendingAuthorizations?.some((entry) => entry.connectionId === saved.connectionId && entry.planId === saved.planId && entry.planDigest === saved.planDigest && entry.state === "authorization_pending");
        if (!connected || !pendingAuthorization || !validAuthorizationUrl(saved.authorizationUrl)) { sessionStorage.removeItem(recoveryKey); return; }
        pending = { planId: saved.planId, planDigest: saved.planDigest, connectionId: saved.connectionId, name: saved.name ?? "this model", actionId: "connections.reauthorize", action: "reauthorize" };
        authorizationLink.href = saved.authorizationUrl;
        authorization.hidden = false;
        message.textContent = "Authorization is still waiting. Finish it in your system browser, then continue here.";
      }).catch(() => undefined);
    }
  } catch { try { sessionStorage.removeItem(recoveryKey); } catch {} }
  return reflect;
};

