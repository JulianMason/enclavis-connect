import { createVisibleRefreshController } from "./refresh-controller.js";
import { modelProviderProfiles } from "./model-provider-directory.js";
import { createAgentPanel } from "./agent-panel.js";
import { oauthPublicClients } from "./oauth-public-clients.js";
import { executorPresetDirectory } from "./preset-directory.js";
import { render } from "./render.js";
import { createPackagePanel } from "./package-panel.js";
import { createToolkitPanel } from "./toolkit-panel.js";
import { isJsonRecord, mcpAppReadRequest, validMcpApp, validMcpAppArtifact } from "./mcp-app-boundary.js";
const invoke = window.__TAURI__?.core?.invoke;

// A call to the daemon is bounded in both directions. The window must not hang
// for ever on a daemon that stopped answering, and must not buffer a body
// without end. The clock is what the daemon holds itself to: connecting an
// agent runs that agent's own binary twice, each of those two checks may take
// its whole three minute budget, and a change that has waited more than half a
// minute for its turn is given up on rather than started late.
const callTimeoutMs = 420_000;
const maximumAnswerBytes = 1024 * 1024;

const boundedText = async (response) => {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    if (read > maximumAnswerBytes) { await reader.cancel(); throw new Error("Connect answered with more than this window accepts."); }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
};

const requestJson = async (path, options = {}) => {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), callTimeoutMs);
  try {
    const response = await fetch(path, { ...options, signal: controller.signal });
    const body = await boundedText(response);
    let value;
    try { value = JSON.parse(body); } catch { value = undefined; }
    return { status: response.status, ok: response.ok, body, value };
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("Connect did not answer in time.");
    throw error;
  } finally {
    clearTimeout(deadline);
  }
};

const answered = (result) => {
  if (!result.ok) throw new Error(result.body || `HTTP ${result.status}`);
  if (result.value === undefined) throw new Error("Connect answered with something this window could not read.");
  return result.value;
};

const browserHost = async () => {
  let session = sessionStorage.getItem("enclavis-connect-session");
  const ticket = new URLSearchParams(window.location.hash.slice(1)).get("ticket");
  if (ticket) {
    // The one-use ticket is never retained in history or storage.
    history.replaceState(null, document.title, window.location.pathname);
    session = answered(await requestJson("/v1/ui/session", { method: "POST", headers: { Authorization: `Bearer ${ticket}` } })).token;
    sessionStorage.setItem("enclavis-connect-session", session);
  }
  if (!session) throw new Error("This Connect browser session has expired. Run enclavis-connect again.");
  const call = async (path, options = {}) => {
    const result = await requestJson(path, { ...options, headers: { ...options.headers, Authorization: `Bearer ${session}` } });
    if (result.status === 401) sessionStorage.removeItem("enclavis-connect-session");
    return answered(result);
  };
  const post = (path, value) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  const control = (actionId, operation, input) => post("/v1/ui/action", { schema: "connect.control.v1", actionId, operation, input });
  return {
    status: () => control("product.status", "query", {}),
    lifecycle: (action) => control("product.lifecycle", "commit", { action }),
    prepareConnection: (command) => control(command.kind === "disconnect" ? "connections.disconnect" : command.kind === "select_model" ? "connections.select_model" : command.kind === "add_tool_source" ? "connections.add_tool_source" : "connections.add", "prepare", command),
    prepareSelectModel: (command) => control("connections.select_model", "prepare", command),
    preparePackageRecipe: (command) => control("packages.recipe", "prepare", command),
    applyConnection: (planId, planDigest, decision, actionId = "connections.add") => control(actionId, "commit", { planId, planDigest, decision }),
    resumeInvocation: (invocationId, continuationId, decision) => control("invocations.resume", "commit", { invocationId, continuationId, decision }),
    openMcpApp: (artifactId) => control("mcp_apps.open", "present", { artifactId }),
      readMcpAppArtifact: (bridgeToken, artifactId) => control("mcp_apps.read", "query", { bridgeToken, artifactId }),
      openWorkbench: () => Promise.reject(new Error("unsupported_host")),
    openAuthorization: (url) => {
      const opened = window.open(url, "_blank", "noopener,noreferrer");
      if (!opened) throw new Error("Your browser blocked the provider sign-in window. Allow it, then try again.");
    },
    prepareAgent: (command) => control("agents.attach", "prepare", command),
    applyAgent: (planId, planDigest, decision) => control("agents.attach", "commit", { planId, planDigest, decision }),
    prepareToolkit: (command) => control("toolkits.configure", "prepare", command),
    applyToolkit: (planId, planDigest, decision) => control("toolkits.configure", "commit", { planId, planDigest, decision }),
    preparePackage: (command) => control("packages.install", "prepare", command),
    applyPackage: (planId, planDigest, decision, recoveryChoice) => {
      const confirmation = { planId, planDigest, decision };
      if (recoveryChoice !== undefined) confirmation.recoveryChoice = recoveryChoice;
      return control("packages.install", "commit", confirmation);
    },
  };
};

const host = invoke
  ? {
      control: (actionId, operation, input) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId, operation, input } }),
      status: () => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} } }),
      lifecycle: (action) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "product.lifecycle", operation: "commit", input: { action } } }),
      prepareConnection: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: command.kind === "disconnect" ? "connections.disconnect" : command.kind === "select_model" ? "connections.select_model" : command.kind === "add_tool_source" ? "connections.add_tool_source" : "connections.add", operation: "prepare", input: command } }),
      prepareSelectModel: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "connections.select_model", operation: "prepare", input: command } }),
      preparePackageRecipe: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.recipe", operation: "prepare", input: command } }),
      applyConnection: (planId, planDigest, decision, actionId = "connections.add") => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId, operation: "commit", input: { planId, planDigest, decision } } }),
      resumeInvocation: (invocationId, continuationId, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "invocations.resume", operation: "commit", input: { invocationId, continuationId, decision } } }),
      openMcpApp: (artifactId) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "mcp_apps.open", operation: "present", input: { artifactId } } }),
      readMcpAppArtifact: (bridgeToken, artifactId) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "mcp_apps.read", operation: "query", input: { bridgeToken, artifactId } } }),
      openWorkbench: (command) => invoke("connect_workbench_open", { command }),
      openAuthorization: (url) => invoke("connect_open_authorization", { url }),
      prepareAgent: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "agents.attach", operation: "prepare", input: command } }),
      applyAgent: (planId, planDigest, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "agents.attach", operation: "commit", input: { planId, planDigest, decision } } }),
      prepareToolkit: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "toolkits.configure", operation: "prepare", input: command } }),
      applyToolkit: (planId, planDigest, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "toolkits.configure", operation: "commit", input: { planId, planDigest, decision } } }),
      preparePackage: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.install", operation: "prepare", input: command } }),
      applyPackage: (planId, planDigest, decision, recoveryChoice) => {
        const confirmation = { planId, planDigest, decision };
        if (recoveryChoice !== undefined) confirmation.recoveryChoice = recoveryChoice;
        return invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.install", operation: "commit", input: confirmation } });
      },
    }
  : await browserHost();
const workbenchPanel = (() => {
  const form = document.querySelector("#workbench-open");
  const select = document.querySelector("#workbench-agent");
  const message = document.querySelector("#workbench-message");
  if (!form || !select || !message) return () => undefined;
  let busy = false;
  return (value) => {
    const wb = value?.product?.workbench;
    const agents = value?.product?.agentAccess?.agents ?? [];
    const ids = wb?.status === "ready" ? wb.compatibleAgentIds.filter((id) => agents.some((a) => a.agentId === id && a.attached && a.installed)) : [];
    form.hidden = ids.length === 0;
    select.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "Choose an attached agent" }));
    for (const agent of agents.filter((a) => ids.includes(a.agentId))) select.append(Object.assign(document.createElement("option"), { value: agent.agentId, textContent: agent.displayName }));
    if (!form.dataset.bound) { form.dataset.bound = "true"; form.addEventListener("submit", (event) => { event.preventDefault(); if (busy || !select.value) return; busy = true; form.querySelector("button").disabled = true; message.textContent = "Choose a project folder…"; void host.openWorkbench({ agentKind: select.value }).then((result) => { message.textContent = result.status === "focused" ? "Agent pane focused." : result.status === "started" ? "Agent started in Workbench." : `Workbench could not open the agent: ${result.reason}`; }).catch((error) => { message.textContent = `Workbench unavailable: ${failureText(error)}`; }).finally(() => { busy = false; form.querySelector("button").disabled = false; }); }); }
  };
})();
const status = document.querySelector("#daemon-status");
const providerOptions = document.querySelector("#model-provider-options");
const providerInput = document.querySelector("#model-provider");
const endpointInput = document.querySelector("#model-endpoint");
for (const profile of modelProviderProfiles) { const card = Object.assign(document.createElement("button"), { type: "button", textContent: profile.label }); card.addEventListener("click", () => { if (providerInput) providerInput.value = profile.provider; if (endpointInput) endpointInput.value = profile.endpoint; const kind = document.querySelector("#model-credential-kind"); if (kind) { kind.value = profile.credentialKind === "oauth" ? "oauth" : profile.credentialKind === "api_key" ? "api_key" : "none"; kind.dispatchEvent(new Event("change", { bubbles: true })); } const oauthFields = document.querySelector("#model-oauth-fields"); const oauthProfile = document.querySelector("#model-oauth-profile"); if (oauthProfile && profile.oauth) { oauthProfile.value = profile.oauth.subscriptionProfile; document.querySelector("#model-oauth-provider").value = profile.provider; document.querySelector("#model-oauth-authorization-endpoint").value = profile.oauth.authorizationEndpoint; document.querySelector("#model-oauth-token-endpoint").value = profile.oauth.tokenEndpoint; document.querySelector("#model-oauth-client-id").value = profile.oauth.clientId; document.querySelector("#model-oauth-scopes").value = profile.oauth.scopes; if (oauthFields) oauthFields.dataset.authorizationParameters = JSON.stringify(profile.oauth.authorizationParameters ?? {}); } else if (oauthFields) delete oauthFields.dataset.authorizationParameters; document.querySelector("#model-provider-summary").textContent = profile.description; }); providerOptions?.append(card); }
const defaultProvider = modelProviderProfiles[0];
if (defaultProvider && providerOptions) providerOptions.querySelector("button")?.click();
const transport = document.querySelector("#transport");
const approvalList = document.querySelector("#approval-list");
const approvalMessage = document.querySelector("#approval-message");
const renderApprovals = (items = []) => {
  // The shared panel is absent from narrow DOM harnesses. A missing optional
  // projection must not stop the normal status/connection panels from running.
  if (!approvalList || !approvalMessage) return;
  const signature = JSON.stringify(items.map((item) => [item.invocationId, item.continuationId, item.prompt]));
  if (approvalList.dataset.signature === signature) return;
  approvalList.dataset.signature = signature;
  if (items.length === 0) { approvalList.replaceChildren(Object.assign(document.createElement("li"), { textContent: "No approvals are waiting." })); return; }
  approvalList.replaceChildren(...items.map((item) => {
    const row = document.createElement("li");
    const prompt = document.createElement("span"); prompt.className = "row-name"; prompt.textContent = item.prompt;
    const approve = document.createElement("button"); approve.type = "button"; approve.className = "primary"; approve.textContent = "Approve";
    const deny = document.createElement("button"); deny.type = "button"; deny.textContent = "Deny";
    const decide = async (decision) => {
      approve.disabled = true; deny.disabled = true; approvalMessage.textContent = decision === "approve" ? "Continuing the approved request…" : "Denying this request…";
      try { const result = await host.resumeInvocation(item.invocationId, item.continuationId, decision); approvalMessage.textContent = result.status === "completed" ? "The approved request completed." : result.status === "failed" && result.reason === "permission_denied" ? "The request was denied before it reached the source." : "Connect could not complete that request."; refreshController.reconcile(); }
      catch (error) { approvalMessage.textContent = `Connect could not settle that approval: ${failureText(error)}`; refreshController.reconcile(); }
      finally { approve.disabled = false; deny.disabled = false; }
    };
    approve.addEventListener("click", () => void decide("approve")); deny.addEventListener("click", () => void decide("deny"));
    row.append(prompt, approve, deny); return row;
  }));
};
let refreshCount = 0;
const refresh = async () => {
  let frameStatus;
  let projection;
  try {
    const value = await host.status();
    projection = render(value);
    workbenchPanel(value);
    renderApprovals(value.pendingApprovals);
    if (value.product?.toolkits?.toolkits !== undefined) toolkitPanel.render(value.product.toolkits.toolkits);
    reflectPanels();
    frameStatus = { kind: "healthy", statusSnapshot: value };
  } catch (error) {
    projection = render();
    workbenchPanel(undefined);
    renderApprovals([]);
    toolkitPanel.render([]);
    reflectPanels();
    frameStatus = { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
    if (error instanceof Error && error.message.includes("fetch")) { if (transport.textContent !== "Waiting for the one local owner") transport.textContent = "Waiting for the one local owner"; }
  }
  if (document.title !== "Enclavis Connect") document.title = "Enclavis Connect";
  refreshCount += 1;
  if (invoke) {
    try { await invoke("report_rendered_frame", { title: "Enclavis Connect", refreshCount, indicatorState: projection.indicator, renderedText: document.body.innerText, indicatorColor: projection.indicator_color, status: frameStatus }); }
    catch { return false; }
  }
  return frameStatus.kind === "healthy";
};
const action = async (name, message, confirmation) => {
  if (confirmation && !window.confirm(confirmation)) return;
  status.textContent = message;
  try { await host.lifecycle(name); transport.textContent = "Lifecycle action accepted; daemon is settling"; refreshController.reconcile(); }
  catch (error) { status.textContent = `Connect action failed: ${error instanceof Error ? error.message : error}`; }
};
const refreshController = createVisibleRefreshController({
  refresh,
  isActive: () => document.visibilityState === "visible" && document.hasFocus(),
});
const toolkitPanel = createToolkitPanel({ host, reconcile: () => refreshController.reconcile() });
document.querySelector("#stop").addEventListener("click", () => void action("stop", "Stopping connectd…"));
document.querySelector("#uninstall-preserve").addEventListener("click", () => void action("uninstall-preserve", "Removing connectd; keeping local data…", "Remove connectd? The application itself stays in Applications and local data will be kept."));
document.querySelector("#uninstall-remove").addEventListener("click", () => void action("uninstall-remove", "Removing connectd and local data…", "Remove connectd and its local data? The application itself stays in Applications. This cannot be undone."));
document.addEventListener("visibilitychange", () => refreshController.handleVisibilityChange());
window.addEventListener("focus", () => refreshController.handleFocus());
window.addEventListener("blur", () => refreshController.handleBlur());

/** Optional credential-mode fields are absent from narrow host projections. */
const value = (id) => document.querySelector(id)?.value ?? "";
const failureText = (error) => (error instanceof Error ? error.message : String(error));
const mcpAppForm = document.querySelector("#open-mcp-app");
const mcpAppArtifactId = document.querySelector("#mcp-app-artifact-id");
const mcpAppMessage = document.querySelector("#mcp-app-message");
const mcpAppHost = document.querySelector("#mcp-app-host");
const mcpAppFrames = new Map();
const replyToMcpApp = (frame, requestId, response) => frame.contentWindow?.postMessage({ schema: "EnclavisMcpAppBridgeV1", requestId, ...response }, "*");
window.addEventListener("message", (event) => {
  const frame = [...mcpAppFrames.keys()].find((candidate) => candidate.isConnected && candidate.contentWindow === event.source);
  const request = mcpAppReadRequest(event.data);
  if (!frame || request === undefined) return;
  const app = mcpAppFrames.get(frame);
  if (!app || !app.declaredArtifactIds.includes(request.artifactId)) { replyToMcpApp(frame, request.requestId, { status: "failed", error: "artifact_not_declared" }); return; }
  void host.readMcpAppArtifact(app.bridgeToken, request.artifactId).then((artifact) => {
    if (!validMcpAppArtifact(artifact, request.artifactId)) throw new Error("Connect refused an invalid app bridge response.");
    replyToMcpApp(frame, request.requestId, { status: "completed", artifact });
  }).catch(() => replyToMcpApp(frame, request.requestId, { status: "failed", error: "artifact_unavailable" }));
});
if (mcpAppForm && mcpAppArtifactId && mcpAppMessage && mcpAppHost) mcpAppForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const artifactId = mcpAppArtifactId.value.trim().toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(artifactId)) { mcpAppMessage.textContent = "Enter the full immutable artifact ID."; return; }
  mcpAppMessage.textContent = "Opening the sandboxed app…";
  void host.openMcpApp(artifactId).then((app) => {
    if (!validMcpApp(app, artifactId)) throw new Error("Connect refused an invalid app address.");
    const frame = document.createElement("iframe");
    // This removes the app's origin even though its short-lived document has a
    // loopback address. It has no Tauri bridge, storage, cookies or parent DOM.
    frame.className = "mcp-app-frame";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.src = app.url;
    mcpAppFrames.clear();
    mcpAppFrames.set(frame, app);
    mcpAppHost.replaceChildren(frame);
    mcpAppHost.hidden = false;
    mcpAppMessage.textContent = `Opened immutable artifact ${app.sha256.slice(0, 12)}… in its sandbox.`;
  }).catch((error) => { mcpAppHost.replaceChildren(); mcpAppHost.hidden = true; mcpAppMessage.textContent = `Connect could not open that app: ${failureText(error)}`; });
});
const agentRejectionText = {
  invalid_command: "Connect could not find that agent on this machine.",
  conflict: "Connect could not read that agent's settings. Nothing was changed.",
  source_changed: "That agent's settings changed while this was open. Review the change again.",
  not_authorized: "Connect is not allowed to change that agent's settings.",
  unsupported_in_c0: "Connect does not know this version of that agent, so it will not touch its settings.",
  model_selection_required: "This connection offers more than one model. Give the connection the exact model ID you want agents to use, then review it again.",
  invalid_confirmation: "That change is no longer on screen. Review it again.",
  owner_denied: "Nothing was changed.",
  plan_expired: "That change waited too long. Review it again.",
  generation_conflict: "That agent changed while this was open. Review the change again.",
  verification_failed: "That agent did not answer on your models and tools. Nothing was kept.",
  apply_failed: "Connect could not finish that change. Check that agent's settings before trying again.",
};
const packagePanel = () => createPackagePanel({ host, value, failureText });

const packageRecipePanel = () => {
  const select = document.querySelector("#package-recipe");
  const review = document.querySelector("#package-recipe-review");
  const planBox = document.querySelector("#package-recipe-plan");
  const changes = document.querySelector("#package-recipe-plan-changes");
  const message = document.querySelector("#package-recipe-message");
  const approve = document.querySelector("#package-recipe-approve");
  const cancel = document.querySelector("#package-recipe-cancel");
  const credentialKind = document.querySelector("#package-recipe-credential-kind");
  const apiKeyField = document.querySelector("#package-recipe-api-key-field");
  const oauthFields = document.querySelector("#package-recipe-oauth-fields");
  if (!select || !review || !planBox || !changes || !message || !approve || !cancel || !credentialKind || !apiKeyField || !oauthFields || host.preparePackageRecipe === undefined) return;
  let pending;
  const clear = () => { pending = undefined; planBox.hidden = true; changes.replaceChildren(); };
  const applyMicrosoftRecipeHints = () => {
    let recipe;
    try { recipe = JSON.parse(select.value); } catch { return; }
    if (recipe?.setupRequirement !== "microsoft_graph_scope_consent" || !Array.isArray(recipe.scopeHints) || !recipe.scopeHints.every((scope) => Object.prototype.toString.call(scope) === "[object String]")) return;
    credentialKind.value = "oauth";
    credentialKind.dispatchEvent(new Event("change", { bubbles: true }));
    document.querySelector("#package-recipe-oauth-provider").value = "Microsoft Graph";
    document.querySelector("#package-recipe-oauth-authorization-endpoint").value = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
    document.querySelector("#package-recipe-oauth-token-endpoint").value = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
    document.querySelector("#package-recipe-oauth-client-id").value = oauthPublicClients.microsoftGraph;
    document.querySelector("#package-recipe-oauth-scopes").value = ["offline_access", ...recipe.scopeHints].join(" ");
    document.querySelector("#package-recipe-oauth-delivery-audience").value = "https://graph.microsoft.com";
    message.textContent = "Microsoft Graph scope hints came from this immutable Package record. Review or change them before Connect prepares the separate Connection.";
  };
  const credential = () => {
    const kind = value("#package-recipe-credential-kind");
    if (kind === "api_key") {
      const key = value("#package-recipe-key");
      return key ? { kind: "api_key", value: key } : undefined;
    }
    if (kind !== "oauth") return { kind: "none" };
    const provider = value("#package-recipe-oauth-provider").trim();
    const authorizationEndpoint = value("#package-recipe-oauth-authorization-endpoint").trim();
    const tokenEndpoint = value("#package-recipe-oauth-token-endpoint").trim();
    const clientId = value("#package-recipe-oauth-client-id").trim();
    const scopes = value("#package-recipe-oauth-scopes").split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean);
    if (!provider || !authorizationEndpoint || !tokenEndpoint || !clientId || scopes.length === 0) return undefined;
    const audience = value("#package-recipe-oauth-delivery-audience").trim();
    const oauth = { kind: "oauth", provider, authorizationEndpoint, tokenEndpoint, clientId, scopes };
    if (audience) oauth.deliveryAudience = audience;
    return oauth;
  };
  credentialKind.addEventListener("change", () => { apiKeyField.hidden = value("#package-recipe-credential-kind") !== "api_key"; oauthFields.hidden = value("#package-recipe-credential-kind") !== "oauth"; });
  credentialKind.dispatchEvent(new Event("change"));
  select.addEventListener("change", applyMicrosoftRecipeHints);
  review.addEventListener("click", () => {
    if (!select.value) { message.textContent = "Choose an enabled Package recipe first."; return; }
    let reference;
    try { reference = JSON.parse(select.value); } catch { message.textContent = "That Package recipe selection is invalid."; return; }
    const selectedCredential = credential();
    if (selectedCredential === undefined) { message.textContent = value("#package-recipe-credential-kind") === "api_key" ? "Enter an API key before reviewing this recipe." : "Complete the OAuth provider, endpoints, client ID and scopes before reviewing this recipe."; return; }
    message.textContent = "Preparing the separate Connection change…";
    void host.preparePackageRecipe({ packageId: reference.packageId, revision: reference.revision, contributionId: reference.contributionId, credential: selectedCredential }).then((plan) => {
      if (plan.status !== "ready") { message.textContent = "Connections refused that Package recipe."; return; }
      pending = { planId: plan.planId, planDigest: plan.planDigest };
      changes.replaceChildren(...(plan.changeSummary?.redactedChanges ?? ["Connect the installed Package recipe"] ).map((text) => Object.assign(document.createElement("li"), { textContent: text })));
      planBox.hidden = false; message.textContent = "Review the separate Connection change, then approve it.";
    }).catch((error) => { message.textContent = `Connections could not prepare that recipe: ${failureText(error)}`; });
  });
  approve.addEventListener("click", () => {
    if (!pending) return;
    const current = pending;
    pending = undefined;
    void host.applyConnection(current.planId, current.planDigest, "approve", "connections.add_tool_source").then((result) => { clear(); message.textContent = result.status === "applied" ? "Package recipe connected." : "Connections refused that change."; }).catch((error) => { message.textContent = `Connections could not settle that recipe: ${failureText(error)}`; });
  });
  cancel.addEventListener("click", () => { if (pending) void host.applyConnection(pending.planId, pending.planDigest, "deny", "connections.add_tool_source"); clear(); message.textContent = "Nothing was changed."; });
};

packageRecipePanel();

const rejectionText = {
  invalid_command: "Check what you typed. The address must be a plain web address such as http://127.0.0.1:11434/v1, with no question mark, no hash and no sign in details. An address outside this machine must use https. A key must have no spaces around it, and must not appear in any other field.",
  conflict: "You are already connected to that address.",
  unsupported_in_c0: "Connect cannot make that change yet.",
  invalid_confirmation: "That change is no longer on screen. Review it again.",
  owner_denied: "Nothing was changed.",
  plan_expired: "That change waited too long. Review it again.",
  generation_conflict: "Your connections changed while this was open. Review the change again.",
  verification_failed: "That address did not answer, or it refused the key. Nothing was saved.",
  // OAuth exchange/credential effects are deliberately reported without the
  // provider's response, URL, or token. The owner needs to know this is a
  // terminal post-authorization failure rather than an unrecognised refusal.
  apply_failed: "Authorization finished, but Connect could not verify the source. Nothing was saved.",
};

const disconnectRejectionText = {
  invalid_command: "Connect could not find that connection.",
  conflict: "Your connections changed while this was open. Review the change again.",
  generation_conflict: "Your connections changed while this was open. Review the change again.",
  invalid_confirmation: "That change is no longer on screen. Review it again.",
  owner_denied: "Nothing was changed.",
  plan_expired: "That change waited too long. Review it again.",
  unsupported_in_c0: "Connect cannot end that connection yet.",
  // The connection is over either way. What Connect cannot say is where the key
  // ended up: the removal may have failed, or it may have worked and the record
  // of it not been written. So the owner is told what is certain, and told to
  // look, rather than told a state Connect does not know.
  apply_failed: "That connection is ended. Connect could not confirm your key left the macOS keychain, so check it yourself.",
};

/**
 * One review then approve panel.
 *
 * Both panels work the same way. Only the fields they read, and the sentence
 * they end on, differ, so the behaviour is written once.
 */
const connectPanel = ({ name, draft, success, credential = () => {
  const key = value(`#${name}-key`);
  return key ? { kind: "api_key", value: key } : { kind: "none" };
} }) => {
  const form = document.querySelector(`#add-${name}`);
  if (!form) return;
  const planBox = document.querySelector(`#${name}-plan`);
  const changes = document.querySelector(`#${name}-plan-changes`);
  const message = document.querySelector(`#${name}-message`);
  const review = document.querySelector(`#${name}-review`);
  const approve = document.querySelector(`#${name}-approve`);
  const secret = document.querySelector(`#${name}-key`);
  const serviceToken = document.querySelector(`#${name}-onepassword-token`);
  const cancel = document.querySelector(`#${name}-cancel`);
  const authorization = document.querySelector(`#${name}-authorization`);
  const authorizationLink = document.querySelector(`#${name}-authorization-link`);
  const authorizationComplete = document.querySelector(`#${name}-authorization-complete`);
  const recoveryKey = `enclavis-pending-${name}-authorization`;
  let pending;
  let answering = false;

  const clearPlan = () => {
    pending = undefined;
    planBox.hidden = true;
    changes.replaceChildren();
    if (authorization) authorization.hidden = true;
    if (authorizationLink) authorizationLink.removeAttribute("href");
    try { sessionStorage.removeItem(recoveryKey); } catch {}
  };

  const showPlan = (plan) => {
    pending = plan;
    changes.replaceChildren(...plan.changeSummary.redactedChanges.map((line) => {
      const item = document.createElement("li");
      item.textContent = line;
      return item;
    }));
    planBox.hidden = false;
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      clearPlan();
      message.textContent = "Preparing this change…";
      review.disabled = true;
        try {
        const plan = await host.prepareConnection({ ...draft(), credential: credential() });
        // connectd now holds the key for this one pending change, so the page drops it.
        if (secret) secret.value = "";
        if (serviceToken) serviceToken.value = "";
        if (plan.status !== "ready") { message.textContent = rejectionText[plan.reason] ?? "Connect refused that change."; return; }
        message.textContent = "";
        showPlan(plan);
      } catch (error) {
        message.textContent = `Connect could not prepare that change: ${failureText(error)}`;
      } finally {
        review.disabled = false;
      }
    })();
  });

  // One answer settles one plan. Both buttons stay on screen while the first
  // answer is being carried out, so a second one is refused here rather than
  // sent.
  const decide = async (decision) => {
    if (!pending || answering) return;
    answering = true;
    const { planId, planDigest } = pending;
    approve.disabled = true;
    cancel.disabled = true;
    message.textContent = decision === "approve" ? "Saving this change…" : "Cancelling…";
    try {
      const result = await host.applyConnection(planId, planDigest, decision);
      if (result.status === "authorization_pending") {
        planBox.hidden = true;
        if (authorization && authorizationLink) {
          authorizationLink.href = result.authorizationUrl;
          authorization.hidden = false;
        }
        try { sessionStorage.setItem(recoveryKey, JSON.stringify({ planId, planDigest, authorizationUrl: result.authorizationUrl })); } catch {}
        message.textContent = `Authorize ${result.operationId ? "this source" : "the provider"} in your system browser, then return here.`;
        return;
      }
      clearPlan();
      // The answer must be about the change that was on screen. Anything else is
      // not this approval, whatever it says about itself.
      if (result.planId !== planId || (result.status === "applied" && result.planDigest !== planDigest)) {
        message.textContent = "That answer was about a different change. Review this one again.";
        return;
      }
      if (result.status === "applied") {
        message.textContent = success;
        form.reset();
        refreshController.reconcile();
        return;
      }
      message.textContent = rejectionText[result.reason] ?? "Connect refused that change.";
    } catch (error) {
      // The daemon may have saved this before the answer was lost, so the owner is
      // pointed at what is true now rather than told it failed.
      message.textContent = `Connect lost the answer to that change: ${failureText(error)}. Check Connections above before trying again.`;
      refreshController.reconcile();
    } finally {
      answering = false;
      approve.disabled = false;
      cancel.disabled = false;
    }
  };

  approve.addEventListener("click", () => void decide("approve"));
  cancel.addEventListener("click", () => void decide("deny"));
  authorizationComplete?.addEventListener("click", () => void decide("approve"));
  authorizationLink?.addEventListener("click", (event) => {
    event.preventDefault();
    void Promise.resolve(host.openAuthorization(authorizationLink.href)).catch((error) => { message.textContent = `Connect could not open provider sign-in: ${failureText(error)}`; });
  });

  try {
    const saved = JSON.parse(sessionStorage.getItem(recoveryKey) ?? "null");
    if (saved?.planId && saved?.planDigest && saved?.authorizationUrl && authorization && authorizationLink) {
      void host.status().then((status) => {
        const pendingAuthorization = status.product?.connections?.pendingAuthorizations?.some((entry) => entry.planId === saved.planId && entry.planDigest === saved.planDigest && entry.state === "authorization_pending");
        if (!pendingAuthorization) { sessionStorage.removeItem(recoveryKey); return; }
        pending = { planId: saved.planId, planDigest: saved.planDigest };
        authorizationLink.href = saved.authorizationUrl;
        authorization.hidden = false;
        message.textContent = "Authorization is still waiting. Finish it in your system browser, then continue here.";
      }).catch(() => undefined);
    }
  } catch { try { sessionStorage.removeItem(recoveryKey); } catch {} }
};

const named = (id) => { const name = value(id).trim(); return name ? { label: name } : {}; };
const connectionCredential = (name) => {
  const kind = value(`#${name}-credential-kind`);
  // Narrow DOM harnesses from the pre-provider UI have only the key field;
  // preserve their historical optional-key behaviour.
  if (!kind) { const key = value(`#${name}-key`); return key ? { kind: "api_key", value: key } : { kind: "none" }; }
  if (kind === "api_key") { const key = value(`#${name}-key`); return key ? { kind, value: key } : { kind: "none" }; }
  if (kind === "oauth") {
    const fields = document.querySelector(`#${name}-oauth-fields`);
    const credential = { kind, provider: value(`#${name}-oauth-provider`), authorizationEndpoint: value(`#${name}-oauth-authorization-endpoint`), tokenEndpoint: value(`#${name}-oauth-token-endpoint`), clientId: value(`#${name}-oauth-client-id`), scopes: value(`#${name}-oauth-scopes`).split(/\s+/).filter(Boolean), subscriptionProfile: value(`#${name}-oauth-profile`) };
    const rawParameters = fields?.dataset.authorizationParameters ?? "{}";
    try { const parameters = JSON.parse(rawParameters); if (isJsonRecord(parameters) && Object.keys(parameters).length > 0) credential.authorizationParameters = parameters; } catch { /* invalid optional parameters stay absent */ }
    return credential;
  }
  if (kind === "file") { const path = value(`#${name}-file-path`).trim(); return path ? { kind, path } : { kind: "none" }; }
  if (kind === "onepassword") {
    const reference = value(`#${name}-onepassword-reference`).trim();
    const executablePath = value(`#${name}-onepassword-executable`).trim();
    const serviceAccountToken = value(`#${name}-onepassword-token`);
    if (!reference || !executablePath) return { kind: "none" };
    const credential = { kind, reference, executablePath };
    if (serviceAccountToken) credential.serviceAccountToken = serviceAccountToken;
    return credential;
  }
  return { kind: "none" };
};
const reflectCredential = (name) => {
  const kind = document.querySelector(`#${name}-credential-kind`);
  const api = document.querySelector(`#${name}-api-key-field`);
  const onePassword = document.querySelector(`#${name}-onepassword-fields`);
  const file = document.querySelector(`#${name}-file-field`);
  const oauth = document.querySelector(`#${name}-oauth-fields`);
  const reflect = () => { if (api) api.hidden = kind?.value !== "api_key"; if (onePassword) onePassword.hidden = kind?.value !== "onepassword"; if (file) file.hidden = kind?.value !== "file"; if (oauth) oauth.hidden = kind?.value !== "oauth"; };
  kind?.addEventListener("change", reflect); reflect();
};
connectPanel({
  name: "model",
  draft: () => {
    const name = value("#model-name").trim();
    return { kind: "add_model", provider: value("#model-provider").trim(), endpoint: value("#model-endpoint").trim(), ...(name ? { label: name, modelKey: name } : {}) };
  },
  success: "Connected. Your agents can use this model.",
  credential: () => connectionCredential("model"),
});
connectPanel({
  name: "tool",
  draft: () => ({ kind: "add_tool_source", protocol: value("#tool-protocol"), source: value("#tool-source").trim(), ...named("#tool-name") }),
  success: "Connected. Your agents can use these tools.",
  credential: () => {
    const kind = value("#tool-credential-kind");
    if (kind === "api_key") {
      const key = value("#tool-key");
      return key ? { kind: "api_key", value: key } : { kind: "none" };
    }
    if (kind === "onepassword" || kind === "file") return connectionCredential("tool");
    if (kind !== "oauth") return { kind: "none" };
    const rawParameters = document.querySelector("#tool-oauth-fields")?.dataset.authorizationParameters ?? "{}";
    let parameters = {};
    try {
      const candidate = JSON.parse(rawParameters);
      if (isJsonRecord(candidate)) parameters = candidate;
    } catch { /* invalid optional parameters stay absent */ }
    const credential = {
      kind: "oauth",
      provider: value("#tool-oauth-provider").trim(),
      authorizationEndpoint: value("#tool-oauth-authorization-endpoint").trim(),
      tokenEndpoint: value("#tool-oauth-token-endpoint").trim(),
      clientId: value("#tool-oauth-client-id").trim(),
      scopes: value("#tool-oauth-scopes").split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean),
    };
    if (Object.keys(parameters).length > 0) credential.authorizationParameters = parameters;
    const deliveryAudience = value("#tool-oauth-delivery-audience").trim();
    if (deliveryAudience) credential.deliveryAudience = deliveryAudience;
    return credential;
  },
});
/**
 * The picker is intentionally only a source of form values.  It cannot submit
 * a connection or retain a credential: every selected entry still crosses the
 * same reviewed `add_tool_source` command and Connections lifecycle as a
 * manually typed address.
 */
const presetPicker = () => {
  const select = document.querySelector("#tool-preset");
  const summary = document.querySelector("#tool-preset-summary");
  if (!select || !summary) return;
  const categoryLabels = {
    openapi: "OpenAPI",
    graphql: "GraphQL",
    mcp: "MCP",
    google_discovery: "Google Discovery (OAuth setup pending)",
    microsoft_graph: "Microsoft Graph (OAuth setup pending)",
  };
  const records = executorPresetDirectory.records;
  for (const category of Object.keys(categoryLabels)) {
    const group = document.createElement("optgroup");
    group.label = categoryLabels[category];
    for (const record of records.filter((entry) => entry.category === category)) {
      const option = document.createElement("option");
      option.value = record.capability_id;
      option.textContent = record.disposition === "ported_with_attribution" ? record.name : `${record.name} — unavailable`;
      option.disabled = record.disposition !== "ported_with_attribution";
      group.append(option);
    }
    select.append(group);
  }
  select.addEventListener("change", () => {
    const record = records.find((entry) => entry.capability_id === select.value);
    if (!record) {
      summary.textContent = "Enter any supported source address, or choose a supported preset to fill this form.";
      return;
    }
    if (record.disposition !== "ported_with_attribution" || record.source === undefined) {
      summary.textContent = `${record.name} is listed with attribution, but Connect cannot install it yet: ${record.gap ?? "unsupported"}.`;
      return;
    }
    const packageInstall = document.createElement("button");
    packageInstall.type = "button";
    packageInstall.textContent = "Review as Package";
    packageInstall.addEventListener("click", () => window.dispatchEvent(new CustomEvent("enclavis-generated-package", { detail: { kind: "install", source: { kind: "generated_descriptor", capabilityId: record.capability_id }, label: record.name, license: "MIT", desiredState: "enabled" } })));
    const setup = record.setup_requirement === "microsoft_graph_scope_consent"
      ? " Microsoft scope consent is still required before its Connection can become ready. "
      : " Source-pinned Executor record. ";
    summary.replaceChildren(document.createTextNode(`${record.summary}${setup}`), packageInstall);
  });
};

presetPicker();

/**
 * Provider profiles are convenience metadata only: they fill the ordinary
 * reviewed form and never hold a client secret, token, or connection state.
 */
const providerProfilePicker = () => {
  const select = document.querySelector("#tool-provider-profile");
  const summary = document.querySelector("#tool-provider-profile-summary");
  if (!select || !summary) return;
  const profiles = {
    "google-drive-metadata-v3": {
      protocol: "discovery",
      source: "https://www.googleapis.com/discovery/v1/apis/drive/v3/rest",
      name: "Google Drive",
      provider: "Google",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      scopes: "openid profile https://www.googleapis.com/auth/drive.metadata.readonly",
      authorizationParameters: { access_type: "offline", include_granted_scopes: "true" },
      deliveryAudience: "https://www.googleapis.com",
    },
    "microsoft-graph-v1": {
      protocol: "openapi",
      source: "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/f54f11b60956ea7b185ca0447b2b80805836ec7b/openapi/v1.0/openapi.yaml",
      name: "Microsoft Graph",
      provider: "Microsoft Graph",
      authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      scopes: "offline_access User.Read",
      deliveryAudience: "https://graph.microsoft.com",
      defaultClientId: oauthPublicClients.microsoftGraph,
    },
  };
  select.addEventListener("change", () => {
    const profile = profiles[select.value];
    const oauthFields = document.querySelector("#tool-oauth-fields");
    if (oauthFields) delete oauthFields.dataset.authorizationParameters;
    if (!profile) { summary.textContent = "A profile fills only public protocol and OAuth details. You provide your own OAuth client ID, then review the exact connection."; return; }
    document.querySelector("#tool-protocol").value = profile.protocol;
    document.querySelector("#tool-source").value = profile.source;
    document.querySelector("#tool-name").value = profile.name;
    document.querySelector("#tool-credential-kind").value = "oauth";
    document.querySelector("#tool-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
    document.querySelector("#tool-oauth-provider").value = profile.provider;
    document.querySelector("#tool-oauth-authorization-endpoint").value = profile.authorizationEndpoint;
    document.querySelector("#tool-oauth-token-endpoint").value = profile.tokenEndpoint;
    document.querySelector("#tool-oauth-scopes").value = profile.scopes;
    document.querySelector("#tool-oauth-delivery-audience").value = profile.deliveryAudience;
    if (profile.defaultClientId) document.querySelector("#tool-oauth-client-id").value = profile.defaultClientId;
    if (profile.authorizationParameters && oauthFields) oauthFields.dataset.authorizationParameters = JSON.stringify(profile.authorizationParameters);
    summary.textContent = profile.defaultClientId
      ? `${profile.provider} is prefilled with Connect's public desktop client ID. You can replace it with your own; Connect will send its grant only to graph.microsoft.com after you review the connection.`
      : "Google Drive needs a public desktop OAuth client ID. Connect requests offline refresh access and will send its grant only to www.googleapis.com after you review the connection.";
  });
};

providerProfilePicker();

reflectCredential("model");
reflectCredential("tool");

const agentPanel = () => createAgentPanel({ host, failureText, rejectionText: agentRejectionText, reconcile: () => refreshController.reconcile() });

/**
 * The connections panel.
 *
 * The same review then approve shape as the agents panel. The only change on
 * offer from a row is ending it, because that is the only change Connect makes
 * to a connection so far.
 */
const connectionPanel = () => {
  const list = document.querySelector("#connection-list");
  const planBox = document.querySelector("#connection-plan");
  const changes = document.querySelector("#connection-plan-changes");
  const message = document.querySelector("#connection-message");
  const approve = document.querySelector("#connection-approve");
  const cancel = document.querySelector("#connection-cancel");
  if (!list || !planBox) return () => undefined;
  let pending;
  let working;

  const clearPlan = () => {
    pending = undefined;
    planBox.hidden = true;
    changes.replaceChildren();
  };

  // A row is rebuilt whenever the snapshot changes, so the button that belongs
  // to work already under way is found again and held, rather than offering the
  // owner a second go at a change that is still happening.
  const reflect = () => {
    for (const button of list.querySelectorAll("button")) {
      const busy = working !== undefined && button.dataset.connectionId === working.connectionId;
      button.disabled = working !== undefined;
      button.textContent = busy ? working.label : "Disconnect";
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
    working = { connectionId, label: decision === "approve" ? "Disconnecting…" : "Cancelling…" };
    reflect();
    message.textContent = decision === "approve" ? `Ending ${name}…` : "Cancelling…";
    try {
      const result = await host.applyConnection(planId, planDigest, decision, actionId);
      clearPlan();
      // The answer must be about the change that was on screen. Anything else is
      // not this approval, whatever it says about itself.
      if (result.planId !== planId || (result.status === "applied" && result.planDigest !== planDigest)) {
        message.textContent = "That answer was about a different change. Review this one again.";
        return;
      }
      if (result.status === "applied") message.textContent = `${name} is ended. Your agents can no longer reach it, and any key you gave for it is gone from the macOS keychain.`;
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
    void (async () => {
      clearPlan();
      working = { connectionId, label: "Preparing…" };
      reflect();
      message.textContent = "Preparing this change…";
      try {
        const plan = await host.prepareConnection({ kind: "disconnect", connectionId });
        if (plan.status !== "ready") { message.textContent = disconnectRejectionText[plan.reason] ?? "Connect refused that change."; return; }
        message.textContent = "";
        pending = { planId: plan.planId, planDigest: plan.planDigest, connectionId, name, actionId: "connections.disconnect" };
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
  return reflect;
};

const reflectConnectionWork = connectionPanel();
const reflectAgentWork = agentPanel();
const reflectPackageWork = packagePanel();
// Every refresh rebuilds the rows, so both panels put back what they were
// showing about work that is still going on.
const reflectPanels = () => { reflectConnectionWork(); reflectAgentWork(); reflectPackageWork(); };

for (const actionLink of document.querySelectorAll?.(".home-action[data-package-state]") ?? []) actionLink.addEventListener("click", () => {
  const state = actionLink.dataset.packageState;
  const picker = document.querySelector("#package-state");
  if (picker && (state === "enabled" || state === "disabled")) picker.value = state;
});

refreshController.start();
