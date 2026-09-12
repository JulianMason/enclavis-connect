import { createVisibleRefreshController } from "./refresh-controller.js";
import { createAgentPanel, createPolicyExplanationPanel, isJsonRecord, mcpAppReadRequest, policyExplanationTemplate, validMcpApp, validMcpAppArtifact } from "./render.js";
import { modelProviderProfiles, oauthSubscriptionProfiles, createPackagePanel, createToolkitPanel } from "./render.js";
import { render } from "./render.js";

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
    prepareConnection: (command) => control(command.kind === "disconnect" ? "connections.disconnect" : command.kind === "reauthorize" ? "connections.reauthorize" : command.kind === "select_model" ? "connections.select_model" : command.kind === "add_tool_source" ? "connections.add_tool_source" : "connections.add", "prepare", command),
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
    searchCatalogue: (query) => control("catalogue.search", "query", query),
    searchPackageSources: (input) => control("packages.sources", "query", input),
    explainPolicy: (query) => control("catalogue.explain_policy", "query", query),
    prepareToolkit: (command) => control("toolkits.configure", "prepare", command),
    applyToolkit: (planId, planDigest, decision) => control("toolkits.configure", "commit", { planId, planDigest, decision }),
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
      prepareConnection: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: command.kind === "disconnect" ? "connections.disconnect" : command.kind === "reauthorize" ? "connections.reauthorize" : command.kind === "select_model" ? "connections.select_model" : command.kind === "add_tool_source" ? "connections.add_tool_source" : "connections.add", operation: "prepare", input: command } }),
      prepareSelectModel: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "connections.select_model", operation: "prepare", input: command } }),
      preparePackageRecipe: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.recipe", operation: "prepare", input: command } }),
      applyConnection: (planId, planDigest, decision, actionId = "connections.add") => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId, operation: "commit", input: { planId, planDigest, decision } } }),
      resumeInvocation: (invocationId, continuationId, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "invocations.resume", operation: "commit", input: { invocationId, continuationId, decision } } }),
      openMcpApp: (artifactId) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "mcp_apps.open", operation: "present", input: { artifactId } } }),
      readMcpAppArtifact: (bridgeToken, artifactId) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "mcp_apps.read", operation: "query", input: { bridgeToken, artifactId } } }),
      openWorkbench: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "workbench.open", operation: "commit", input: command } }),
      openAuthorization: (url) => invoke("connect_open_authorization", { url }),
      prepareAgent: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "agents.attach", operation: "prepare", input: command } }),
      applyAgent: (planId, planDigest, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "agents.attach", operation: "commit", input: { planId, planDigest, decision } } }),
      searchCatalogue: (query) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "catalogue.search", operation: "query", input: query } }),
      searchPackageSources: (input) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.sources", operation: "query", input } }),
      explainPolicy: (query) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "catalogue.explain_policy", operation: "query", input: query } }),
      prepareToolkit: (command) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "toolkits.configure", operation: "prepare", input: command } }),
      applyToolkit: (planId, planDigest, decision) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "toolkits.configure", operation: "commit", input: { planId, planDigest, decision } } }),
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
const panelTemplates = Object.freeze({"model":"<section class=\"connect-model\" aria-label=\"Connect a model\">\n        <h2>Connect a model</h2>\n        <p class=\"hint\">Choose a provider and Connect discovers the models it offers. Credentials stay in the macOS keychain and every change is shown for review before it is saved.</p>\n        <form id=\"add-model\" autocomplete=\"off\">\n          <fieldset class=\"model-provider-picker\"><legend>Choose a provider</legend><div id=\"model-provider-options\" class=\"model-provider-options\" role=\"radiogroup\" aria-label=\"Model providers\"></div><p id=\"model-provider-summary\" class=\"hint\">Pick a provider to continue.</p></fieldset>\n          <label id=\"model-authorization-field\">How will you connect?<select id=\"model-credential-kind\"><option value=\"api_key\">Use an API key</option><option value=\"oauth\">Use my subscription</option><option value=\"none\">No credential (local model)</option></select></label>\n          <label id=\"model-api-key-field\" hidden=\"\">API key<input id=\"model-key\" type=\"password\" maxlength=\"4096\" autocomplete=\"off\" placeholder=\"Paste your provider key\"></label>\n          <fieldset id=\"model-oauth-fields\" hidden=\"\"><legend>Subscription authorization</legend><label>Provider profile<select id=\"model-oauth-profile\"><option value=\"codex_subscription\">ChatGPT / Codex subscription</option><option value=\"claude_subscription\">Claude subscription</option></select></label><label>Provider<input id=\"model-oauth-provider\" type=\"text\" maxlength=\"128\"></label><label>Authorization endpoint<input id=\"model-oauth-authorization-endpoint\" type=\"url\" maxlength=\"2048\"></label><label>Token endpoint<input id=\"model-oauth-token-endpoint\" type=\"url\" maxlength=\"2048\"></label><label>Client ID<input id=\"model-oauth-client-id\" type=\"text\" maxlength=\"512\"></label><label>Scopes<input id=\"model-oauth-scopes\" type=\"text\" maxlength=\"2048\"></label><p class=\"hint\">Connect opens the provider's normal browser sign-in, then stores the resulting grant in Keychain.</p></fieldset>\n          <fieldset id=\"model-advanced-fields\" hidden=\"\"><legend>Custom / advanced connection</legend><p class=\"hint\">For a provider not listed above, enter its OpenAI-compatible endpoint; pinning one model is optional.</p><label>Provider<input id=\"model-provider\" type=\"text\" maxlength=\"64\" placeholder=\"Provider name\"></label><label>Endpoint<input id=\"model-endpoint\" type=\"url\" maxlength=\"2048\" placeholder=\"https://api.example.com/v1\"></label><label>Pin one model<span class=\"optional\">optional</span><input id=\"model-name\" type=\"text\" maxlength=\"128\" placeholder=\"Leave blank to discover models\"></label></fieldset>\n          <button id=\"model-review\" type=\"submit\" class=\"primary\">Review this change</button>\n        </form>\n        <div id=\"model-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Connect will make this change.</p>\n          <ul id=\"model-plan-changes\"></ul>\n          <div class=\"plan-actions\">\n            <button id=\"model-approve\" type=\"button\" class=\"primary\">Approve</button>\n            <button id=\"model-cancel\" type=\"button\">Cancel</button>\n          </div>\n        </div>\n        <p id=\"model-message\" class=\"hint\" role=\"status\"></p>\n        <div id=\"model-authorization\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Finish authorization in your system browser.</p>\n          <p class=\"hint\">When the provider says authorization is complete, return here and let Connect finish checking this model.</p>\n          <div class=\"plan-actions\">\n            <a id=\"model-authorization-link\" class=\"button primary\" target=\"_blank\" rel=\"noopener noreferrer\">Open provider sign-in</a>\n            <button id=\"model-authorization-complete\" type=\"button\">I finished authorizing</button>\n          </div>\n        </div>\n      </section>","packages":"<section class=\"connections packages-panel\" id=\"packages-panel\" aria-label=\"Packages\">\n        <h2>Enable Skills or install a Package</h2>\n        <p class=\"hint\">Packages are owned by Connect's Packages module. Connect stages one immutable revision and shows the exact native projection before you approve it.</p>\n        <form id=\"package-install\" autocomplete=\"off\">\n          <label>Package source<select id=\"package-source-kind\"><option value=\"local_directory\">Loose local Skill directory</option><option value=\"claude_plugin_directory\">Claude plugin directory</option><option value=\"external_descriptor\">External Package descriptor file</option></select></label>\n          <label>Package path (absolute local path)<input id=\"package-root\" type=\"text\" required=\"\" placeholder=\"/path/to/package\"></label>\n          <label id=\"package-locator-field\">Source locator<input id=\"package-locator\" type=\"text\" required=\"\" placeholder=\"file:///path/to/package\"></label>\n          <label>Name<input id=\"package-label\" type=\"text\" required=\"\" maxlength=\"128\"></label>\n          <label>License<input id=\"package-license\" type=\"text\" required=\"\" maxlength=\"128\" placeholder=\"MIT\"></label>\n          <label>Desired state<select id=\"package-state\"><option value=\"enabled\">Install &amp; enable</option><option value=\"disabled\">Install disabled</option></select></label>\n          <button id=\"package-review\" type=\"submit\" class=\"primary\">Review Package</button>\n        </form>\n        <div class=\"package-recovery\">\n          <label>Package recovery<select id=\"package-recovery-target\"><option value=\"\">No Package recovery needs attention</option></select></label>\n          <button id=\"package-recovery-review\" type=\"button\">Review Recovery</button>\n        </div>\n        <div class=\"package-recipe-connection\">\n          <label>Installed Connection recipe<select id=\"package-recipe\"><option value=\"\">Choose an enabled Package recipe</option></select></label>\n          <label>Recipe credential<select id=\"package-recipe-credential-kind\"><option value=\"none\">No credential</option><option value=\"api_key\">API key</option><option value=\"oauth\">OAuth</option></select></label>\n          <label id=\"package-recipe-api-key-field\">API key<input id=\"package-recipe-key\" type=\"password\" autocomplete=\"off\"></label>\n          <fieldset id=\"package-recipe-oauth-fields\" hidden=\"\"><legend>OAuth details</legend><label>Provider<input id=\"package-recipe-oauth-provider\" type=\"text\"></label><label>Authorization endpoint<input id=\"package-recipe-oauth-authorization-endpoint\" type=\"url\"></label><label>Token endpoint<input id=\"package-recipe-oauth-token-endpoint\" type=\"url\"></label><label>Client ID<input id=\"package-recipe-oauth-client-id\" type=\"text\"></label><label>Scopes<input id=\"package-recipe-oauth-scopes\" type=\"text\"></label><label>Delivery audience<input id=\"package-recipe-oauth-delivery-audience\" type=\"url\"></label><p class=\"hint\">A Microsoft Package can prefill its source-pinned, non-secret scope hints. You can inspect or change them before Connect opens the normal approval flow.</p></fieldset>\n          <button id=\"package-recipe-review\" type=\"button\">Review Connection</button>\n          <div id=\"package-recipe-plan\" class=\"plan\" hidden=\"\"><p class=\"plan-title\">Connections will make this change.</p><ul id=\"package-recipe-plan-changes\"></ul><div class=\"plan-actions\"><button id=\"package-recipe-approve\" type=\"button\" class=\"primary\">Approve</button><button id=\"package-recipe-cancel\" type=\"button\">Cancel</button></div></div>\n          <p id=\"package-recipe-message\" class=\"hint\" role=\"status\"></p>\n        </div>\n        <div id=\"package-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Packages will make this change.</p>\n          <ul id=\"package-plan-changes\"></ul>\n          <label id=\"package-recovery-choice-field\" hidden=\"\">Recovery outcome<select id=\"package-recovery-choice\"></select></label>\n          <div class=\"plan-actions\"><button id=\"package-approve\" type=\"button\" class=\"primary\">Approve</button><button id=\"package-cancel\" type=\"button\">Cancel</button></div>\n        </div>\n        <p id=\"package-message\" class=\"hint\" role=\"status\"></p>\n      </section>","tool":"<section class=\"connect-tools\" aria-label=\"Connect a tool source\">\n        <h2>Connect a tool source</h2>\n        <p class=\"hint\">Choose the kind of tool source, then give Connect its address. Your key is kept in the macOS keychain on this machine. Connect reads the complete list of tools the source offers, and shows you the exact change before anything is saved.</p>\n        <label>Provider profile<select id=\"tool-provider-profile\"><option value=\"\">Custom source</option><option value=\"google-drive-metadata-v3\">Google Drive \u2014 read file metadata</option><option value=\"google-oauth-v2\">Google OAuth \u2014 basic profile access</option><option value=\"microsoft-graph-v1\">Microsoft Graph \u2014 basic delegated access</option></select></label>\n        <p id=\"tool-provider-profile-summary\" class=\"hint\">A profile fills public protocol and OAuth details. Where Connect has a public desktop client, it prefills it; you can always replace it before reviewing the exact connection.</p>\n        <label>Connection directory<select id=\"tool-preset\"><option value=\"\">Custom address</option></select></label>\n        <p id=\"tool-preset-summary\" class=\"hint\">Choose a supported preset to fill the ordinary connection form. Entries that still need a Connect-owned OAuth flow or local-stdio adapter are shown but cannot be selected.</p>\n        <form id=\"add-tool\" autocomplete=\"off\">\n          <label>Kind<select id=\"tool-protocol\">\n            <option value=\"mcp\">MCP server</option>\n            <option value=\"openapi\">OpenAPI 3.0 or 3.1</option>\n            <option value=\"graphql\">GraphQL</option>\n            <option value=\"discovery\">Google Discovery</option>\n            <option value=\"website\">Governed website (public read-only)</option>\n            <option value=\"custom\">Portable custom manifest</option>\n          </select></label>\n          <label>Address<input id=\"tool-source\" type=\"text\" required=\"\" placeholder=\"http://127.0.0.1:9000/mcp\" maxlength=\"2048\"></label>\n          <label>Name<span class=\"optional\">optional</span><input id=\"tool-name\" type=\"text\" maxlength=\"128\"></label>\n          <label>Authorization<select id=\"tool-credential-kind\">\n            <option value=\"api_key\">API key (optional)</option>\n            <option value=\"none\">No credential</option>\n            <option value=\"oauth\">Sign in with OAuth</option>\n            <option value=\"onepassword\">1Password reference</option>\n            <option value=\"file\">Import local secret file once</option>\n          </select></label>\n          <label>API key<span class=\"optional\">optional</span><input id=\"tool-key\" type=\"password\" maxlength=\"4096\"></label>\n          <fieldset id=\"tool-onepassword-fields\" hidden=\"\"><legend>1Password</legend><p class=\"hint\">Connect reads this item only when needed. It never copies the item into Keychain.</p><label>Secret reference<input id=\"tool-onepassword-reference\" type=\"text\" placeholder=\"op://vault/item/field\"></label><label>Verified 1Password CLI path<input id=\"tool-onepassword-executable\" type=\"text\" placeholder=\"/opt/homebrew/bin/op\"></label><label>Service-account token<span class=\"optional\">optional</span><input id=\"tool-onepassword-token\" type=\"password\"></label></fieldset>\n          <label id=\"tool-file-field\" hidden=\"\">Secret file (absolute path)<input id=\"tool-file-path\" type=\"text\" placeholder=\"/absolute/path/to/secret\"></label>\n          <fieldset id=\"tool-oauth-fields\" hidden=\"\">\n            <legend>OAuth provider settings</legend>\n            <p class=\"hint\">Use the provider's public OAuth application details. Connect opens its system-browser authorization after you approve this change.</p>\n            <label>Provider<input id=\"tool-oauth-provider\" type=\"text\" maxlength=\"128\" autocomplete=\"off\"></label>\n            <label>Authorization endpoint<input id=\"tool-oauth-authorization-endpoint\" type=\"url\" maxlength=\"2048\" autocomplete=\"off\"></label>\n            <label>Token endpoint<input id=\"tool-oauth-token-endpoint\" type=\"url\" maxlength=\"2048\" autocomplete=\"off\"></label>\n            <label>Client ID<input id=\"tool-oauth-client-id\" type=\"text\" maxlength=\"512\" autocomplete=\"off\"></label>\n            <label>Scopes<input id=\"tool-oauth-scopes\" type=\"text\" maxlength=\"2048\" placeholder=\"calendar.readonly profile\" autocomplete=\"off\"></label>\n            <label>API delivery origin<span class=\"optional\">optional</span><input id=\"tool-oauth-delivery-audience\" type=\"url\" maxlength=\"2048\" placeholder=\"https://graph.microsoft.com\" autocomplete=\"off\"></label>\n            <p class=\"hint\">Use only when a reviewed static specification is hosted separately from its API. Connect records this exact origin and will send the OAuth grant nowhere else.</p>\n          </fieldset>\n          <button id=\"tool-review\" type=\"submit\" class=\"primary\">Review this change</button>\n        </form>\n        <div id=\"tool-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Connect will make this change.</p>\n          <ul id=\"tool-plan-changes\"></ul>\n          <div class=\"plan-actions\">\n            <button id=\"tool-approve\" type=\"button\" class=\"primary\">Approve</button>\n            <button id=\"tool-cancel\" type=\"button\">Cancel</button>\n          </div>\n        </div>\n        <p id=\"tool-message\" class=\"hint\" role=\"status\"></p>\n        <div id=\"tool-authorization\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Finish authorization in your system browser.</p>\n          <p class=\"hint\">When the provider says authorization is complete, return here and let Connect finish checking this source.</p>\n          <div class=\"plan-actions\">\n            <a id=\"tool-authorization-link\" class=\"button primary\" target=\"_blank\" rel=\"noopener noreferrer\">Open provider sign-in</a>\n            <button id=\"tool-authorization-complete\" type=\"button\">I finished authorizing</button>\n          </div>\n        </div>\n      </section>","mcp-app":"<section class=\"connections\" aria-label=\"Open an MCP App artifact\">\n        <h2>Open an MCP App</h2>\n        <p class=\"hint\">Paste the immutable artifact ID returned by an agent. Connect opens only a self-contained HTML artifact; it receives no network, filesystem or Connect credentials.</p>\n        <form id=\"open-mcp-app\" autocomplete=\"off\">\n          <label>Artifact ID<input id=\"mcp-app-artifact-id\" type=\"text\" required=\"\" maxlength=\"36\" pattern=\"[0-9a-fA-F-]{36}\" placeholder=\"123e4567-e89b-12d3-a456-426614174000\"></label>\n          <button type=\"submit\" class=\"primary\">Open app</button>\n        </form>\n        <p id=\"mcp-app-message\" class=\"hint\" role=\"status\"></p>\n        <div id=\"mcp-app-host\" hidden=\"\"></div>\n      </section>","agents":"<section class=\"agents\" id=\"agents-panel\" aria-label=\"Your agents\">\n        <h2>Your agents</h2>\n        <p class=\"hint\">Connect changes the agent's own settings so it uses the models and tools above. You see the exact change first. Connect keeps it only if the agent then answers on it, and puts the settings back if it does not.</p>\n        <ul id=\"agent-list\" class=\"row-list\"><li>Loading owner snapshot\u2026</li></ul>\n        <div id=\"agent-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Connect will make this change.</p>\n          <p id=\"agent-plan-generation\" class=\"hint\"></p>\n          <ul id=\"agent-plan-changes\"></ul>\n          <div class=\"plan-actions\">\n            <button id=\"agent-approve\" type=\"button\" class=\"primary\">Approve</button>\n            <button id=\"agent-cancel\" type=\"button\">Cancel</button>\n          </div>\n        </div>\n        <p id=\"agent-message\" class=\"hint\" role=\"status\"></p>\n      </section>","workbench":"<section class=\"connections\" id=\"workbench-panel\" aria-label=\"Workbench\">\n        <h2>Workbench</h2>\n        <p class=\"hint\">Open a connected coding agent in its own focused pane. Connect will offer this only for an exact Herdr and agent combination that can keep the normal attachment grant in control.</p>\n        <p id=\"workbench-status\" class=\"hint\" role=\"status\">Checking Workbench compatibility\u2026</p>\n        <form id=\"workbench-open\" autocomplete=\"off\" hidden=\"\">\n          <label>Connected agent<select id=\"workbench-agent\" required=\"\"><option value=\"\">Choose an attached agent</option></select></label>\n          <button type=\"submit\" class=\"primary\">Choose folder and open agent pane</button>\n        </form>\n        <p id=\"workbench-message\" class=\"hint\" role=\"status\"></p>\n      </section>","toolkits":"<section class=\"connections\" id=\"toolkits-panel\" aria-label=\"Toolkits\">\n        <h2>Toolkits</h2>\n        <p class=\"hint\">A Toolkit is a named tool policy you can use when connecting an agent. Its default controls every tool; ordered rules can make a named connection or operation more restrictive.</p>\n        <ul id=\"toolkit-list\" class=\"row-list\"><li>Loading Toolkits\u2026</li></ul>\n        <form id=\"toolkit-form\" autocomplete=\"off\">\n          <p id=\"toolkit-mode\" class=\"plan-title\">Create a Toolkit</p>\n          <label>Identifier<input id=\"toolkit-slug\" type=\"text\" required=\"\" pattern=\"[a-z][a-z0-9-]{0,127}\" maxlength=\"128\" placeholder=\"engineering\"></label>\n          <label>Name<input id=\"toolkit-label\" type=\"text\" required=\"\" maxlength=\"128\" placeholder=\"Engineering\"></label>\n          <label>Default action<select id=\"toolkit-default-action\"><option value=\"require_approval\">Require approval</option><option value=\"allow\">Allow</option><option value=\"block\">Block</option></select></label>\n          <div class=\"toolkit-rule-actions\"><span class=\"hint\">Rules apply in order. Leave both match fields empty to set a broader exception.</span><button id=\"toolkit-add-rule\" type=\"button\">Add rule</button></div>\n          <div id=\"toolkit-rules\" class=\"toolkit-rules\"></div>\n          <button type=\"submit\" class=\"primary\">Review Toolkit</button>\n          <button id=\"toolkit-reset\" type=\"button\">Clear</button>\n        </form>\n        <div id=\"toolkit-plan\" class=\"plan\" hidden=\"\">\n          <p class=\"plan-title\">Connect will make this Toolkit change.</p>\n          <ul id=\"toolkit-plan-changes\"></ul>\n          <div class=\"plan-actions\"><button id=\"toolkit-approve\" type=\"button\" class=\"primary\">Approve</button><button id=\"toolkit-cancel\" type=\"button\">Cancel</button></div>\n        </div>\n        <p id=\"toolkit-message\" class=\"hint\" role=\"status\"></p>\n      </section>"});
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
const workbenchPanel = (() => {
  const form = document.querySelector("#workbench-open");
  const select = document.querySelector("#workbench-agent");
  const status = document.querySelector("#workbench-status");
  const message = document.querySelector("#workbench-message");
  if (!form || !select || !message || !status) return () => undefined;
  let busy = false;
  return (value) => {
    const wb = value?.product?.workbench;
    const agents = value?.product?.agentAccess?.agents ?? [];
    const ids = wb?.status === "ready"
      ? wb.compatibleAgentIds.filter((id) => agents.some((a) => a.agentId === id && a.attached && a.installed))
      : wb?.status === "unchecked"
        ? agents.filter((agent) => agent.agentId === "opencode" && agent.attached && agent.installed).map((agent) => agent.agentId)
        : [];
    const selectedAgent = ids.includes(select.value) ? select.value : "";
    status.textContent = wb?.status === "unchecked"
      ? "Workbench checks the pinned Herdr build when you open a pane."
      : wb?.status === "unavailable"
        ? `Workbench unavailable: ${wb.reason}`
        : ids.length > 0 ? "Choose a folder to open the certified OpenCode pane." : "Attach the certified OpenCode agent to use Workbench.";
    form.hidden = ids.length === 0;
    select.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "Choose an attached agent" }));
    for (const agent of agents.filter((a) => ids.includes(a.agentId))) select.append(Object.assign(document.createElement("option"), { value: agent.agentId, textContent: agent.displayName }));
    select.value = selectedAgent;
    if (!form.dataset.bound) { form.dataset.bound = "true"; form.addEventListener("submit", (event) => { event.preventDefault(); if (busy || !select.value) return; busy = true; form.querySelector("button").disabled = true; message.textContent = "Choose a project folder…"; void host.openWorkbench({ agentKind: select.value }).then((result) => { message.textContent = result.status === "focused" ? "Agent pane focused." : result.status === "started" ? "Agent started in Workbench." : result.status === "fresh_start" ? "Fresh OpenCode pane started in Workbench." : result.status === "resumed" ? "OpenCode session resumed in Workbench." : `Workbench could not open the agent: ${result.reason}`; }).catch((error) => { message.textContent = `Workbench unavailable: ${failureText(error)}`; }).finally(() => { busy = false; form.querySelector("button").disabled = false; }); }); }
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
    const presentation = await host.receivePresentation();
    if (presentation?.status === "applied" && canonicalPanel(presentation.viewId) === selectedPanel) focusPanel();
    workbenchPanel(value);
    renderApprovals(value.pendingApprovals);
    policyExplanationPanel.setAgents(value.product?.agentAccess?.agents ?? []);
    policyExplanationPanel.setCatalogueRevision(value.product?.catalogue?.authorityRevision);
    if (value.product?.toolkits?.toolkits !== undefined) {
      toolkitPanel.render(value.product.toolkits.toolkits);
      agentPanel.setToolkits(value.product.toolkits.toolkits);
    }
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
const failureText = (error) => (error instanceof Error ? error.message : String(error));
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
/**
 * The picker is intentionally only a source of form values.  It cannot submit
 * a connection or retain a credential: every selected entry still crosses the
 * same reviewed `add_tool_source` command and Connections lifecycle as a
 * manually typed address.
 */
const presetDirectoryJson = "{\"schema\":\"PackageSourceCandidateManifestV1\",\"source_repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"source_commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"source_license_path\":\"LICENSE\",\"source_license_digest\":\"216e92ed2c5b69ae52480c2a1638bce00b098f6dc85c787ce03cd5a7e95b8f4b\",\"records\":[{\"capability_id\":\"google_discovery:google-admin-directory\",\"category\":\"google_discovery\",\"preset_id\":\"google-admin-directory\",\"protocol\":\"discovery\",\"name\":\"Google Admin Directory\",\"summary\":\"Users, groups, org units, roles, and domain resources.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/admin_2020q4/v6/192px.svg\",\"oauth_audience\":\"workspace-admin\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L184\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L184\"}},{\"capability_id\":\"google_discovery:google-admin-reports\",\"category\":\"google_discovery\",\"preset_id\":\"google-admin-reports\",\"protocol\":\"discovery\",\"name\":\"Google Admin Reports\",\"summary\":\"Audit events, usage reports, and admin activity logs.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/admin_2020q4/v6/192px.svg\",\"oauth_audience\":\"workspace-admin\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L192\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L192\"}},{\"capability_id\":\"google_discovery:google-apps-script\",\"category\":\"google_discovery\",\"preset_id\":\"google-apps-script\",\"protocol\":\"discovery\",\"name\":\"Google Apps Script\",\"summary\":\"Projects, deployments, and script execution.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/apps_script/v10/192px.svg\",\"oauth_audience\":\"advanced-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L200\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L200\"}},{\"capability_id\":\"google_discovery:google-bigquery\",\"category\":\"google_discovery\",\"preset_id\":\"google-bigquery\",\"protocol\":\"discovery\",\"name\":\"Google BigQuery\",\"summary\":\"Datasets, tables, jobs, and analytical queries.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/google_cloud/v6/192px.svg\",\"oauth_audience\":\"advanced-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L208\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L208\"}},{\"capability_id\":\"google_discovery:google-calendar\",\"category\":\"google_discovery\",\"preset_id\":\"google-calendar\",\"protocol\":\"discovery\",\"name\":\"Google Calendar\",\"summary\":\"Calendars, events, ACLs, and scheduling.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/calendar_2020q4/v8/192px.svg\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L51\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L51\"}},{\"capability_id\":\"google_discovery:google-chat\",\"category\":\"google_discovery\",\"preset_id\":\"google-chat\",\"protocol\":\"discovery\",\"name\":\"Google Chat\",\"summary\":\"Spaces, messages, members, reactions, and chat workflows.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/chat_2020q4/v8/192px.svg\",\"oauth_audience\":\"workspace-admin\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L144\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L144\"}},{\"capability_id\":\"google_discovery:google-classroom\",\"category\":\"google_discovery\",\"preset_id\":\"google-classroom\",\"protocol\":\"discovery\",\"name\":\"Google Classroom\",\"summary\":\"Courses, rosters, coursework, and grading.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/classroom/v7/192px.svg\",\"oauth_audience\":\"advanced-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L176\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L176\"}},{\"capability_id\":\"google_discovery:google-cloud-resource-manager\",\"category\":\"google_discovery\",\"preset_id\":\"google-cloud-resource-manager\",\"protocol\":\"discovery\",\"name\":\"Google Cloud Resource Manager\",\"summary\":\"Projects, folders, organizations, and IAM hierarchy.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/google_cloud/v6/192px.svg\",\"oauth_audience\":\"advanced-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L216\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L216\"}},{\"capability_id\":\"google_discovery:google-docs\",\"category\":\"google_discovery\",\"preset_id\":\"google-docs\",\"protocol\":\"discovery\",\"name\":\"Google Docs\",\"summary\":\"Documents, structural edits, and formatting.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/docs_2020q4/v12/192px.svg\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L87\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L87\"}},{\"capability_id\":\"google_discovery:google-drive\",\"category\":\"google_discovery\",\"preset_id\":\"google-drive\",\"protocol\":\"discovery\",\"name\":\"Google Drive\",\"summary\":\"Files, folders, permissions, and shared drives.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/drive_2020q4/v8/192px.svg\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L78\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L78\"}},{\"capability_id\":\"google_discovery:google-forms\",\"category\":\"google_discovery\",\"preset_id\":\"google-forms\",\"protocol\":\"discovery\",\"name\":\"Google Forms\",\"summary\":\"Forms, questions, responses, and quizzes.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/forms_2020q4/v6/192px.svg\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L104\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L104\"}},{\"capability_id\":\"google_discovery:google-gmail\",\"category\":\"google_discovery\",\"preset_id\":\"google-gmail\",\"protocol\":\"discovery\",\"name\":\"Gmail\",\"summary\":\"Messages, threads, labels, and drafts.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/gmail_2020q4/v8/web-96dp/logo_gmail_2020q4_color_2x_web_96dp.png\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L60\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L60\"}},{\"capability_id\":\"google_discovery:google-keep\",\"category\":\"google_discovery\",\"preset_id\":\"google-keep\",\"protocol\":\"discovery\",\"name\":\"Google Keep\",\"summary\":\"Notes, lists, attachments, and annotations.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/keep_2020q4/v8/192px.svg\",\"oauth_audience\":\"unsupported-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L152\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L152\"}},{\"capability_id\":\"google_discovery:google-people\",\"category\":\"google_discovery\",\"preset_id\":\"google-people\",\"protocol\":\"discovery\",\"name\":\"Google People\",\"summary\":\"Contacts, profiles, directory people, and contact groups.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/contacts_2022/v2/192px.svg\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L120\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L120\"}},{\"capability_id\":\"google_discovery:google-photos-library\",\"category\":\"google_discovery\",\"preset_id\":\"google-photos-library\",\"protocol\":\"discovery\",\"name\":\"Google Photos Library\",\"summary\":\"Albums, uploads, and app-created media through Google Photos.\",\"oauth_audience\":\"advanced-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L128\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L128\"}},{\"capability_id\":\"google_discovery:google-photos-picker\",\"category\":\"google_discovery\",\"preset_id\":\"google-photos-picker\",\"protocol\":\"discovery\",\"name\":\"Google Photos Picker\",\"summary\":\"Picker sessions and user-selected Google Photos media items.\",\"oauth_audience\":\"advanced-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L136\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L136\"}},{\"capability_id\":\"google_discovery:google-search-console\",\"category\":\"google_discovery\",\"preset_id\":\"google-search-console\",\"protocol\":\"discovery\",\"name\":\"Google Search Console\",\"summary\":\"Sites, sitemaps, URL inspection, and search performance.\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L168\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L168\"}},{\"capability_id\":\"google_discovery:google-sheets\",\"category\":\"google_discovery\",\"preset_id\":\"google-sheets\",\"protocol\":\"discovery\",\"name\":\"Google Sheets\",\"summary\":\"Spreadsheets, values, ranges, and formatting.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/sheets_2020q4/v8/192px.svg\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L69\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L69\"}},{\"capability_id\":\"google_discovery:google-slides\",\"category\":\"google_discovery\",\"preset_id\":\"google-slides\",\"protocol\":\"discovery\",\"name\":\"Google Slides\",\"summary\":\"Presentations, slides, page elements, and deck updates.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/slides_2020q4/v12/192px.svg\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L96\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L96\"}},{\"capability_id\":\"google_discovery:google-tasks\",\"category\":\"google_discovery\",\"preset_id\":\"google-tasks\",\"protocol\":\"discovery\",\"name\":\"Google Tasks\",\"summary\":\"Task lists, task items, notes, and due dates.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/tasks/v5/192px.svg\",\"oauth_audience\":\"standard-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L112\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L112\"}},{\"capability_id\":\"google_discovery:google-youtube-data\",\"category\":\"google_discovery\",\"preset_id\":\"google-youtube-data\",\"protocol\":\"discovery\",\"name\":\"YouTube Data\",\"summary\":\"Channels, playlists, videos, comments, and uploads.\",\"icon\":\"https://fonts.gstatic.com/s/i/productlogos/youtube/v9/192px.svg\",\"oauth_audience\":\"advanced-user\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/google/presets.ts#L160\",\"source_digest\":\"68c13545ddf0885c8ba73f8c0ae2bc895a7daeb298943a0bb68199f4f18f35a8\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/google/presets.ts#L160\"}},{\"capability_id\":\"graphql:anilist\",\"category\":\"graphql\",\"preset_id\":\"anilist\",\"protocol\":\"graphql\",\"name\":\"AniList\",\"summary\":\"Anime and manga database — no auth required.\",\"source\":\"https://graphql.anilist.co\",\"icon\":\"https://integrations.sh/logo/anilist.co\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/graphql/src/sdk/presets.ts#L48\",\"source_digest\":\"fd853e11c12a67a3fbe79a855aca2532ff4b5b58ad1100f4b92ecbe5094765a0\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/graphql/src/sdk/presets.ts#L48\"}},{\"capability_id\":\"graphql:github-graphql\",\"category\":\"graphql\",\"preset_id\":\"github-graphql\",\"protocol\":\"graphql\",\"name\":\"GitHub GraphQL\",\"summary\":\"Repos, issues, PRs, and users via GitHub\",\"source\":\"https://api.github.com/graphql\",\"icon\":\"https://svgl.app/library/github_dark.svg\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/graphql/src/sdk/presets.ts#L13\",\"source_digest\":\"fd853e11c12a67a3fbe79a855aca2532ff4b5b58ad1100f4b92ecbe5094765a0\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/graphql/src/sdk/presets.ts#L13\"}},{\"capability_id\":\"graphql:gitlab\",\"category\":\"graphql\",\"preset_id\":\"gitlab\",\"protocol\":\"graphql\",\"name\":\"GitLab\",\"summary\":\"Projects, merge requests, pipelines, and users.\",\"source\":\"https://gitlab.com/api/graphql\",\"icon\":\"https://integrations.sh/logo/gitlab.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/graphql/src/sdk/presets.ts#L22\",\"source_digest\":\"fd853e11c12a67a3fbe79a855aca2532ff4b5b58ad1100f4b92ecbe5094765a0\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/graphql/src/sdk/presets.ts#L22\"}},{\"capability_id\":\"graphql:linear\",\"category\":\"graphql\",\"preset_id\":\"linear\",\"protocol\":\"graphql\",\"name\":\"Linear\",\"summary\":\"Issues, projects, teams, and cycles.\",\"source\":\"https://api.linear.app/graphql\",\"icon\":\"https://integrations.sh/logo/linear.app\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/graphql/src/sdk/presets.ts#L31\",\"source_digest\":\"fd853e11c12a67a3fbe79a855aca2532ff4b5b58ad1100f4b92ecbe5094765a0\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/graphql/src/sdk/presets.ts#L31\"}},{\"capability_id\":\"graphql:monday\",\"category\":\"graphql\",\"preset_id\":\"monday\",\"protocol\":\"graphql\",\"name\":\"Monday.com\",\"summary\":\"Boards, items, columns, and workspace automation.\",\"source\":\"https://api.monday.com/v2\",\"icon\":\"https://integrations.sh/logo/monday.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/graphql/src/sdk/presets.ts#L40\",\"source_digest\":\"fd853e11c12a67a3fbe79a855aca2532ff4b5b58ad1100f4b92ecbe5094765a0\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/graphql/src/sdk/presets.ts#L40\"}},{\"capability_id\":\"mcp:axiom\",\"category\":\"mcp\",\"preset_id\":\"axiom\",\"protocol\":\"mcp\",\"name\":\"Axiom\",\"summary\":\"Query, analyze, and monitor your logs and event data.\",\"source\":\"https://mcp.axiom.co/mcp\",\"icon\":\"https://integrations.sh/logo/axiom.co\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L90\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L90\"}},{\"capability_id\":\"mcp:browserbase\",\"category\":\"mcp\",\"preset_id\":\"browserbase\",\"protocol\":\"mcp\",\"name\":\"Browserbase\",\"summary\":\"Cloud browser sessions for web scraping and automation.\",\"source\":\"https://mcp.browserbase.com/mcp\",\"icon\":\"https://integrations.sh/logo/browserbase.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L63\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L63\"}},{\"capability_id\":\"mcp:chrome-devtools\",\"category\":\"mcp\",\"preset_id\":\"chrome-devtools\",\"protocol\":\"mcp\",\"name\":\"Chrome DevTools\",\"summary\":\"Debug a live Chrome browser session via local stdio.\",\"icon\":\"https://integrations.sh/logo/chrome.com\",\"status\":\"unsupported\",\"reason\":\"local_stdio_transport_not_supported\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L142\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L142\"}},{\"capability_id\":\"mcp:cloudflare\",\"category\":\"mcp\",\"preset_id\":\"cloudflare\",\"protocol\":\"mcp\",\"name\":\"Cloudflare\",\"summary\":\"Workers, KV, D1, R2, and DNS management via MCP.\",\"source\":\"https://mcp.cloudflare.com/mcp\",\"icon\":\"https://integrations.sh/logo/cloudflare.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L134\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L134\"}},{\"capability_id\":\"mcp:context7\",\"category\":\"mcp\",\"preset_id\":\"context7\",\"protocol\":\"mcp\",\"name\":\"Context7\",\"summary\":\"Up-to-date docs and code examples for any library.\",\"source\":\"https://mcp.context7.com/mcp\",\"icon\":\"https://integrations.sh/logo/context7.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L54\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L54\"}},{\"capability_id\":\"mcp:deepwiki\",\"category\":\"mcp\",\"preset_id\":\"deepwiki\",\"protocol\":\"mcp\",\"name\":\"DeepWiki\",\"summary\":\"Search and read documentation from any GitHub repo.\",\"source\":\"https://mcp.deepwiki.com/mcp\",\"icon\":\"https://integrations.sh/logo/deepwiki.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L36\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L36\"}},{\"capability_id\":\"mcp:emulate-mcp\",\"category\":\"mcp\",\"preset_id\":\"emulate-mcp\",\"protocol\":\"mcp\",\"name\":\"Emulate MCP\",\"summary\":\"Deterministic MCP fixtures for validating native text and image content.\",\"icon\":\"https://integrations.sh/logo/emulators.dev\",\"status\":\"unsupported\",\"reason\":\"preset_address_requires_query_or_fragment\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L28\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L28\"}},{\"capability_id\":\"mcp:firecrawl\",\"category\":\"mcp\",\"preset_id\":\"firecrawl\",\"protocol\":\"mcp\",\"name\":\"Firecrawl\",\"summary\":\"Crawl and scrape websites into structured data.\",\"source\":\"https://mcp.firecrawl.dev/mcp\",\"icon\":\"https://integrations.sh/logo/firecrawl.dev\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L72\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L72\"}},{\"capability_id\":\"mcp:linear\",\"category\":\"mcp\",\"preset_id\":\"linear\",\"protocol\":\"mcp\",\"name\":\"Linear\",\"summary\":\"Issues, projects, teams, and cycles via MCP.\",\"source\":\"https://mcp.linear.app/mcp\",\"icon\":\"https://integrations.sh/logo/linear.app\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L108\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L108\"}},{\"capability_id\":\"mcp:neon\",\"category\":\"mcp\",\"preset_id\":\"neon\",\"protocol\":\"mcp\",\"name\":\"Neon\",\"summary\":\"Serverless Postgres — branches, queries, and management.\",\"source\":\"https://mcp.neon.tech/mcp\",\"icon\":\"https://integrations.sh/logo/neon.tech\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L81\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L81\"}},{\"capability_id\":\"mcp:notion\",\"category\":\"mcp\",\"preset_id\":\"notion\",\"protocol\":\"mcp\",\"name\":\"Notion\",\"summary\":\"Databases, pages, blocks, and search via MCP.\",\"source\":\"https://mcp.notion.com/mcp\",\"icon\":\"https://integrations.sh/logo/notion.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L117\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L117\"}},{\"capability_id\":\"mcp:sentry\",\"category\":\"mcp\",\"preset_id\":\"sentry\",\"protocol\":\"mcp\",\"name\":\"Sentry\",\"summary\":\"Error monitoring, issues, and performance data.\",\"source\":\"https://mcp.sentry.dev/mcp\",\"icon\":\"https://svgl.app/library/sentry.svg\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L126\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L126\"}},{\"capability_id\":\"mcp:slack\",\"category\":\"mcp\",\"preset_id\":\"slack\",\"protocol\":\"mcp\",\"name\":\"Slack\",\"summary\":\"Search messages, read canvases, and write Slack updates via MCP.\",\"source\":\"https://mcp.slack.com/mcp\",\"icon\":\"https://integrations.sh/logo/slack.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L45\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L45\"}},{\"capability_id\":\"mcp:stripe\",\"category\":\"mcp\",\"preset_id\":\"stripe\",\"protocol\":\"mcp\",\"name\":\"Stripe\",\"summary\":\"Manage payments, subscriptions, and billing via MCP.\",\"source\":\"https://mcp.stripe.com\",\"icon\":\"https://integrations.sh/logo/stripe.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/mcp/src/sdk/presets.ts#L99\",\"source_digest\":\"6a6be66eed7fb35d32618eed94c730b1897c91dace037f4ba6cf441106650f7b\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/mcp/src/sdk/presets.ts#L99\"}},{\"capability_id\":\"microsoft_graph:admin-reports\",\"category\":\"microsoft_graph\",\"preset_id\":\"admin-reports\",\"protocol\":\"openapi\",\"name\":\"Admin and Reports\",\"summary\":\"Admin centers, audit logs, domains, reports, organization, and tenants.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L354\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L354\"}},{\"capability_id\":\"microsoft_graph:applications\",\"category\":\"microsoft_graph\",\"preset_id\":\"applications\",\"protocol\":\"openapi\",\"name\":\"Applications\",\"summary\":\"Applications, service principals, app templates, catalogs, and grants.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L314\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L314\"}},{\"capability_id\":\"microsoft_graph:calendar\",\"category\":\"microsoft_graph\",\"preset_id\":\"calendar\",\"protocol\":\"openapi\",\"name\":\"Outlook Calendar\",\"summary\":\"Calendars, events, and scheduling.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L110\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L110\"}},{\"capability_id\":\"microsoft_graph:contacts\",\"category\":\"microsoft_graph\",\"preset_id\":\"contacts\",\"protocol\":\"openapi\",\"name\":\"Outlook Contacts\",\"summary\":\"Contacts, contact folders, and people suggestions.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L135\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L135\"}},{\"capability_id\":\"microsoft_graph:devices\",\"category\":\"microsoft_graph\",\"preset_id\":\"devices\",\"protocol\":\"openapi\",\"name\":\"Devices and Intune\",\"summary\":\"Devices, device management, Intune apps, managed devices, and policies.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L387\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L387\"}},{\"capability_id\":\"microsoft_graph:directory\",\"category\":\"microsoft_graph\",\"preset_id\":\"directory\",\"protocol\":\"openapi\",\"name\":\"Directory\",\"summary\":\"Directory roles, objects, contacts, contracts, and invitations.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L295\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L295\"}},{\"capability_id\":\"microsoft_graph:education\",\"category\":\"microsoft_graph\",\"preset_id\":\"education\",\"protocol\":\"openapi\",\"name\":\"Education\",\"summary\":\"Classes, schools, education users, assignments, and reports.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L401\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L401\"}},{\"capability_id\":\"microsoft_graph:excel\",\"category\":\"microsoft_graph\",\"preset_id\":\"excel\",\"protocol\":\"openapi\",\"name\":\"Excel Workbooks\",\"summary\":\"Workbook tables, worksheets, ranges, charts, and sessions.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L194\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L194\"}},{\"capability_id\":\"microsoft_graph:external-connections\",\"category\":\"microsoft_graph\",\"preset_id\":\"external-connections\",\"protocol\":\"openapi\",\"name\":\"External Connections\",\"summary\":\"External connections, schemas, items, and content connectors.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L419\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L419\"}},{\"capability_id\":\"microsoft_graph:files\",\"category\":\"microsoft_graph\",\"preset_id\":\"files\",\"protocol\":\"openapi\",\"name\":\"OneDrive Files\",\"summary\":\"Drives, files, folders, sharing links, and permissions.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L174\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L174\"}},{\"capability_id\":\"microsoft_graph:groups\",\"category\":\"microsoft_graph\",\"preset_id\":\"groups\",\"protocol\":\"openapi\",\"name\":\"Groups\",\"summary\":\"Groups, settings, lifecycle policies, and group-scoped operations.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L280\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L280\"}},{\"capability_id\":\"microsoft_graph:identity\",\"category\":\"microsoft_graph\",\"preset_id\":\"identity\",\"protocol\":\"openapi\",\"name\":\"Identity and Governance\",\"summary\":\"Identity, governance, policies, access reviews, roles, and providers.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L333\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L333\"}},{\"capability_id\":\"microsoft_graph:mail\",\"category\":\"microsoft_graph\",\"preset_id\":\"mail\",\"protocol\":\"openapi\",\"name\":\"Outlook Mail\",\"summary\":\"Messages, folders, attachments, settings, and send mail.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L88\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L88\"}},{\"capability_id\":\"microsoft_graph:me-surface\",\"category\":\"microsoft_graph\",\"preset_id\":\"me-surface\",\"protocol\":\"openapi\",\"name\":\"My Graph Operations\",\"summary\":\"All operation groups rooted under /me.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L79\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L79\"}},{\"capability_id\":\"microsoft_graph:meetings-calls\",\"category\":\"microsoft_graph\",\"preset_id\":\"meetings-calls\",\"protocol\":\"openapi\",\"name\":\"Meetings and Calls\",\"summary\":\"Online meetings, calls, call records, and communications APIs.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L261\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L261\"}},{\"capability_id\":\"microsoft_graph:onenote\",\"category\":\"microsoft_graph\",\"preset_id\":\"onenote\",\"protocol\":\"openapi\",\"name\":\"OneNote\",\"summary\":\"Notebooks, sections, pages, and page content.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L218\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L218\"}},{\"capability_id\":\"microsoft_graph:planner\",\"category\":\"microsoft_graph\",\"preset_id\":\"planner\",\"protocol\":\"openapi\",\"name\":\"Planner\",\"summary\":\"Plans, buckets, tasks, assignments, and Planner user data.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L160\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L160\"}},{\"capability_id\":\"microsoft_graph:platform-services\",\"category\":\"microsoft_graph\",\"preset_id\":\"platform-services\",\"protocol\":\"openapi\",\"name\":\"Platform Services\",\"summary\":\"Places, print, storage, subscriptions, functions, filters, and extensions.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L437\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L437\"}},{\"capability_id\":\"microsoft_graph:profile\",\"category\":\"microsoft_graph\",\"preset_id\":\"profile\",\"protocol\":\"openapi\",\"name\":\"Profile\",\"summary\":\"Signed-in user profile and photo.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L69\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L69\"}},{\"capability_id\":\"microsoft_graph:search\",\"category\":\"microsoft_graph\",\"preset_id\":\"search\",\"protocol\":\"openapi\",\"name\":\"Microsoft Search\",\"summary\":\"Search across Microsoft Graph content connectors.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L410\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L410\"}},{\"capability_id\":\"microsoft_graph:security-compliance\",\"category\":\"microsoft_graph\",\"preset_id\":\"security-compliance\",\"protocol\":\"openapi\",\"name\":\"Security and Compliance\",\"summary\":\"Security, compliance, privacy, information protection, and data policy.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L372\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L372\"}},{\"capability_id\":\"microsoft_graph:sites\",\"category\":\"microsoft_graph\",\"preset_id\":\"sites\",\"protocol\":\"openapi\",\"name\":\"SharePoint Sites\",\"summary\":\"Sites, lists, pages, columns, content types, and stores.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L208\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L208\"}},{\"capability_id\":\"microsoft_graph:solutions\",\"category\":\"microsoft_graph\",\"preset_id\":\"solutions\",\"protocol\":\"openapi\",\"name\":\"Solutions and Employee Experience\",\"summary\":\"Bookings, virtual events, backup, employee experience, and Copilot.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L428\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L428\"}},{\"capability_id\":\"microsoft_graph:tasks\",\"category\":\"microsoft_graph\",\"preset_id\":\"tasks\",\"protocol\":\"openapi\",\"name\":\"To Do Tasks\",\"summary\":\"Task lists, tasks, and checklist items.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L151\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L151\"}},{\"capability_id\":\"microsoft_graph:teams-channels\",\"category\":\"microsoft_graph\",\"preset_id\":\"teams-channels\",\"protocol\":\"openapi\",\"name\":\"Teams Channels\",\"summary\":\"Teams, channels, channel messages, replies, and joined teams.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L241\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L241\"}},{\"capability_id\":\"microsoft_graph:teams-chat\",\"category\":\"microsoft_graph\",\"preset_id\":\"teams-chat\",\"protocol\":\"openapi\",\"name\":\"Teams Chats\",\"summary\":\"Chats, chat messages, installed apps, and members.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L232\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L232\"}},{\"capability_id\":\"microsoft_graph:users\",\"category\":\"microsoft_graph\",\"preset_id\":\"users\",\"protocol\":\"openapi\",\"name\":\"Users\",\"summary\":\"User objects plus user-scoped Graph operations.\",\"status\":\"unsupported\",\"reason\":\"provider_oauth_preset_not_yet_owned\",\"source_locator\":\"packages/plugins/openapi/src/providers/microsoft/presets.ts#L270\",\"source_digest\":\"b94dbf37fa3de2134dd81107a3a2a02a4cc8076efa8472669b0ea5bf6bcd886a\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/providers/microsoft/presets.ts#L270\"}},{\"capability_id\":\"openapi:asana\",\"category\":\"openapi\",\"preset_id\":\"asana\",\"protocol\":\"openapi\",\"name\":\"Asana\",\"summary\":\"Tasks, projects, teams, and workspace management.\",\"source\":\"https://raw.githubusercontent.com/APIs-guru/openapi-directory/main/APIs/asana.com/1.0/openapi.yaml\",\"icon\":\"https://integrations.sh/logo/asana.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L144\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L144\"}},{\"capability_id\":\"openapi:axiom\",\"category\":\"openapi\",\"preset_id\":\"axiom\",\"protocol\":\"openapi\",\"name\":\"Axiom\",\"summary\":\"Log ingestion, querying, datasets, and monitors.\",\"source\":\"https://axiom.co/docs/restapi/versions/v2.json\",\"icon\":\"https://integrations.sh/logo/axiom.co\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L137\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L137\"}},{\"capability_id\":\"openapi:cloudflare\",\"category\":\"openapi\",\"preset_id\":\"cloudflare\",\"protocol\":\"openapi\",\"name\":\"Cloudflare\",\"summary\":\"DNS, workers, pages, R2, and security rules.\",\"source\":\"https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json\",\"icon\":\"https://integrations.sh/logo/cloudflare.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L81\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L81\"}},{\"capability_id\":\"openapi:digitalocean\",\"category\":\"openapi\",\"preset_id\":\"digitalocean\",\"protocol\":\"openapi\",\"name\":\"DigitalOcean\",\"summary\":\"Droplets, Kubernetes, databases, and networking.\",\"source\":\"https://raw.githubusercontent.com/digitalocean/openapi/main/specification/DigitalOcean-public.v2.yaml\",\"icon\":\"https://integrations.sh/logo/digitalocean.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L158\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L158\"}},{\"capability_id\":\"openapi:exa\",\"category\":\"openapi\",\"preset_id\":\"exa\",\"protocol\":\"openapi\",\"name\":\"Exa\",\"summary\":\"Web search, similar links, content retrieval, and answers.\",\"source\":\"https://raw.githubusercontent.com/exa-labs/openapi-spec/refs/heads/master/exa-openapi-spec.yaml\",\"icon\":\"https://integrations.sh/logo/exa.ai\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L121\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L121\"}},{\"capability_id\":\"openapi:exa-websets\",\"category\":\"openapi\",\"preset_id\":\"exa-websets\",\"protocol\":\"openapi\",\"name\":\"Exa Websets\",\"summary\":\"Websets, enrichments, webhooks, and monitors.\",\"source\":\"https://raw.githubusercontent.com/exa-labs/openapi-spec/refs/heads/master/exa-websets-spec.yaml\",\"icon\":\"https://integrations.sh/logo/exa.ai\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L129\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L129\"}},{\"capability_id\":\"openapi:figma\",\"category\":\"openapi\",\"preset_id\":\"figma\",\"protocol\":\"openapi\",\"name\":\"Figma\",\"summary\":\"Files, comments, components, variables, projects, and webhooks.\",\"source\":\"https://raw.githubusercontent.com/figma/rest-api-spec/refs/heads/main/openapi/openapi.yaml\",\"icon\":\"https://integrations.sh/logo/figma.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L47\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L47\"}},{\"capability_id\":\"openapi:github-rest\",\"category\":\"openapi\",\"preset_id\":\"github-rest\",\"protocol\":\"openapi\",\"name\":\"GitHub REST\",\"summary\":\"Repos, issues, pull requests, actions, and users.\",\"source\":\"https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json\",\"icon\":\"https://svgl.app/library/github_dark.svg\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L65\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L65\"}},{\"capability_id\":\"openapi:neon\",\"category\":\"openapi\",\"preset_id\":\"neon\",\"protocol\":\"openapi\",\"name\":\"Neon\",\"summary\":\"Serverless Postgres: projects, branches, and endpoints.\",\"source\":\"https://neon.tech/api_spec/release/v2.json\",\"icon\":\"https://integrations.sh/logo/neon.tech\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L89\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L89\"}},{\"capability_id\":\"openapi:openai\",\"category\":\"openapi\",\"preset_id\":\"openai\",\"protocol\":\"openapi\",\"name\":\"OpenAI\",\"summary\":\"Models, files, responses, and fine-tuning.\",\"source\":\"https://app.stainless.com/api/spec/documented/openai/openapi.documented.yml\",\"icon\":\"https://svgl.app/library/openai_dark.svg\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L97\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L97\"}},{\"capability_id\":\"openapi:petstore\",\"category\":\"openapi\",\"preset_id\":\"petstore\",\"protocol\":\"openapi\",\"name\":\"Petstore\",\"summary\":\"Classic OpenAPI demo, no auth required.\",\"source\":\"https://petstore3.swagger.io/api/v3/openapi.json\",\"icon\":\"https://integrations.sh/logo/petstore3.swagger.io\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L165\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L165\"}},{\"capability_id\":\"openapi:posthog\",\"category\":\"openapi\",\"preset_id\":\"posthog\",\"protocol\":\"openapi\",\"name\":\"PostHog\",\"summary\":\"Product analytics, events, feature flags, and insights.\",\"source\":\"https://us.posthog.com/api/schema/\",\"icon\":\"https://svgl.app/library/posthog.svg\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L113\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L113\"}},{\"capability_id\":\"openapi:resend\",\"category\":\"openapi\",\"preset_id\":\"resend\",\"protocol\":\"openapi\",\"name\":\"Resend\",\"summary\":\"Transactional email sending and domain management.\",\"source\":\"https://raw.githubusercontent.com/resend/resend-openapi/main/resend.yaml\",\"icon\":\"https://integrations.sh/logo/resend.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L179\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L179\"}},{\"capability_id\":\"openapi:sentry\",\"category\":\"openapi\",\"preset_id\":\"sentry\",\"protocol\":\"openapi\",\"name\":\"Sentry\",\"summary\":\"Error tracking, performance monitoring, and releases.\",\"source\":\"https://raw.githubusercontent.com/getsentry/sentry-api-schema/main/openapi-derefed.json\",\"icon\":\"https://svgl.app/library/sentry.svg\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L105\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L105\"}},{\"capability_id\":\"openapi:spotify\",\"category\":\"openapi\",\"preset_id\":\"spotify\",\"protocol\":\"openapi\",\"name\":\"Spotify\",\"summary\":\"Tracks, albums, playlists, library, and playback.\",\"source\":\"https://raw.githubusercontent.com/sonallux/spotify-web-api/refs/heads/main/official-spotify-open-api.yml\",\"icon\":\"https://svgl.app/library/spotify.svg\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L186\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L186\"}},{\"capability_id\":\"openapi:stripe\",\"category\":\"openapi\",\"preset_id\":\"stripe\",\"protocol\":\"openapi\",\"name\":\"Stripe\",\"summary\":\"Payments, subscriptions, customers, and invoices.\",\"source\":\"https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json\",\"icon\":\"https://integrations.sh/logo/stripe.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L57\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L57\"}},{\"capability_id\":\"openapi:twilio\",\"category\":\"openapi\",\"preset_id\":\"twilio\",\"protocol\":\"openapi\",\"name\":\"Twilio\",\"summary\":\"SMS, voice, video, and messaging APIs.\",\"source\":\"https://raw.githubusercontent.com/twilio/twilio-oai/main/spec/json/twilio_api_v2010.json\",\"icon\":\"https://integrations.sh/logo/twilio.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L151\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L151\"}},{\"capability_id\":\"openapi:val-town\",\"category\":\"openapi\",\"preset_id\":\"val-town\",\"protocol\":\"openapi\",\"name\":\"Val Town\",\"summary\":\"Vals, runs, blobs, and email/web endpoints.\",\"source\":\"https://api.val.town/openapi.json\",\"icon\":\"https://integrations.sh/logo/val.town\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L172\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L172\"}},{\"capability_id\":\"openapi:vercel\",\"category\":\"openapi\",\"preset_id\":\"vercel\",\"protocol\":\"openapi\",\"name\":\"Vercel\",\"summary\":\"Deployments, domains, projects, and edge config.\",\"source\":\"https://openapi.vercel.sh\",\"icon\":\"https://integrations.sh/logo/vercel.com\",\"status\":\"ready\",\"source_locator\":\"packages/plugins/openapi/src/sdk/presets.ts#L73\",\"source_digest\":\"15bb15ef656ed40346a1847d75405026023b85de56652153a0f1dd2ad294dd43\",\"attribution\":{\"repository\":\"https://github.com/UsefulSoftwareCo/executor\",\"commit\":\"d572658d74097917412256f10a3ea2e3974f44dd\",\"license_path\":\"LICENSE\",\"evidence_ref\":\"https://github.com/UsefulSoftwareCo/executor/blob/d572658d74097917412256f10a3ea2e3974f44dd/packages/plugins/openapi/src/sdk/presets.ts#L73\"}}],\"directory_digest\":\"aafcd2e2f03e95ccf202036c70cd2b80028997edb34de0bfb3db5e7a8b24a01c\"}";
const loadPresetDirectory = () => JSON.parse(presetDirectoryJson);

const presetPicker = () => {
  const select = document.querySelector("#tool-preset");
  const summary = document.querySelector("#tool-preset-summary");
  if (!select || !summary) return;
  let records = [];
  const searchBox = document.createElement("input"); searchBox.type = "search"; searchBox.placeholder = "Search pinned Packages sources";
  const searchButton = document.createElement("button"); searchButton.type = "button"; searchButton.textContent = "Browse sources";
  const previousButton = document.createElement("button"); previousButton.type = "button"; previousButton.textContent = "Previous source page"; previousButton.disabled = true;
  const nextButton = document.createElement("button"); nextButton.type = "button"; nextButton.textContent = "Next source page"; nextButton.disabled = true;
  summary.parentElement?.insertBefore(searchBox, summary); summary.parentElement?.insertBefore(searchButton, summary); summary.parentElement?.insertBefore(previousButton, summary); summary.parentElement?.insertBefore(nextButton, summary);
  let sourceQuery = ""; let sourceOffset = 0;
  const populate = async () => {
    records = []; select.replaceChildren(new Option("Search Packages sources", "")); select.value = ""; summary.textContent = "Searching pinned Packages sources…";
    const result = await host.searchPackageSources({ source: "executor", query: sourceQuery, limit: 2, offset: sourceOffset });
    records = result?.results ?? []; previousButton.disabled = sourceOffset === 0; nextButton.disabled = records.length < 2;
    select.replaceChildren(new Option("Search Packages sources", "")); for (const record of records) { const label = record.status === "setup_required" ? `${record.name} — setup required` : record.status === "unsupported" ? `${record.name} — unsupported` : record.name; select.append(new Option(label, record.candidateId ?? "")); }
    summary.textContent = records.length > 0 ? "Search Packages sources to choose a pinned candidate." : "No pinned Packages sources matched this search."; return records;
  };
  const populateSafely = () => { void populate().catch((error) => { summary.textContent = `Package source browse failed: ${failureText(error)}`; }); };
  select.addEventListener("focus", populateSafely, { once: true });
  searchButton.addEventListener("click", () => { sourceQuery = searchBox.value.trim(); sourceOffset = 0; populateSafely(); });
  previousButton.addEventListener("click", () => { if (sourceOffset < 2) return; sourceOffset -= 2; populateSafely(); });
  nextButton.addEventListener("click", () => { sourceOffset += 2; populateSafely(); });
  select.addEventListener("change", () => {
    const record = records.find((entry) => entry.candidateId === select.value); if (!record) { summary.textContent = "Search Packages sources to choose a pinned candidate."; return; }
    const details = document.createElement("div"); details.append(document.createTextNode(`${record.description} Status: ${record.status ?? "unknown"}.`)); if (record.reason) details.append(document.createTextNode(` Reason: ${record.reason}.`));
    if (record.attribution) details.append(document.createTextNode(` Source: ${record.attribution.repository}@${record.attribution.commit}; locator ${record.sourceLocator ?? "unknown"}; digest ${record.sourceDigest ?? "unknown"}; evidence ${record.attribution.evidenceRef}; licence ${record.attribution.licensePath ?? "unknown"} (${record.attribution.licenseDigest ?? "unknown"}).`));
    summary.replaceChildren(details);
    if (record.status !== "unsupported") { const packageInstall = document.createElement("button"); packageInstall.type = "button"; packageInstall.textContent = "Review as Package"; packageInstall.addEventListener("click", () => void handoffGeneratedPackage({ kind: "install", source: { kind: "generated_descriptor", capabilityId: record.candidateId }, label: record.name, license: "MIT", desiredState: "enabled" }, packageInstall)); summary.append(document.createTextNode(" "), packageInstall); }
  });
  const integrationSearchBox = document.createElement("input"); integrationSearchBox.type = "search"; integrationSearchBox.placeholder = "Search published integration surfaces";
  const integrationSearchButton = document.createElement("button"); integrationSearchButton.type = "button"; integrationSearchButton.textContent = "Search sources";
  const integrationPreviousButton = document.createElement("button"); integrationPreviousButton.type = "button"; integrationPreviousButton.textContent = "Previous source page"; integrationPreviousButton.disabled = true;
  const integrationNextButton = document.createElement("button"); integrationNextButton.type = "button"; integrationNextButton.textContent = "Next source page"; integrationNextButton.disabled = true;
  const searchResults = document.createElement("div"); searchResults.setAttribute("aria-live", "polite"); summary.parentElement?.append(integrationSearchBox, integrationSearchButton, integrationPreviousButton, integrationNextButton, searchResults);
  let dynamicOffset = 0;
  const searchIntegrations = () => { const query = integrationSearchBox.value.trim(); if (!query) { searchResults.textContent = "Enter a search term."; return; } integrationSearchButton.disabled = true; searchResults.textContent = "Searching published source records…"; void host.searchPackageSources({ source: "integrations", query, limit: 2, offset: dynamicOffset }).then((result) => { integrationNextButton.disabled = (result?.results?.length ?? 0) < 2; integrationPreviousButton.disabled = dynamicOffset === 0; searchResults.replaceChildren(); for (const entry of result?.results ?? []) { const row = document.createElement("div"); row.append(document.createTextNode(`${entry.name}: ${entry.description}${entry.status ? ` Status: ${entry.status}.` : ""}${entry.reason ? ` Reason: ${entry.reason}.` : ""} `)); for (const surface of entry.surfaces ?? []) { if (surface.unsupportedReason) { row.append(document.createTextNode(`${surface.slug}: unsupported — ${surface.unsupportedReason} `)); continue; } if (surface.authStatus !== "none") { row.append(document.createTextNode(`${surface.slug}: setup required — ${surface.authStatus} `)); continue; } if (!surface.url || surface.kind === "cli" || !entry.surfaceDigest) { row.append(document.createTextNode(`${surface.slug}: unsupported — ${surface.kind === "cli" ? "cli_surface_not_reviewable" : !entry.surfaceDigest ? "source_digest_missing" : "missing_source_url"} `)); continue; } const button = document.createElement("button"); button.type = "button"; button.textContent = `Review ${surface.slug}`; button.addEventListener("click", () => void handoffGeneratedPackage({ kind: "install", source: { kind: "integrations_surface", domain: entry.domain, surfaceSlug: surface.slug, expectedDigest: entry.surfaceDigest }, label: `${entry.name} ${surface.slug}`, license: "MIT", desiredState: "enabled" }, button)); row.append(button); } searchResults.append(row); } if (searchResults.childElementCount === 0) searchResults.textContent = "No installable validated surfaces were returned."; }).catch((error) => { searchResults.textContent = `Source search failed: ${failureText(error)}`; }).finally(() => { integrationSearchButton.disabled = false; }); };
  integrationSearchButton.addEventListener("click", () => { dynamicOffset = 0; integrationPreviousButton.disabled = true; searchIntegrations(); }); integrationPreviousButton.addEventListener("click", () => { if (dynamicOffset < 2) return; dynamicOffset -= 2; searchIntegrations(); }); integrationNextButton.addEventListener("click", () => { dynamicOffset += 2; searchIntegrations(); });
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
    "google-oauth-v2": {
      protocol: "discovery",
      source: "https://www.googleapis.com/discovery/v1/apis/oauth2/v2/rest",
      name: "Google OAuth",
      provider: "Google",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      scopes: "openid email profile",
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
    },
  };
  select.addEventListener("change", () => {
    const profile = profiles[select.value];
    selectedToolAuthorizationParameters = profile?.authorizationParameters;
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
    document.querySelector("#tool-oauth-client-id").value = "";
    summary.textContent = `${profile.provider} needs a public desktop OAuth client ID from you. Connect will send its grant only to ${new URL(profile.deliveryAudience).hostname} after you review the connection.`;
  });
};

providerProfilePicker();

reflectCredential("model");
reflectCredential("tool");

const agentPanel = createAgentPanel({ host, failureText, rejectionText: agentRejectionText, reconcile: () => refreshController.reconcile() });
panelControllers.agents = agentPanel;
const policyExplanationPanel = createPolicyExplanationPanel({ host, failureText });
panelControllers.policyExplanation = policyExplanationPanel;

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

const reflectConnectionWork = connectionPanel();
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
