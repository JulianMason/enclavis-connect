import { setupDesktopSourcePickers } from "./desktop-source-pickers.js";
import { createConnectionPanel } from "./desktop-connection-panel.js";
import { createVisibleRefreshController } from "./refresh-controller.js";
import { createAgentPanel, createPolicyExplanationPanel, isJsonRecord, mcpAppReadRequest, policyExplanationTemplate, validMcpApp, validMcpAppArtifact } from "./render.js";
import { modelProviderProfiles, oauthSubscriptionProfiles, createPackagePanel, createToolkitPanel } from "./render.js";
import { render } from "./render.js";
import { createChannelPanel } from "./channel-panel.js";
import { mountAgentCardPanel } from "./agentcard-panel.js";
import { createWorkbenchPanel } from "./workbench-panel.js";
const invoke = window.__TAURI__?.core?.invoke;
const failureText = (error) => (error instanceof Error ? error.message : String(error));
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
const controlErrorCode = (error) => { try { const value = JSON.parse(error?.message ?? error); return isJsonRecord(value) && Object.prototype.toString.call(value.error) === "[object String]" ? value.error : undefined; } catch { return undefined; } };
const browserHost = async () => {
  let session = sessionStorage.getItem("enclavis-connect-session");
  let surface;
  try { surface = JSON.parse(sessionStorage.getItem("enclavis-connect-surface") ?? "null"); } catch { surface = undefined; }
  const ticket = new URLSearchParams(window.location.hash.slice(1)).get("ticket");
  if (ticket) {
    // The one-use ticket is never retained in history or storage.
    history.replaceState(null, document.title, window.location.pathname);
    const issued = answered(await requestJson("/v1/ui/session", { method: "POST", headers: { Authorization: `Bearer ${ticket}` } }));
    session = issued.token;
    surface = { surfaceSessionId: issued.surfaceSessionId, generation: issued.generation };
    sessionStorage.setItem("enclavis-connect-session", session);
    sessionStorage.setItem("enclavis-connect-surface", JSON.stringify(surface));
  }
  if (!session) throw new Error("This Connect browser session has expired. Run enclavis-connect again.");
  const call = async (path, options = {}) => {
    const result = await requestJson(path, { ...options, headers: { ...options.headers, Authorization: `Bearer ${session}` } });
    if (result.status === 401) { sessionStorage.removeItem("enclavis-connect-session"); sessionStorage.removeItem("enclavis-connect-surface"); window.location.reload(); }
    return answered(result);
  };
  const post = (path, value) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  const control = (actionId, operation, input) => post("/v1/ui/action", { schema: "connect.control.v1", actionId, operation, input });
  return {
    productState: () => control("product_state.get", "query", {}),
    selectPanel: (view, expectedGeneration, current) => control("product_state.patch", "commit", { state: { ...current, view }, expectedGeneration }),
    status: () => control("product.status", "query", {}),
    lifecycle: (action) => control("product.lifecycle", "commit", { action }),
    signInEnclavis: () => control("enclavis.sign_in", "commit", {}),
    signOutEnclavis: () => control("enclavis.sign_out", "commit", {}),
    prepareConnection: (command) => control(command.kind === "disconnect" ? "connections.disconnect" : command.kind === "reauthorize" ? "connections.reauthorize" : command.kind === "select_model" ? "connections.select_model" : command.kind === "add_agentcard" ? "connections.add_agentcard" : command.kind === "add_tool_source" ? "connections.add_tool_source" : "connections.add", "prepare", command),
    prepareSelectModel: (command) => control("connections.select_model", "prepare", command),
    preparePackageRecipe: (command) => control("packages.recipe", "prepare", command),
    applyConnection: (planId, planDigest, decision, actionId = "connections.add") => control(actionId, "commit", { planId, planDigest, decision }),
    resumeInvocation: (invocationId, continuationId, decision, authorityId) => control("invocations.resume", "resume", { invocationId, continuationId, decision, ...(authorityId ? { authorityId } : {}) }),
    openMcpApp: (artifactId) => control("mcp_apps.open", "present", { artifactId }),
      readMcpAppArtifact: (bridgeToken, artifactId) => control("mcp_apps.read", "query", { bridgeToken, artifactId }),
      openWorkbench: () => Promise.reject(new Error("unsupported_host")),
    openAuthorization: (url) => {
      const opened = window.open(url, "_blank", "noopener,noreferrer");
      if (!opened) throw new Error("Your browser blocked the provider sign-in window. Allow it, then try again.");
    },
    prepareAgent: (command) => control(command.kind === "update" ? "agents.update" : "agents.attach", "prepare", command),
    applyAgent: (planId, planDigest, decision, kind) => control(kind === "update" ? "agents.update" : "agents.attach", "commit", { planId, planDigest, decision }),
    prepareHerdrUpdate: () => control("workbench.update", "prepare", {}),
    applyHerdrUpdate: (planId, planDigest, decision) => control("workbench.update", "commit", { planId, planDigest, decision }),
    searchCatalogue: (query) => control("catalogue.search", "query", query),
    searchPackageSources: (input) => control("packages.sources", "query", input),
    explainPolicy: (query) => control("catalogue.explain_policy", "query", query),
    prepareToolkit: (command) => control("toolkits.configure", "prepare", command),
    applyToolkit: (planId, planDigest, decision) => control("toolkits.configure", "commit", { planId, planDigest, decision }),
    prepareChannel: (command) => control("channels.configure", "prepare", command), applyChannel: (planId, planDigest, decision) => control("channels.configure", "commit", { planId, planDigest, decision }),
    preparePackage: (command) => control("packages.install", "prepare", command),
    applyPackage: (planId, planDigest, decision, recoveryChoice) => {
      const confirmation = { planId, planDigest, decision };
      if (recoveryChoice !== undefined) confirmation.recoveryChoice = recoveryChoice;
      return control("packages.install", "commit", confirmation);
    },
    shareSurface: () => surface?.surfaceSessionId === undefined ? Promise.resolve({ status: "no_target_surface" }) : control("presentation.share_surface", "present", { ...surface, permittedActionIds: ["presentation.reveal"], expiresInMs: 10 * 60 * 1000 }),
    revokeSurface: () => surface?.surfaceSessionId === undefined ? Promise.resolve({ status: "no_target_surface" }) : control("presentation.revoke_surface", "present", surface),
    receivePresentation: () => surface?.surfaceSessionId === undefined ? Promise.resolve({ status: "no_pending" }) : control("presentation.receive", "present", surface),
  };
};

const showBrowserStartupFailure = (error) => {
  const detail = error instanceof Error ? error.message : String(error);
  const message = detail.includes("expired") || detail.includes("session") ? "This browser session is missing or has expired. Run enclavis-connect again to open a fresh session." : "This browser session could not be authorized. Run enclavis-connect again to open a fresh session.";
  const status = document.querySelector("#daemon-status");
  const transport = document.querySelector("#transport");
  const startup = document.querySelector("#startup-error");
  if (status) status.textContent = "Connect needs a fresh browser session";
  if (transport) transport.textContent = "Browser session unavailable";
  if (startup) { startup.textContent = message; startup.hidden = false; }
  for (const selector of ["#connections", "#catalogue", "#agents"]) document.querySelector(selector)?.replaceChildren(document.createTextNode("Unavailable until Connect is opened with a valid browser session"));
  for (const selector of ["#connection-list", "#agent-list", "#approval-list"]) document.querySelector(selector)?.replaceChildren(Object.assign(document.createElement("li"), { textContent: "Unavailable until Connect is opened with a valid browser session" }));
  for (const control of document.querySelectorAll("button, input, select, textarea")) control.disabled = true;
  for (const link of document.querySelectorAll(".home-action")) { link.removeAttribute("href"); link.setAttribute("aria-disabled", "true"); link.tabIndex = -1; }
};
const host = invoke
  ? {
      control: (actionId, operation, input) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId, operation, input } }),
      status: () => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} } }),
      productState: () => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "product_state.get", operation: "query", input: {} } }),
      selectPanel: (view, expectedGeneration, current) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "product_state.patch", operation: "commit", input: { state: { ...current, view }, expectedGeneration } } }),
      lifecycle: (action) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "product.lifecycle", operation: "commit", input: { action } } }),
      signInEnclavis: () => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "enclavis.sign_in", operation: "commit", input: {} } }),
      signOutEnclavis: () => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "enclavis.sign_out", operation: "commit", input: {} } }),
      prepareConnection: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: command.kind === "disconnect" ? "connections.disconnect" : command.kind === "reauthorize" ? "connections.reauthorize" : command.kind === "select_model" ? "connections.select_model" : command.kind === "add_agentcard" ? "connections.add_agentcard" : command.kind === "add_tool_source" ? "connections.add_tool_source" : "connections.add", operation: "prepare", input: command } }),
      prepareSelectModel: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "connections.select_model", operation: "prepare", input: command } }),
      preparePackageRecipe: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.recipe", operation: "prepare", input: command } }),
      applyConnection: (planId, planDigest, decision, actionId = "connections.add") => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId, operation: "commit", input: { planId, planDigest, decision } } }),
      resumeInvocation: (invocationId, continuationId, decision, authorityId) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "invocations.resume", operation: "resume", input: { invocationId, continuationId, decision, ...(authorityId ? { authorityId } : {}) } } }),
      openMcpApp: (artifactId) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "mcp_apps.open", operation: "present", input: { artifactId } } }),
      readMcpAppArtifact: (bridgeToken, artifactId) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "mcp_apps.read", operation: "query", input: { bridgeToken, artifactId } } }),
      openWorkbench: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "workbench.open", operation: "commit", input: command } }),
      openAuthorization: (url) => invoke("connect_open_authorization", { url }),
      prepareAgent: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: command.kind === "update" ? "agents.update" : "agents.attach", operation: "prepare", input: command } }),
      applyAgent: (planId, planDigest, decision, kind) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: kind === "update" ? "agents.update" : "agents.attach", operation: "commit", input: { planId, planDigest, decision } } }),
      prepareHerdrUpdate: () => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "workbench.update", operation: "prepare", input: {} } }),
      applyHerdrUpdate: (planId, planDigest, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "workbench.update", operation: "commit", input: { planId, planDigest, decision } } }),
      searchCatalogue: (query) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "catalogue.search", operation: "query", input: query } }),
      searchPackageSources: (input) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.sources", operation: "query", input } }),
      explainPolicy: (query) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "catalogue.explain_policy", operation: "query", input: query } }),
      prepareToolkit: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "toolkits.configure", operation: "prepare", input: command } }),
      applyToolkit: (planId, planDigest, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "toolkits.configure", operation: "commit", input: { planId, planDigest, decision } } }),
      prepareChannel: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "channels.configure", operation: "prepare", input: command } }), applyChannel: (planId, planDigest, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "channels.configure", operation: "commit", input: { planId, planDigest, decision } } }),
      preparePackage: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.install", operation: "prepare", input: command } }),
      applyPackage: (planId, planDigest, decision, recoveryChoice) => {
        const confirmation = { planId, planDigest, decision };
        if (recoveryChoice !== undefined) confirmation.recoveryChoice = recoveryChoice;
        return invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.install", operation: "commit", input: confirmation } });
      },
      shareSurface: () => Promise.resolve({ status: "unsupported_target" }),
      revokeSurface: () => Promise.resolve({ status: "unsupported_target" }),
      receivePresentation: () => Promise.resolve({ status: "no_target_surface" }),
    }
  : await browserHost().catch((error) => { showBrowserStartupFailure(error); throw error; });
const panelTemplates = Object.freeze({"model":"<section class=\"connect-model\" aria-label=\"Connect a model\">\n        <h2>Connect a model</h2>\n        <p class=\"hint\">Choose a provider and Connect discovers the models it offers. Credentials stay in the macOS keychain and every change is shown for review before it is saved.</p>\n        <form id=\"add-model\" autocomplete=\"off\">\n          <fieldset class=\"model-provider-picker\"><legend>Choose a provider</legend><div id=\"model-provider-options\" class=\"model-provider-options\" role=\"radiogroup\" aria-label=\"Model providers\"></div><p id=\"model-provider-summary\" class=\"hint\">Pick a provider to continue.</p></fieldset>\n          <label id=\"model-authorization-field\">How will you connect?<select id=\"model-credential-kind\"><option value=\"api_key\">Use an API key</option><option value=\"oauth\">Use my subscription</option><option value=\"none\">No credential (local model)</option></select></label>\n          <label id=\"model-api-key-field\" hidden=\"\">API key<input id=\"model-key\" type=\"password\" maxlength=\"4096\" autocomplete=\"off\" placeholder=\"Paste your provider key\"></label>\n          <fieldset id=\"model-oauth-fields\" hidden=\"\"><legend>Subscription authorization</legend><label>Provider profile<select id=\"model-oauth-profile\"><option value=\"codex_subscription\">ChatGPT / Codex subscription</option><option value=\"claude_subscription\">Claude subscription</option></select></label><label>Provider<input id=\"model-oauth-provider\" type=\"text\" maxlength=\"128\"></label><label>Authorization endpoint<input id=\"model-oauth-authorization-endpoint\" type=\"url\" maxlength=\"2048\"></label><label>Token endpoint<input id=\"model-oauth-token-endpoint\" type=\"url\" maxlength=\"2048\"></label><label>Client ID<input id=\"model-oauth-client-id\" type=\"text\" maxlength=\"512\"></label><label>Scopes<input id=\"model-oauth-scopes\" type=\"text\" maxlength=\"2048\"></label><p class=\"hint\">Connect opens the provider's normal browser sign-in, then stores the resulting grant in Keychain.</p></fieldset>\n          <fieldset id=\"model-advanced-fields\" hidden=\"\"><legend>Custom / advanced connection</legend><p class=\"hint\">For a provider not listed above, enter its OpenAI-compatible endpoint; pinning one model is optional.</p><label>Provider<input id=\"model-provider\" type=\"text\" maxlength=\"64\" placeholder=\"Provider name\"></label><label>Endpoint<input id=\"model-endpoint\" type=\"url\" maxlength=\"2048\" placeholder=\"https://api.example.com/v1\"></label><label>Pin one model<span class=\"optional\">optional</span><input id=\"model-name\" type=\"text\" maxlength=\"128\" placeholder=\"Leave blank to discover models\"></label></fieldset>\n          <button id=\"model-review\" type=\"submit\" class=\"primary\">Review this change</button>\n        </form>\n        <div id=\"model-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Connect will make this change.</p>\n          <ul id=\"model-plan-changes\"></ul>\n          <div class=\"plan-actions\">\n            <button id=\"model-approve\" type=\"button\" class=\"primary\">Approve</button>\n            <button id=\"model-cancel\" type=\"button\">Cancel</button>\n          </div>\n        </div>\n        <p id=\"model-message\" class=\"hint\" role=\"status\"></p>\n        <div id=\"model-authorization\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Finish authorization in your system browser.</p>\n          <p class=\"hint\">When the provider says authorization is complete, return here and let Connect finish checking this model.</p>\n          <div class=\"plan-actions\">\n            <a id=\"model-authorization-link\" class=\"button primary\" target=\"_blank\" rel=\"noopener noreferrer\">Open provider sign-in</a>\n            <button id=\"model-authorization-complete\" type=\"button\">I finished authorizing</button>\n          </div>\n        </div>\n      </section>","packages":"<section class=\"connections packages-panel\" id=\"packages-panel\" aria-label=\"Packages\">\n        <h2>Enable Skills or install a Package</h2>\n        <p class=\"hint\">Packages are owned by Connect's Packages module. Connect stages one immutable revision and shows the exact native projection before you approve it.</p>\n        <form id=\"package-install\" autocomplete=\"off\">\n          <label>Package source<select id=\"package-source-kind\"><option value=\"local_directory\">Loose local Skill directory</option><option value=\"claude_plugin_directory\">Claude plugin directory</option><option value=\"external_descriptor\">External Package descriptor file</option></select></label>\n          <label>Package path (absolute local path)<input id=\"package-root\" type=\"text\" required=\"\" placeholder=\"/path/to/package\"></label>\n          <label id=\"package-locator-field\">Source locator<input id=\"package-locator\" type=\"text\" required=\"\" placeholder=\"file:///path/to/package\"></label>\n          <label>Name<input id=\"package-label\" type=\"text\" required=\"\" maxlength=\"128\"></label>\n          <label>License<input id=\"package-license\" type=\"text\" required=\"\" maxlength=\"128\" placeholder=\"MIT\"></label>\n          <label>Desired state<select id=\"package-state\"><option value=\"enabled\">Install &amp; enable</option><option value=\"disabled\">Install disabled</option></select></label>\n          <button id=\"package-review\" type=\"submit\" class=\"primary\">Review Package</button>\n        </form>\n        <div class=\"package-recovery\">\n          <label>Package recovery<select id=\"package-recovery-target\"><option value=\"\">No Package recovery needs attention</option></select></label>\n          <button id=\"package-recovery-review\" type=\"button\">Review Recovery</button>\n        </div>\n        <div class=\"package-recipe-connection\">\n          <label>Installed Connection recipe<select id=\"package-recipe\"><option value=\"\">Choose an enabled Package recipe</option></select></label>\n          <label>Recipe credential<select id=\"package-recipe-credential-kind\"><option value=\"none\">No credential</option><option value=\"api_key\">API key</option><option value=\"oauth\">OAuth</option></select></label>\n          <label id=\"package-recipe-api-key-field\">API key<input id=\"package-recipe-key\" type=\"password\" autocomplete=\"off\"></label>\n          <fieldset id=\"package-recipe-oauth-fields\" hidden=\"\"><legend>OAuth details</legend><label>Provider<input id=\"package-recipe-oauth-provider\" type=\"text\"></label><label>Authorization endpoint<input id=\"package-recipe-oauth-authorization-endpoint\" type=\"url\"></label><label>Token endpoint<input id=\"package-recipe-oauth-token-endpoint\" type=\"url\"></label><label>Client ID<input id=\"package-recipe-oauth-client-id\" type=\"text\"></label><label>Scopes<input id=\"package-recipe-oauth-scopes\" type=\"text\"></label><label>Delivery audience<input id=\"package-recipe-oauth-delivery-audience\" type=\"url\"></label><p class=\"hint\">A Microsoft Package can prefill its source-pinned, non-secret scope hints. You can inspect or change them before Connect opens the normal approval flow.</p></fieldset>\n          <button id=\"package-recipe-review\" type=\"button\">Review Connection</button>\n          <div id=\"package-recipe-plan\" class=\"plan\" hidden=\"\"><p class=\"plan-title\">Connections will make this change.</p><ul id=\"package-recipe-plan-changes\"></ul><div class=\"plan-actions\"><button id=\"package-recipe-approve\" type=\"button\" class=\"primary\">Approve</button><button id=\"package-recipe-cancel\" type=\"button\">Cancel</button></div></div>\n          <p id=\"package-recipe-message\" class=\"hint\" role=\"status\"></p>\n        </div>\n        <div id=\"package-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Packages will make this change.</p>\n          <ul id=\"package-plan-changes\"></ul>\n          <label id=\"package-recovery-choice-field\" hidden=\"\">Recovery outcome<select id=\"package-recovery-choice\"></select></label>\n          <div class=\"plan-actions\"><button id=\"package-approve\" type=\"button\" class=\"primary\">Approve</button><button id=\"package-cancel\" type=\"button\">Cancel</button></div>\n        </div>\n        <p id=\"package-message\" class=\"hint\" role=\"status\"></p>\n      </section>","tool":"<section class=\"connect-tools\" aria-label=\"Connect a tool source\">\n        <h2>Connect a tool source</h2>\n        <p class=\"hint\">Choose the kind of tool source, then give Connect its address. Your key is kept in the macOS keychain on this machine. Connect reads the complete list of tools the source offers, and shows you the exact change before anything is saved.</p>\n        <label>Provider profile<select id=\"tool-provider-profile\"><option value=\"\">Custom source</option><option value=\"google-drive-metadata-v3\">Google Drive \u2014 read file metadata</option><option value=\"google-oauth-v2\">Google OAuth \u2014 basic profile access</option><option value=\"microsoft-graph-v1\">Microsoft Graph \u2014 basic delegated access</option></select></label>\n        <p id=\"tool-provider-profile-summary\" class=\"hint\">A profile fills public protocol and OAuth details. Where Connect has a public desktop client, it prefills it; you can always replace it before reviewing the exact connection.</p>\n        <label>Connection directory<select id=\"tool-preset\"><option value=\"\">Custom address</option></select></label>\n        <p id=\"tool-preset-summary\" class=\"hint\">Choose a source-pinned Package recipe. Setup-required entries remain inert until you provide credentials through the separate reviewed Connection flow; unsupported transports stay visible with their reason.</p>\n        <form id=\"add-tool\" autocomplete=\"off\">\n          <label>Kind<select id=\"tool-protocol\">\n            <option value=\"mcp\">MCP server</option>\n            <option value=\"openapi\">OpenAPI 3.0 or 3.1</option>\n            <option value=\"graphql\">GraphQL</option>\n            <option value=\"discovery\">Google Discovery</option>\n            <option value=\"website\">Governed website (public read-only)</option>\n            <option value=\"custom\">Portable custom manifest</option>\n          </select></label>\n          <label>Address<input id=\"tool-source\" type=\"text\" required=\"\" placeholder=\"http://127.0.0.1:9000/mcp\" maxlength=\"2048\"></label>\n          <label>Name<span class=\"optional\">optional</span><input id=\"tool-name\" type=\"text\" maxlength=\"128\"></label>\n          <label>Authorization<select id=\"tool-credential-kind\">\n            <option value=\"api_key\">API key (optional)</option>\n            <option value=\"none\">No credential</option>\n            <option value=\"oauth\">Sign in with OAuth</option>\n            <option value=\"onepassword\">1Password reference</option>\n            <option value=\"file\">Import local secret file once</option>\n          </select></label>\n          <label>API key<span class=\"optional\">optional</span><input id=\"tool-key\" type=\"password\" maxlength=\"4096\"></label>\n          <fieldset id=\"tool-onepassword-fields\" hidden=\"\"><legend>1Password</legend><p class=\"hint\">Connect reads this item only when needed. It never copies the item into Keychain.</p><label>Secret reference<input id=\"tool-onepassword-reference\" type=\"text\" placeholder=\"op://vault/item/field\"></label><label>Verified 1Password CLI path<input id=\"tool-onepassword-executable\" type=\"text\" placeholder=\"/opt/homebrew/bin/op\"></label><label>Service-account token<span class=\"optional\">optional</span><input id=\"tool-onepassword-token\" type=\"password\"></label></fieldset>\n          <label id=\"tool-file-field\" hidden=\"\">Secret file (absolute path)<input id=\"tool-file-path\" type=\"text\" placeholder=\"/absolute/path/to/secret\"></label>\n          <fieldset id=\"tool-oauth-fields\" hidden=\"\">\n            <legend>OAuth provider settings</legend>\n            <p class=\"hint\">Use the provider's public OAuth application details. Connect opens its system-browser authorization after you approve this change.</p>\n            <label>Provider<input id=\"tool-oauth-provider\" type=\"text\" maxlength=\"128\" autocomplete=\"off\"></label>\n            <label>Authorization endpoint<input id=\"tool-oauth-authorization-endpoint\" type=\"url\" maxlength=\"2048\" autocomplete=\"off\"></label>\n            <label>Token endpoint<input id=\"tool-oauth-token-endpoint\" type=\"url\" maxlength=\"2048\" autocomplete=\"off\"></label>\n            <label>Client ID<input id=\"tool-oauth-client-id\" type=\"text\" maxlength=\"512\" autocomplete=\"off\"></label>\n            <label>Scopes<input id=\"tool-oauth-scopes\" type=\"text\" maxlength=\"2048\" placeholder=\"calendar.readonly profile\" autocomplete=\"off\"></label>\n            <label>API delivery origin<span class=\"optional\">optional</span><input id=\"tool-oauth-delivery-audience\" type=\"url\" maxlength=\"2048\" placeholder=\"https://graph.microsoft.com\" autocomplete=\"off\"></label>\n            <p class=\"hint\">Use only when a reviewed static specification is hosted separately from its API. Connect records this exact origin and will send the OAuth grant nowhere else.</p>\n          </fieldset>\n          <button id=\"tool-review\" type=\"submit\" class=\"primary\">Review this change</button>\n        </form>\n        <div id=\"tool-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Connect will make this change.</p>\n          <ul id=\"tool-plan-changes\"></ul>\n          <div class=\"plan-actions\">\n            <button id=\"tool-approve\" type=\"button\" class=\"primary\">Approve</button>\n            <button id=\"tool-cancel\" type=\"button\">Cancel</button>\n          </div>\n        </div>\n        <p id=\"tool-message\" class=\"hint\" role=\"status\"></p>\n        <div id=\"tool-authorization\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Finish authorization in your system browser.</p>\n          <p class=\"hint\">When the provider says authorization is complete, return here and let Connect finish checking this source.</p>\n          <div class=\"plan-actions\">\n            <a id=\"tool-authorization-link\" class=\"button primary\" target=\"_blank\" rel=\"noopener noreferrer\">Open provider sign-in</a>\n            <button id=\"tool-authorization-complete\" type=\"button\">I finished authorizing</button>\n          </div>\n        </div>\n      </section>","mcp-app":"<section class=\"connections\" aria-label=\"Open an MCP App artifact\">\n        <h2>Open an MCP App</h2>\n        <p class=\"hint\">Paste the immutable artifact ID returned by an agent. Connect opens only a self-contained HTML artifact; it receives no network, filesystem or Connect credentials.</p>\n        <form id=\"open-mcp-app\" autocomplete=\"off\">\n          <label>Artifact ID<input id=\"mcp-app-artifact-id\" type=\"text\" required=\"\" maxlength=\"36\" pattern=\"[0-9a-fA-F-]{36}\" placeholder=\"123e4567-e89b-12d3-a456-426614174000\"></label>\n          <button type=\"submit\" class=\"primary\">Open app</button>\n        </form>\n        <p id=\"mcp-app-message\" class=\"hint\" role=\"status\"></p>\n        <div id=\"mcp-app-host\" hidden=\"\"></div>\n      </section>","agents":"<section class=\"agents\" id=\"agents-panel\" aria-label=\"Your agents\">\n        <h2>Your agents</h2>\n        <p class=\"hint\">Connect changes the agent's own settings so it uses the models and tools above. You see the exact change first. Connect keeps it only if the agent then answers on it, and puts the settings back if it does not.</p>\n        <ul id=\"agent-list\" class=\"row-list\"><li>Loading owner snapshot\u2026</li></ul>\n        <div id=\"agent-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Connect will make this change.</p>\n          <p id=\"agent-plan-generation\" class=\"hint\"></p>\n          <ul id=\"agent-plan-changes\"></ul>\n          <div class=\"plan-actions\">\n            <button id=\"agent-approve\" type=\"button\" class=\"primary\">Approve</button>\n            <button id=\"agent-cancel\" type=\"button\">Cancel</button>\n          </div>\n        </div>\n        <p id=\"agent-message\" class=\"hint\" role=\"status\"></p>\n      </section>","workbench":"<section class=\"connections\" id=\"workbench-panel\" aria-label=\"Workbench\">\n        <h2>Workbench</h2>\n        <p class=\"hint\">Open a connected coding agent in its own focused pane. Connect will offer this only for an exact Herdr and agent combination that can keep the normal attachment grant in control.</p>\n        <p id=\"workbench-status\" class=\"hint\" role=\"status\">Checking Workbench compatibility\u2026</p>\n        <form id=\"workbench-open\" autocomplete=\"off\" hidden=\"\">\n          <label>Connected agent<select id=\"workbench-agent\" required=\"\"><option value=\"\">Choose an attached agent</option></select></label>\n          <button type=\"submit\" class=\"primary\">Choose folder and open agent pane</button>\n        </form>\n        <p id=\"workbench-message\" class=\"hint\" role=\"status\"></p>\n      </section>","toolkits":"<section class=\"connections\" id=\"toolkits-panel\" aria-label=\"Toolkits\">\n        <h2>Toolkits</h2>\n        <p class=\"hint\">A Toolkit is a named tool policy you can use when connecting an agent. Its default controls every tool; ordered rules can make a named connection or operation more restrictive.</p>\n        <ul id=\"toolkit-list\" class=\"row-list\"><li>Loading Toolkits\u2026</li></ul>\n        <form id=\"toolkit-form\" autocomplete=\"off\">\n          <p id=\"toolkit-mode\" class=\"plan-title\">Create a Toolkit</p>\n          <label>Identifier<input id=\"toolkit-slug\" type=\"text\" required=\"\" pattern=\"[a-z][a-z0-9-]{0,127}\" maxlength=\"128\" placeholder=\"engineering\"></label>\n          <label>Name<input id=\"toolkit-label\" type=\"text\" required=\"\" maxlength=\"128\" placeholder=\"Engineering\"></label>\n          <label>Default action<select id=\"toolkit-default-action\"><option value=\"require_approval\">Require approval</option><option value=\"allow\">Allow</option><option value=\"block\">Block</option></select></label>\n          <div class=\"toolkit-rule-actions\"><span class=\"hint\">Rules apply in order. Leave both match fields empty to set a broader exception.</span><button id=\"toolkit-add-rule\" type=\"button\">Add rule</button></div>\n          <div id=\"toolkit-rules\" class=\"toolkit-rules\"></div>\n          <button type=\"submit\" class=\"primary\">Review Toolkit</button>\n          <button id=\"toolkit-reset\" type=\"button\">Clear</button>\n        </form>\n        <div id=\"toolkit-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Connect will make this Toolkit change.</p>\n          <ul id=\"toolkit-plan-changes\"></ul>\n          <div class=\"plan-actions\"><button id=\"toolkit-approve\" type=\"button\" class=\"primary\">Approve</button><button id=\"toolkit-cancel\" type=\"button\">Cancel</button></div>\n        </div>\n        <p id=\"toolkit-message\" class=\"hint\" role=\"status\"></p>\n      </section>"});
const dynamicPanels = document.querySelector("#dynamic-panels");
const panelControllers = { agents: undefined, policyExplanation: undefined, toolkits: undefined };
let selectedPanel;
let productStateGeneration = 0;
let productStateValue = {};
const panelViews = Object.freeze({ "add-model": "model", "packages-panel": "packages", "add-tool": "tool", "open-mcp-app": "mcp-app", "agents-panel": "agents", "workbench-panel": "workbench", "toolkits-panel": "toolkits" });
const canonicalPanel = (value) => panelViews[value] ?? (Object.values(panelViews).includes(value) ? value : undefined);
const panelRoute = () => {
  return canonicalPanel(selectedPanel ?? (window.location.hash || "").slice(1));
};
export const mountPanel = (requestedPanel) => {
  const panel = canonicalPanel(requestedPanel ?? panelRoute());
  if (!dynamicPanels || panel === undefined) return;
  dynamicPanels.innerHTML = panel === "agents" ? `${panelTemplates[panel]}${policyExplanationTemplate}` : panelTemplates[panel];
  if (panel === "agents") { panelControllers.agents?.bind(); panelControllers.policyExplanation?.bind(); }
  if (panel === "toolkits") panelControllers.toolkits?.bind();
  focusPanel();
};
const focusPanel = () => {
  if (!dynamicPanels) return;
  const heading = dynamicPanels.querySelector("h2");
  if (!heading) return;
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: "start", inline: "nearest", behavior: "auto" });
};
try {
  const snapshot = await host.productState();
  if (snapshot?.state?.view) selectedPanel = snapshot.state.view;
  productStateGeneration = snapshot?.generation ?? 0;
  productStateValue = snapshot?.state ?? {};
  mountPanel();
} catch {
  if (dynamicPanels) dynamicPanels.innerHTML = "<p role=\"alert\" class=\"hint\">Connect could not load the selected panel.</p>";
}
window.addEventListener("load", () => {
  if (panelRoute() !== undefined) requestAnimationFrame(focusPanel);
}, { once: true });
const persistPanelSelection = async (view) => {
  try { return await host.selectPanel(view, productStateGeneration, productStateValue); }
  catch (error) {
    if (controlErrorCode(error) !== "product_state_conflict") throw error;
    const current = await host.productState();
    return host.selectPanel(view, current.generation, current.state);
  }
};
document.addEventListener("click", (event) => { const link = event.target.closest?.("a.home-action"); if (!link) return; const view = canonicalPanel(link.hash.slice(1)); if (!view) return; event.preventDefault(); const save = (snapshot) => { selectedPanel = view; productStateGeneration = snapshot.generation; productStateValue = snapshot.state; history.replaceState(null, document.title, window.location.pathname); window.location.reload(); }; void persistPanelSelection(view).then(save).catch(() => { const node = document.querySelector("#dynamic-panels"); if (node) node.insertAdjacentHTML("afterbegin", "<p role=\"alert\" class=\"hint\">The selected panel could not be saved. Please try again.</p>"); }); });
const workbenchPanel = createWorkbenchPanel({ host, failureText });
const status = document.querySelector("#daemon-status");
const providerOptions = document.querySelector("#model-provider-options"); const providerInput = document.querySelector("#model-provider"); const endpointInput = document.querySelector("#model-endpoint"); let selectedModelProvider;
const selectModelProvider = (profile) => {
  selectedModelProvider = profile; if (providerInput) providerInput.value = profile.provider; if (endpointInput) endpointInput.value = profile.endpoint;
  const advanced = document.querySelector("#model-advanced-fields"); if (advanced) advanced.hidden = profile.editable !== true;
  const kind = document.querySelector("#model-credential-kind");
  if (kind) { for (const option of kind.options) option.disabled = !profile.credentialKinds.includes(option.value); kind.value = profile.credentialKind; kind.dispatchEvent(new Event("change", { bubbles: true })); }
  const oauthFields = document.querySelector("#model-oauth-fields");
  const oauthProfile = document.querySelector("#model-oauth-profile");
  if (oauthProfile && profile.oauth) {
    if (![...oauthProfile.options].some((option) => option.value === profile.oauth.subscriptionProfile)) oauthProfile.append(Object.assign(document.createElement("option"), { value: profile.oauth.subscriptionProfile, textContent: "Provider OAuth application" }));
    oauthProfile.value = profile.oauth.subscriptionProfile; document.querySelector("#model-oauth-provider").value = profile.provider;
    document.querySelector("#model-oauth-authorization-endpoint").value = profile.oauth.authorizationEndpoint; document.querySelector("#model-oauth-token-endpoint").value = profile.oauth.tokenEndpoint;
    document.querySelector("#model-oauth-client-id").value = profile.oauth.clientId; document.querySelector("#model-oauth-scopes").value = profile.oauth.scopes; if (oauthFields) oauthFields.dataset.authorizationParameters = JSON.stringify(profile.oauth.authorizationParameters ?? {});
  } else {
    if (oauthProfile) { if (![...oauthProfile.options].some((option) => option.value === "generic_oauth")) oauthProfile.append(Object.assign(document.createElement("option"), { value: "generic_oauth", textContent: "Generic OAuth" })); oauthProfile.value = "generic_oauth"; }
    for (const id of ["#model-oauth-provider", "#model-oauth-authorization-endpoint", "#model-oauth-token-endpoint", "#model-oauth-client-id", "#model-oauth-scopes"]) {
      const field = document.querySelector(id); if (field) field.value = "";
    }
    if (oauthFields) delete oauthFields.dataset.authorizationParameters;
  }
  const summary = document.querySelector("#model-provider-summary"); if (summary) summary.textContent = profile.description;
};
for (const profile of modelProviderProfiles) { const card = Object.assign(document.createElement("button"), { type: "button", textContent: profile.label }); card.addEventListener("click", () => selectModelProvider(profile)); providerOptions?.append(card); }
const defaultProvider = modelProviderProfiles[0]; if (defaultProvider && providerOptions) providerOptions.querySelector("button")?.click();
const transport = document.querySelector("#transport");
const approvalList = document.querySelector("#approval-list");
const approvalMessage = document.querySelector("#approval-message");
const renderApprovals = (items = []) => {
  // The shared panel is absent from narrow DOM harnesses. A missing optional
  // projection must not stop the normal status/connection panels from running.
  if (!approvalList || !approvalMessage) return;
  const signature = JSON.stringify(items.map((item) => [item.authorityId ?? "local", item.invocationId, item.continuationId, item.prompt]));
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
      try { const result = await host.resumeInvocation(item.invocationId, item.continuationId, decision, item.authorityId); approvalMessage.textContent = result.status === "completed" ? "The approved request completed." : result.status === "failed" && result.reason === "permission_denied" ? "The request was denied before it reached the source." : "Connect could not complete that request."; refreshController.reconcile(); }
      catch (error) { approvalMessage.textContent = `Connect could not settle that approval: ${failureText(error)}`; refreshController.reconcile(); }
      finally { approve.disabled = false; deny.disabled = false; }
    };
    approve.addEventListener("click", () => void decide("approve")); deny.addEventListener("click", () => void decide("deny"));
    row.append(prompt, approve, deny); return row;
  }));
};
let refreshCount = 0;
const channelPanel = createChannelPanel({ host, reconcile: () => refreshController.reconcile() });
const enclavisStatus = document.querySelector("#enclavis-account-status");
const enclavisSignIn = document.querySelector("#enclavis-sign-in");
const enclavisSignOut = document.querySelector("#enclavis-sign-out");
const enclavisAuthorizationLink = document.querySelector("#enclavis-authorization-link");
const enclavisAuthorizationKey = "enclavis-connect-account-authorization";
let enclavisSignInOrigin;
let enclavisAuthorization;
let enclavisAuthorizationExpiry;
const clearEnclavisAuthorization = () => {
  enclavisAuthorization = undefined;
  if (enclavisAuthorizationExpiry !== undefined) clearTimeout(enclavisAuthorizationExpiry);
  enclavisAuthorizationExpiry = undefined;
  try { sessionStorage.removeItem(enclavisAuthorizationKey); } catch {}
  if (enclavisAuthorizationLink) { enclavisAuthorizationLink.hidden = true; enclavisAuthorizationLink.removeAttribute("href"); }
};
// Only the deployment's own sign-in page, as named by the daemon: exact origin, path and query keys.
const parseEnclavisAuthorization = (value, signInOrigin) => {
  if (!isJsonRecord(value) || Object.keys(value).sort().join("\0") !== ["authorizationUrl", "expiresAt", "schema"].sort().join("\0") || value.schema !== "EnclavisSignInChallengeV1" || typeof value.authorizationUrl !== "string" || typeof value.expiresAt !== "string" || typeof signInOrigin !== "string") return undefined;
  const expiresAtMs = Date.parse(value.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return undefined;
  try {
    const authorizationUrl = new URL(value.authorizationUrl);
    if (authorizationUrl.origin !== signInOrigin || authorizationUrl.pathname !== "/connect/authorize" || [...authorizationUrl.searchParams.keys()].sort().join("&") !== "authorization_id&state" || !authorizationUrl.searchParams.get("authorization_id") || !authorizationUrl.searchParams.get("state") || authorizationUrl.username || authorizationUrl.password || authorizationUrl.hash) return undefined;
    return { schema: "EnclavisSignInChallengeV1", authorizationUrl: authorizationUrl.toString(), expiresAt: new Date(expiresAtMs).toISOString() };
  } catch { return undefined; }
};
const bindEnclavisAuthorization = (value, signInOrigin, persist = true) => {
  const authorization = parseEnclavisAuthorization(value, signInOrigin);
  clearEnclavisAuthorization();
  if (!authorization || !enclavisAuthorizationLink) return false;
  enclavisAuthorization = authorization;
  enclavisAuthorizationLink.href = authorization.authorizationUrl;
  enclavisAuthorizationLink.hidden = false;
  if (persist) try { sessionStorage.setItem(enclavisAuthorizationKey, JSON.stringify({ schema: authorization.schema, authorizationUrl: authorization.authorizationUrl, expiresAt: authorization.expiresAt })); } catch {}
  enclavisAuthorizationExpiry = setTimeout(() => {
    clearEnclavisAuthorization();
    if (enclavisStatus) enclavisStatus.textContent = "This Enclavis sign-in expired. Start again to continue.";
    if (enclavisSignIn) { enclavisSignIn.textContent = "Restart Enclavis sign-in"; enclavisSignIn.hidden = false; }
  }, Math.min(Date.parse(authorization.expiresAt) - Date.now(), 2_147_483_647));
  return true;
};
const restoreEnclavisAuthorization = (signInOrigin) => {
  if (enclavisAuthorization !== undefined) return true;
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(enclavisAuthorizationKey) ?? "null"); } catch { saved = undefined; }
  return bindEnclavisAuthorization(saved, signInOrigin);
};
const renderEnclavisAccount = (value) => {
  const account = value?.product?.enclavisAccount;
  if (!account) { clearEnclavisAuthorization(); enclavisStatus.textContent = "Hosted Enclavis access is unavailable in this build."; enclavisSignIn.hidden = true; enclavisSignOut.hidden = true; return; }
  enclavisSignInOrigin = account.signInOrigin;
  const hasAuthorization = account.state === "authorizing" && restoreEnclavisAuthorization(enclavisSignInOrigin);
  if (account.state !== "authorizing") clearEnclavisAuthorization();
  const channel = account.channel?.state ? ` · channel ${account.channel.state}` : "";
  enclavisStatus.textContent = account.state === "ready" ? `${account.displayName ? `Signed in as ${account.displayName}` : "Signed in"}${channel}` : account.state === "authorizing" && hasAuthorization ? "Continue sign-in using the link below." : account.state === "authorizing" ? "This sign-in cannot be continued. Start again." : account.state === "reauth_required" ? "Your Enclavis session needs sign-in again." : account.state === "unavailable" ? "The configured Enclavis deployment is not valid." : "Not signed in to Enclavis.";
  enclavisSignIn.textContent = account.state === "authorizing" ? "Restart Enclavis sign-in" : "Sign in to Enclavis";
  enclavisSignIn.hidden = account.state === "ready" || account.state === "unavailable" || account.state === "authorizing" && hasAuthorization;
  enclavisSignOut.hidden = account.state !== "ready" && account.state !== "reauth_required";
};
enclavisSignIn?.addEventListener("click", () => {
  enclavisSignIn.disabled = true;
  clearEnclavisAuthorization();
  void host.signInEnclavis().then((challenge) => {
    if (!bindEnclavisAuthorization(challenge, enclavisSignInOrigin)) throw new Error("Enclavis returned an invalid sign-in challenge.");
    enclavisStatus.textContent = "Continue sign-in using the link below.";
    refreshController.reconcile();
    void Promise.resolve(host.openAuthorization(enclavisAuthorization.authorizationUrl)).catch(() => undefined);
  }).catch((error) => { enclavisStatus.textContent = (controlErrorCode(error) ?? failureText(error)) === "enclavis_signing_out" ? "Enclavis is still signing out. Sign in again once it finishes." : `Enclavis sign-in could not start: ${failureText(error)}`; enclavisSignIn.hidden = false; }).finally(() => { enclavisSignIn.disabled = false; });
});
enclavisAuthorizationLink?.addEventListener("click", (event) => {
  const current = parseEnclavisAuthorization(enclavisAuthorization, enclavisSignInOrigin);
  if (!current) { event.preventDefault(); clearEnclavisAuthorization(); enclavisStatus.textContent = "This Enclavis sign-in expired. Start again to continue."; enclavisSignIn.hidden = false; return; }
  if (invoke) { event.preventDefault(); void Promise.resolve(host.openAuthorization(current.authorizationUrl)).catch((error) => { enclavisStatus.textContent = `Enclavis sign-in could not open: ${failureText(error)}`; }); }
});
enclavisSignOut?.addEventListener("click", () => { enclavisSignOut.disabled = true; clearEnclavisAuthorization(); void host.signOutEnclavis().then(() => refreshController.reconcile()).catch((error) => { enclavisStatus.textContent = `Enclavis sign-out failed: ${failureText(error)}`; }).finally(() => { enclavisSignOut.disabled = false; }); });
const refresh = async () => {
  let frameStatus;
  let projection;
  try {
    const value = await host.status();
    projection = render(value);
    renderEnclavisAccount(value);
    const presentation = await host.receivePresentation();
    if (presentation?.status === "applied" && canonicalPanel(presentation.viewId) === selectedPanel) focusPanel();
    workbenchPanel(value);
    renderApprovals(value.pendingApprovals);
    channelPanel.render(value);
    policyExplanationPanel.setAgents(value.product?.agentAccess?.agents ?? []);
    policyExplanationPanel.setCatalogueRevision(value.product?.catalogue?.authorityRevision);
    // render() replaces the agent rows whenever their projection changes.
    // Rebind after that replacement so a newly rendered Connect button still
    // opens its reviewed plan instead of looking clickable but doing nothing.
    agentPanel.bind();
    if (value.product?.toolkits?.toolkits !== undefined) {
      toolkitPanel.render(value.product.toolkits.toolkits);
      agentPanel.setToolkits(value.product.toolkits.toolkits);
    }
    reflectPanels();
    frameStatus = { kind: "healthy", statusSnapshot: value };
  } catch (error) {
    projection = render();
    renderEnclavisAccount(undefined);
    workbenchPanel(undefined);
    renderApprovals([]);
    channelPanel.render(undefined);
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
panelControllers.toolkits = toolkitPanel;
const surfaceShare = document.querySelector("#surface-share");
const surfaceRevoke = document.querySelector("#surface-revoke");
const surfaceMessage = document.querySelector("#surface-message");
const surfaceResultText = (result) => result?.status === "unsupported_target" || result?.status === "no_target_surface" ? "This window is not a registered browser presentation target." : `Surface sharing ${result?.status ?? "failed"}.`;
surfaceShare?.addEventListener("click", () => {
  surfaceShare.disabled = true;
  void host.shareSurface().then((result) => {
    if (result?.status !== "shared") { surfaceMessage.textContent = surfaceResultText(result); return; }
    surfaceShare.hidden = true;
    if (surfaceRevoke) surfaceRevoke.hidden = false;
    surfaceMessage.textContent = "Surface sharing is active for 10 minutes.";
  }).catch((error) => { surfaceMessage.textContent = `Surface sharing failed: ${failureText(error)}`; }).finally(() => { surfaceShare.disabled = false; });
});
surfaceRevoke?.addEventListener("click", () => {
  surfaceRevoke.disabled = true;
  void host.revokeSurface().then((result) => {
    if (result?.status !== "revoked") { if (surfaceMessage) surfaceMessage.textContent = surfaceResultText(result); return; }
    surfaceRevoke.hidden = true;
    if (surfaceShare) surfaceShare.hidden = false;
    if (surfaceMessage) surfaceMessage.textContent = "Surface sharing has been revoked.";
  }).catch((error) => { if (surfaceMessage) surfaceMessage.textContent = `Surface revocation failed: ${failureText(error)}`; }).finally(() => { surfaceRevoke.disabled = false; });
});
document.querySelector("#stop").addEventListener("click", () => void action("stop", "Stopping connectd…"));
document.querySelector("#uninstall-preserve").addEventListener("click", () => void action("uninstall-preserve", "Removing connectd; keeping local data…", "Remove connectd? The application itself stays in Applications and local data will be kept."));
document.querySelector("#uninstall-remove").addEventListener("click", () => void action("uninstall-remove", "Removing connectd and local data…", "Remove connectd and its local data? The application itself stays in Applications. This cannot be undone."));
document.addEventListener("visibilitychange", () => refreshController.handleVisibilityChange());
window.addEventListener("focus", () => refreshController.handleFocus());
window.addEventListener("blur", () => refreshController.handleBlur());

/** Optional credential-mode fields are absent from narrow host projections. */
const value = (id) => document.querySelector(id)?.value ?? "";
const validAuthorizationUrl = (value) => {
  if (Object.prototype.toString.call(value) !== "[object String]" || value.length === 0) return false;
  try { const parsed = new URL(value); return parsed.protocol === "https:" || parsed.protocol === "http:"; } catch { return false; }
};
const validTerminalResultIdentity = (result, planId, planDigest) => result?.planId === planId && (result.status !== "applied" || result.planDigest === planDigest);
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
  const authorization = document.createElement("div");
  authorization.id = "package-recipe-authorization";
  authorization.className = "plan";
  authorization.hidden = true;
  authorization.innerHTML = '<p class="plan-title">Finish authorization in your system browser.</p><p class="hint">When authorization is complete, return here and let Connect finish the same reviewed recipe.</p><div class="plan-actions"><a id="package-recipe-authorization-link" class="button primary" target="_blank" rel="noopener noreferrer">Open provider sign-in</a><button id="package-recipe-authorization-complete" type="button">I finished authorizing</button></div>';
  message?.after(authorization);
  const authorizationLink = authorization.querySelector("#package-recipe-authorization-link");
  const authorizationComplete = authorization.querySelector("#package-recipe-authorization-complete");
  const recoveryKey = "enclavis-pending-package-recipe-authorization";
  const credentialKind = document.querySelector("#package-recipe-credential-kind");
  const apiKeyField = document.querySelector("#package-recipe-api-key-field");
  const oauthFields = document.querySelector("#package-recipe-oauth-fields");
  if (!select || !review || !planBox || !changes || !message || !approve || !cancel || !credentialKind || !apiKeyField || !oauthFields || host.preparePackageRecipe === undefined) return;
  let pending;
  let activeAnswer;
  let activeReview;
  let pendingAuthorization = false;
  let cleanupPending = false;
  let activeAuthorizationUrl;
  let lifecycleGeneration = 0;
  const clear = () => { pending = undefined; pendingAuthorization = false; cleanupPending = false; activeAuthorizationUrl = undefined; planBox.hidden = true; changes.replaceChildren(); authorization.hidden = true; authorizationLink.href = "#"; try { sessionStorage.removeItem(recoveryKey); } catch {} };
  const applyMicrosoftRecipeHints = () => {
    let recipe;
    try { recipe = JSON.parse(select.value); } catch { return; }
    if (recipe?.setupRequirement !== "microsoft_graph_scope_consent" || !Array.isArray(recipe.scopeHints) || !recipe.scopeHints.every((scope) => Object.prototype.toString.call(scope) === "[object String]")) return;
    credentialKind.value = "oauth";
    credentialKind.dispatchEvent(new Event("change", { bubbles: true }));
    document.querySelector("#package-recipe-oauth-provider").value = "Microsoft Graph";
    document.querySelector("#package-recipe-oauth-authorization-endpoint").value = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
    document.querySelector("#package-recipe-oauth-token-endpoint").value = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
    document.querySelector("#package-recipe-oauth-client-id").value = "";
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
    if (activeReview !== undefined) return;
    if (!select.value) { message.textContent = "Choose an enabled Package recipe first."; return; }
    let reference;
    try { reference = JSON.parse(select.value); } catch { message.textContent = "That Package recipe selection is invalid."; return; }
    const selectedCredential = credential();
    if (selectedCredential === undefined) { message.textContent = value("#package-recipe-credential-kind") === "api_key" ? "Enter an API key before reviewing this recipe." : "Complete the OAuth provider, endpoints, client ID and scopes before reviewing this recipe."; return; }
    const requestId = ++lifecycleGeneration;
    const replacement = { requestId };
    activeReview = replacement;
    void (async () => {
      try {
        if (activeAnswer) {
          message.textContent = "Settling the previous change…";
          const result = await activeAnswer.promise;
          if (result?.status === "authorization_pending") {
            if (!adoptAuthorization(activeAnswer.current, result)) throw new Error("previous authorization did not match its reviewed recipe");
            await cancelAuthorization(activeAnswer.current);
          } else if (!validTerminalResultIdentity(result, activeAnswer.current.planId, activeAnswer.current.planDigest)) {
            throw new Error("previous answer did not match its reviewed recipe");
          }
        }
        if (pendingAuthorization && pending) {
          message.textContent = "Cancelling the previous authorization…";
          await cancelAuthorization(pending);
        }
        if (requestId !== lifecycleGeneration) return;
        clear();
        message.textContent = "Preparing the separate Connection change…";
        const plan = await host.preparePackageRecipe({ packageId: reference.packageId, revision: reference.revision, contributionId: reference.contributionId, credential: selectedCredential });
        if (requestId !== lifecycleGeneration) return;
        if (plan.status !== "ready") { message.textContent = "Connections refused that Package recipe."; return; }
        pending = { planId: plan.planId, planDigest: plan.planDigest };
        changes.replaceChildren(...(plan.changeSummary?.redactedChanges ?? ["Connect the installed Package recipe"] ).map((text) => Object.assign(document.createElement("li"), { textContent: text })));
        planBox.hidden = false; message.textContent = "Review the separate Connection change, then approve it.";
      } catch (error) {
        if (requestId === lifecycleGeneration) message.textContent = `Connections could not prepare that recipe: ${failureText(error)} Recovery is still available.`;
      } finally {
        if (activeReview === replacement) activeReview = undefined;
      }
    })();
  });
  const adoptAuthorization = (current, result) => {
    if (result?.status !== "authorization_pending" || result.planId !== current.planId || result.planDigest !== current.planDigest || !validAuthorizationUrl(result.authorizationUrl)) return false;
    pending = current; pendingAuthorization = true; cleanupPending = false; activeAuthorizationUrl = result.authorizationUrl;
    planBox.hidden = true; authorizationLink.href = "#"; authorization.hidden = false;
    try { sessionStorage.setItem(recoveryKey, JSON.stringify({ planId: current.planId, planDigest: current.planDigest, authorizationUrl: result.authorizationUrl })); } catch {}
    return true;
  };
  const cancelAuthorization = async (current) => {
    let result;
    try { result = await host.applyConnection(current.planId, current.planDigest, "deny", "connections.add_tool_source"); }
    catch (error) { pending = current; pendingAuthorization = true; cleanupPending = true; authorization.hidden = false; throw error; }
    if (result?.status !== "rejected" || result.planId !== current.planId || result.reason !== "owner_denied") {
      pending = current; pendingAuthorization = true; cleanupPending = true; authorization.hidden = false; throw new Error("owner did not confirm authorization cleanup");
    }
    clear();
    return result;
  };
  const decide = async (decision, { openAuthorization = false } = {}) => {
    if (activeReview !== undefined || !pending || activeAnswer) return;
    const current = pending;
    const requestId = ++lifecycleGeneration;
    const tracked = { current, promise: host.applyConnection(current.planId, current.planDigest, decision, "connections.add_tool_source"), requestId };
    activeAnswer = tracked;
    approve.disabled = true; cancel.disabled = true;
    pending = undefined;
    message.textContent = decision === "approve" ? "Saving this change…" : "Cancelling…";
    try {
      const result = await tracked.promise;
      if (result.status === "authorization_pending") {
        if (!adoptAuthorization(current, result)) throw new Error("authorization result did not match the reviewed recipe");
        message.textContent = "Authorize this source in your system browser, then return here.";
        if (openAuthorization && requestId === lifecycleGeneration) try { await host.openAuthorization(activeAuthorizationUrl); } catch (error) { message.textContent = `Connect could not open provider sign-in: ${failureText(error)} Use the link above instead.`; }
        return;
      }
      if (requestId !== lifecycleGeneration || !validTerminalResultIdentity(result, current.planId, current.planDigest)) throw new Error("that answer was about a different recipe");
      if (result.status === "rejected" && result.reason !== "owner_denied") { pending = current; planBox.hidden = false; message.textContent = "Connections refused that Package recipe."; return; }
      clear(); message.textContent = result.status === "applied" ? "Package recipe connected." : "Nothing was changed.";
    } catch (error) { pending = current; if (!pendingAuthorization) planBox.hidden = false; if (requestId === lifecycleGeneration) message.textContent = `Connections could not settle that recipe: ${failureText(error)} Recovery is still available.`; }
    finally { if (activeAnswer === tracked) activeAnswer = undefined; approve.disabled = false; cancel.disabled = false; }
  };
  approve.addEventListener("click", () => decide("approve", { openAuthorization: true }));
  authorizationComplete.addEventListener("click", () => void decide(cleanupPending ? "deny" : "approve"));
  authorizationLink.addEventListener("click", (event) => { event.preventDefault(); if (!activeAuthorizationUrl) return; void Promise.resolve(host.openAuthorization(activeAuthorizationUrl)).catch((error) => { message.textContent = `Connect could not open provider sign-in: ${failureText(error)}`; }); });
  cancel.addEventListener("click", () => void decide("deny"));
  try {
    const saved = JSON.parse(sessionStorage.getItem(recoveryKey) ?? "null");
    if (saved?.planId && saved?.planDigest && saved?.authorizationUrl) void host.status().then((current) => {
      const durable = current.product?.connections?.pendingAuthorizations?.find((entry) => entry.planId === saved.planId && entry.planDigest === saved.planDigest && (entry.state === "authorization_pending" || entry.state === "authorized" || entry.state === "cleanup_pending"));
      if (!durable || !validAuthorizationUrl(saved.authorizationUrl)) { sessionStorage.removeItem(recoveryKey); return; }
      pending = { planId: saved.planId, planDigest: saved.planDigest }; pendingAuthorization = true; cleanupPending = durable.state === "cleanup_pending"; activeAuthorizationUrl = saved.authorizationUrl; authorizationLink.href = "#"; authorization.hidden = false; message.textContent = cleanupPending ? "Connect still needs to finish authorization cleanup; continue here to retry it." : durable.state === "authorized" ? "Authorization is complete. Continue here to finish this reviewed recipe." : "Authorization is still waiting. Finish it in your system browser, then continue here.";
    }).catch(() => undefined);
  } catch { try { sessionStorage.removeItem(recoveryKey); } catch {} }
};

const handoffGeneratedPackage = async (command, trigger) => {
  if (trigger) trigger.disabled = true;
  const showFailure = (error) => {
    const message = document.querySelector("#tool-message") ?? document.querySelector("#package-message") ?? document.querySelector("#dynamic-panels");
    if (message) message.textContent = `The Packages view could not be opened: ${failureText(error)}`;
    if (trigger) trigger.disabled = false;
  };
  try {
    const snapshot = await persistPanelSelection("packages");
    selectedPanel = "packages";
    productStateGeneration = snapshot.generation;
    productStateValue = snapshot.state;
    mountPanel("packages");
    reflectPackageWork = packagePanel();
    packageRecipePanel();
    await refresh();
    reflectPackageWork.prepare(command);
    focusPanel();
  } catch (error) {
    showFailure(error);
  }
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
  let pendingAuthorization = false;
  let activeAuthorizationUrl;
  let activeAnswer;
  let cleanupPending = false;
  let lifecycleGeneration = 0;
  let activeReview;

  const clearPlan = () => {
    pending = undefined;
    pendingAuthorization = false;
    cleanupPending = false;
    activeAuthorizationUrl = undefined;
    planBox.hidden = true;
    changes.replaceChildren();
    if (authorization) authorization.hidden = true;
    if (authorizationLink) authorizationLink.removeAttribute("href");
    try { sessionStorage.removeItem(recoveryKey); } catch {}
  };

  const showPlan = (plan) => {
    pending = plan;
    approve.disabled = false;
    cancel.disabled = false;
    changes.replaceChildren(...plan.changeSummary.redactedChanges.map((line) => {
      const item = document.createElement("li");
      item.textContent = line;
      return item;
    }));
    planBox.hidden = false;
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    // Claim the replacement review before yielding. A second submit in the
    // same turn must not join the first one's settlement or prepare another
    // change from the same form state.
    if (activeReview !== undefined) return;
    const requestId = ++lifecycleGeneration;
    const replacement = { requestId };
    activeReview = replacement;
    void (async () => {
      try {
        const inFlight = activeAnswer;
        if (inFlight) {
          message.textContent = "Settling the previous change…";
          try { await settleActiveAnswerForReview(inFlight); }
          catch (error) { if (requestId === lifecycleGeneration) message.textContent = `Connect could not settle the previous change: ${failureText(error)} Recovery is still available.`; return; }
        }
        const supersededAuthorization = pendingAuthorization ? pending : undefined;
        if (supersededAuthorization) {
          message.textContent = "Cancelling the previous authorization…";
          try { await cancelAuthorization(supersededAuthorization); }
          catch (error) { if (requestId === lifecycleGeneration) message.textContent = `Connect could not cancel the previous authorization: ${failureText(error)} Recovery is still available.`; return; }
        }
        if (requestId !== lifecycleGeneration) return;
        clearPlan();
        message.textContent = "Preparing this change…";
        review.disabled = true;
        const plan = await host.prepareConnection({ ...draft(), credential: credential() });
        // connectd now holds the key for this one pending change, so the page drops it.
        if (secret) secret.value = "";
        if (serviceToken) serviceToken.value = "";
        if (requestId !== lifecycleGeneration) return;
        if (plan.status !== "ready") { message.textContent = rejectionText[plan.reason] ?? "Connect refused that change."; return; }
        message.textContent = "";
        showPlan(plan);
      } catch (error) {
        if (requestId === lifecycleGeneration) message.textContent = `Connect could not prepare that change: ${failureText(error)}`;
      } finally {
        review.disabled = false;
        if (activeReview === replacement) activeReview = undefined;
      }
    })();
  });

  const ownAuthorization = (current, result) => {
    if (result?.status !== "authorization_pending" || result.planId !== current.planId || result.planDigest !== current.planDigest || !validAuthorizationUrl(result.authorizationUrl)) return false;
    pending = { planId: current.planId, planDigest: current.planDigest };
    pendingAuthorization = true;
    cleanupPending = false;
    activeAuthorizationUrl = result.authorizationUrl;
    planBox.hidden = true;
    if (authorization && authorizationLink) {
      authorizationLink.href = "#";
      authorization.hidden = false;
    }
    try { sessionStorage.setItem(recoveryKey, JSON.stringify({ planId: current.planId, planDigest: current.planDigest, authorizationUrl: result.authorizationUrl })); } catch {}
    return true;
  };

  const cancelAuthorization = async (current) => {
    let result;
    try { result = await host.applyConnection(current.planId, current.planDigest, "deny"); }
    catch (error) { pending = current; cleanupPending = true; if (authorization) authorization.hidden = false; throw error; }
    if (result?.status !== "rejected" || result.planId !== current.planId || result.reason !== "owner_denied") {
      pending = current; cleanupPending = true; if (authorization) authorization.hidden = false;
      throw new Error("owner did not confirm authorization cleanup");
    }
    clearPlan();
    return result;
  };

  // A review can arrive while an earlier approve is still in flight. The
  // earlier answer remains authoritative until it settles: if it creates an
  // OAuth challenge, adopt that exact challenge and explicitly deny it before
  // the replacement review is prepared.
  const settleActiveAnswerForReview = async (inFlight) => {
    const result = await inFlight.promise;
    if (result?.status === "authorization_pending" && !ownAuthorization(inFlight.current, result)) {
      throw new Error("previous authorization did not match its reviewed change");
    }
    if (result?.status !== "authorization_pending" && !validTerminalResultIdentity(result, inFlight.current.planId, inFlight.current.planDigest)) {
      throw new Error("previous answer did not match its reviewed change");
    }
    const samePending = pending?.planId === inFlight.current.planId && pending?.planDigest === inFlight.current.planDigest;
    if (samePending && (result?.status === "authorization_pending" || pendingAuthorization)) {
      await cancelAuthorization(inFlight.current);
    }
    return result;
  };

  // One answer settles one plan. Both buttons stay on screen while the first
  // answer is being carried out, so a second one is refused here rather than
  // sent.
  const decide = async (decision, { openAuthorization = false } = {}) => {
    if (activeReview !== undefined || !pending || (activeAnswer?.current.planId === pending.planId && activeAnswer?.current.planDigest === pending.planDigest)) return;
    const requestId = ++lifecycleGeneration;
    const current = { planId: pending.planId, planDigest: pending.planDigest };
    const { planId, planDigest } = current;
    let tracked;
    const promise = host.applyConnection(planId, planDigest, decision);
    tracked = { current, promise, requestId };
    activeAnswer = tracked;
    approve.disabled = true;
    cancel.disabled = true;
    message.textContent = decision === "approve" ? "Saving this change…" : "Cancelling…";
    try {
      const result = await promise;
      if (result.status === "authorization_pending") {
        if (!ownAuthorization(current, result)) throw new Error("authorization result did not match the reviewed change");
        message.textContent = `Authorize ${result.operationId ? "this source" : "the provider"} in your system browser, then return here.`;
        if (openAuthorization && requestId === lifecycleGeneration && activeAnswer === tracked) void (async () => {
          try { await host.openAuthorization(result.authorizationUrl); }
          catch (error) { if (requestId === lifecycleGeneration) message.textContent = `Connect could not open provider sign-in: ${failureText(error)} Use the link above instead.`; }
        })();
        return;
      }
      if (requestId !== lifecycleGeneration) return;
      // The answer must be about the change that was on screen. Anything else is
      // not this approval, whatever it says about itself.
      if (!validTerminalResultIdentity(result, planId, planDigest)) {
        clearPlan();
        message.textContent = "That answer was about a different change. Review this one again.";
        return;
      }
      if (result.status === "rejected") {
        let durable;
        try { durable = (await host.status()).product?.connections?.pendingAuthorizations?.find((entry) => entry.planId === planId && entry.planDigest === planDigest && (entry.state === "authorization_pending" || entry.state === "authorized" || entry.state === "cleanup_pending")); } catch { durable = true; }
        if (durable) {
          pending = current; cleanupPending = durable !== true && durable.state === "cleanup_pending";
          pendingAuthorization = true;
          planBox.hidden = true;
          if (authorization) authorization.hidden = false;
          message.textContent = cleanupPending ? "Connect still needs to finish authorization cleanup. Continue here to retry it." : "Authorization is still active. Continue here to finish it.";
          return;
        }
      }
      clearPlan();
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
      if (requestId === lifecycleGeneration) message.textContent = `Connect lost the answer to that change: ${failureText(error)}. Check Connections above before trying again.`;
      refreshController.reconcile();
    } finally {
      if (activeAnswer === tracked) {
        activeAnswer = undefined;
        approve.disabled = false;
        cancel.disabled = false;
      }
    }
  };

  approve.addEventListener("click", () => void decide("approve", { openAuthorization: true }));
  cancel.addEventListener("click", () => void decide("deny"));
  authorizationComplete?.addEventListener("click", () => void decide(cleanupPending ? "deny" : "approve"));
  authorizationLink?.addEventListener("click", (event) => {
    event.preventDefault();
    if (!activeAuthorizationUrl) return;
    void Promise.resolve(host.openAuthorization(activeAuthorizationUrl)).catch((error) => { message.textContent = `Connect could not open provider sign-in: ${failureText(error)}`; });
  });

  try {
    const saved = JSON.parse(sessionStorage.getItem(recoveryKey) ?? "null");
    if (saved?.planId && saved?.planDigest && saved?.authorizationUrl && authorization && authorizationLink) {
      void host.status().then((status) => {
        const durableAuthorization = status.product?.connections?.pendingAuthorizations?.find((entry) => entry.planId === saved.planId && entry.planDigest === saved.planDigest && (entry.state === "authorization_pending" || entry.state === "authorized" || entry.state === "cleanup_pending"));
        if (!durableAuthorization || !validAuthorizationUrl(saved.authorizationUrl)) { sessionStorage.removeItem(recoveryKey); return; }
        pending = { planId: saved.planId, planDigest: saved.planDigest };
        pendingAuthorization = true;
        cleanupPending = durableAuthorization.state === "cleanup_pending";
        activeAuthorizationUrl = saved.authorizationUrl;
        authorizationLink.href = "#";
        authorization.hidden = false;
        message.textContent = cleanupPending ? "Connect still needs to finish authorization cleanup; continue here to retry it." : durableAuthorization.state === "authorized" ? "Authorization is complete. Continue here to finish this reviewed change." : "Authorization is still waiting. Finish it in your system browser, then continue here.";
      }).catch(() => undefined);
    }
  } catch { try { sessionStorage.removeItem(recoveryKey); } catch {} }
};

const named = (id) => { const name = value(id).trim(); return name ? { label: name } : {}; };
/** @type {Readonly<Record<string, string>> | undefined} */
let selectedToolAuthorizationParameters;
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
    try {
      const parameters = JSON.parse(rawParameters);
      const profileParameters = oauthSubscriptionProfiles[credential.subscriptionProfile]?.oauth?.authorizationParameters;
      const selected = isJsonRecord(parameters) && Object.keys(parameters).length > 0 ? parameters : profileParameters;
      if (selected) credential.authorizationParameters = selected;
    } catch { /* invalid optional parameters stay absent */ }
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
    const draft = { kind: "add_model", provider: value("#model-provider").trim(), endpoint: value("#model-endpoint").trim() };
    if (name) Object.assign(draft, { label: name, modelKey: name });
    if (selectedModelProvider?.wireProfile) Object.assign(draft, { wireProfile: selectedModelProvider.wireProfile });
    return draft;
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
    const credential = {
      kind: "oauth",
      provider: value("#tool-oauth-provider").trim(),
      authorizationEndpoint: value("#tool-oauth-authorization-endpoint").trim(),
      tokenEndpoint: value("#tool-oauth-token-endpoint").trim(),
      clientId: value("#tool-oauth-client-id").trim(),
      scopes: value("#tool-oauth-scopes").split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean),
    };
    if (selectedToolAuthorizationParameters) credential.authorizationParameters = selectedToolAuthorizationParameters;
    const deliveryAudience = value("#tool-oauth-delivery-audience").trim();
    if (deliveryAudience) credential.deliveryAudience = deliveryAudience;
    return credential;
  },
});
mountAgentCardPanel({ connectPanel, named, value });
setupDesktopSourcePickers({
  host,
  failureText,
  handoffGeneratedPackage,
  setToolAuthorizationParameters: (value) => { selectedToolAuthorizationParameters = value; },
});
reflectCredential("model");
reflectCredential("tool");
const agentPanel = createAgentPanel({ host, failureText, rejectionText: agentRejectionText, reconcile: () => refreshController.reconcile() });
panelControllers.agents = agentPanel;
const policyExplanationPanel = createPolicyExplanationPanel({ host, failureText });
panelControllers.policyExplanation = policyExplanationPanel;

const reflectConnectionWork = createConnectionPanel({ host, failureText, disconnectRejectionText, validAuthorizationUrl, validTerminalResultIdentity, refreshController });
const reflectAgentWork = agentPanel.reflect;
let reflectPackageWork = packagePanel();
// Every refresh rebuilds the rows, so both panels put back what they were
// showing about work that is still going on.
const reflectPanels = () => { reflectConnectionWork(); reflectAgentWork(); reflectPackageWork(); };

for (const actionLink of document.querySelectorAll?.(".home-action[data-package-state]") ?? []) actionLink.addEventListener("click", () => {
  const state = actionLink.dataset.packageState;
  const picker = document.querySelector("#package-state");
  if (picker && (state === "enabled" || state === "disabled")) picker.value = state;
});

refreshController.start();
