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
    ...models.map((model) => {
      const choices = catalogueModels
        .filter((candidate) => candidate.address?.connectionId === model.connectionId)
        .map((candidate) => ({ modelKey: candidate.address?.operationKey, label: candidate.label }));
      if (model.modelKey !== undefined && !choices.some((choice) => choice.modelKey === model.modelKey)) choices.push({ modelKey: model.modelKey, label: model.modelKey });
      return { connectionId: model.connectionId, label: model.label, kind: `Model · ${model.provider}`, modelKey: model.modelKey, reauthorizable: model.reauthorizable, choices };
    }),
    ...toolSources.map((source) => ({ connectionId: source.connectionId, label: source.label, kind: `Tool source · ${source.protocol}` })),
  ];
  // The signature is written as data, not as one joined string: a label the
  // owner typed cannot then run two rows together into the words of a third.
  const signature = unavailable ? "unavailable" : JSON.stringify(entries.map((entry) => [entry.connectionId, entry.label, entry.kind, entry.modelKey, entry.reauthorizable, entry.choices?.map((choice) => [choice.modelKey, choice.label])]));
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
          const option = Object.assign(document.createElement("option"), { value: choice.modelKey, textContent: choice.label });
          option.selected = choice.modelKey === entry.modelKey;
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
    if (entry.reauthorizable) {
      const reauthorize = document.createElement("button");
      reauthorize.type = "button";
      reauthorize.dataset.connectionId = entry.connectionId;
      reauthorize.dataset.connectionName = entry.label;
      reauthorize.dataset.connectionAction = "reauthorize";
      reauthorize.textContent = "Sign in again";
      item.append(reauthorize);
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
const agentRows = (agents, toolkits, unavailable) => {
  const signature = unavailable ? "unavailable" : JSON.stringify([agents.map((agent) => [agent.agentId, agent.displayName, agent.attachmentKind, agent.detecting, agent.installed, agent.acquisitionAvailable, agent.acquisition, agent.updateAvailable, agent.update, agent.attached, agent.configurationPending, agent.needsRepair, agent.toolkitId, agent.toolsAttached, agent.generation, agent.lastGeneration]), toolkits.map((toolkit) => [toolkit.toolkitId, toolkit.generation, toolkit.label, toolkit.lifecycleState])]);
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
      state.textContent = agent.attachmentKind === "external_mcp_client"
        ? agent.configurationPending ? "Waiting for MCP initialize and tool discovery" : agent.needsRepair ? "Repair required" : agent.attached ? "Connected" : "Ready to configure"
        : agent.needsRepair ? "Repair required" : agent.detecting ? "Checking this machine…" : agent.attached ? (agent.installed ? "Connected" : "Connected, but its program is gone from this machine") : agent.installed ? "Found on this machine" : "Not found on this machine";
      const currentToolkit = (agent.attached || agent.needsRepair) && agent.toolkitId ? toolkits.find((item) => item.toolkitId === agent.toolkitId && item.lifecycleState === "active") : undefined;
      if ((agent.attached || agent.needsRepair) && agent.toolkitId) state.textContent += ` · Toolkit ${currentToolkit?.label ?? agent.toolkitId} (${agent.toolkitId})`;
      item.append(name, state);
      if (agent.attachmentKind === "external_mcp_client") {
        if (agent.generation > 0 && (agent.attached || agent.needsRepair || agent.configurationPending)) {
          const repairToolkit = document.createElement("select");
          repairToolkit.dataset.agentToolkitFor = agent.agentId;
          repairToolkit.setAttribute("aria-label", `${agent.displayName} Toolkit for repair`);
          const activeToolkits = toolkits.filter((entry) => entry.lifecycleState === "active");
          repairToolkit.append(...activeToolkits.map((entry) => Object.assign(document.createElement("option"), { value: entry.toolkitId, textContent: entry.label })));
          repairToolkit.value = activeToolkits.some((entry) => entry.toolkitId === agent.toolkitId) ? agent.toolkitId : activeToolkits.some((entry) => entry.toolkitId === "default") ? "default" : "";
          const repair = document.createElement("button");
          repair.type = "button";
          repair.dataset.agentId = agent.agentId;
          repair.dataset.agentName = agent.displayName;
          repair.dataset.agentAction = "repair";
          repair.dataset.agentExternal = "true";
          repair.dataset.agentToolkitId = repairToolkit.value;
          repair.textContent = "Rotate credential";
          repairToolkit.addEventListener("change", () => { repair.dataset.agentToolkitId = repairToolkit.value; });
          const detach = document.createElement("button");
          detach.type = "button";
          detach.dataset.agentId = agent.agentId;
          detach.dataset.agentName = agent.displayName;
          detach.dataset.agentAction = "detach";
          detach.dataset.agentExternal = "true";
          detach.textContent = "Disconnect";
          item.append(repairToolkit, repair, detach);
        } else {
          const attach = document.createElement("button");
          attach.type = "button";
          attach.dataset.agentId = agent.agentId;
          attach.dataset.agentName = agent.displayName;
          attach.dataset.agentAction = "attach";
          attach.dataset.agentExternal = "true";
          attach.className = "primary";
          attach.textContent = "Configure external MCP client";
          item.append(attach);
        }
        return item;
      }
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
      if (!agent.installed && agent.acquisition?.kind === "vendor_managed_acquisition") {
        const vendor = document.createElement("button");
        vendor.type = "button";
        vendor.dataset.agentId = agent.agentId;
        vendor.dataset.agentName = agent.displayName;
        vendor.dataset.agentAction = "acquire";
        vendor.dataset.agentVendor = "true";
        vendor.className = "primary";
        vendor.textContent = `Get ${agent.displayName} from its vendor`;
        vendor.title = `${agent.acquisition.journey ?? "Official vendor journey"} ${agent.acquisition.detection ?? ""}`.trim();
        item.append(vendor);
      }
      if (agent.installed && agent.updateAvailable === true) {
        const update = document.createElement("button"); update.type = "button"; update.dataset.agentId = agent.agentId; update.dataset.agentName = agent.displayName; update.dataset.agentAction = "update"; update.className = "primary"; update.textContent = "Update"; item.append(update);
      }
      // An agent the owner connected keeps its button even if its own program is
      // later moved or removed. Disconnecting only puts that agent's settings
      // back, and leaving the owner attached with no way to undo it would be the
      // one state this surface must never reach.
      if (agent.installed || agent.attached) {
        if (agent.installed && (agent.attached || agent.needsRepair)) {
          const repair = document.createElement("button");
          repair.type = "button";
          repair.dataset.agentId = agent.agentId;
          repair.dataset.agentName = agent.displayName;
          repair.dataset.agentAction = "repair";
          if (agent.toolkitId) repair.dataset.agentToolkitId = agent.toolkitId;
          repair.textContent = "Repair";
          const repairToolkit = document.createElement("select");
          repairToolkit.dataset.agentToolkitFor = agent.agentId;
          repairToolkit.setAttribute("aria-label", `${agent.displayName} Toolkit for repair`);
          const activeToolkits = toolkits.filter((item) => item.lifecycleState === "active");
          repairToolkit.append(...activeToolkits.map((item) => Object.assign(document.createElement("option"), { value: item.toolkitId, textContent: item.label })));
          repairToolkit.value = activeToolkits.some((item) => item.toolkitId === agent.toolkitId) ? agent.toolkitId : activeToolkits.some((item) => item.toolkitId === "default") ? "default" : "";
          repairToolkit.addEventListener("change", () => { repair.dataset.agentToolkitId = repairToolkit.value; });
          item.append(repairToolkit, repair);
          if (agent.attached && agent.toolsAttached === false) {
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
        button.dataset.agentAction = agent.attached || agent.needsRepair ? "detach" : "attach_model";
        if (!agent.attached && !agent.needsRepair) button.className = "primary";
        button.textContent = agent.attached || agent.needsRepair ? "Disconnect" : "Connect models";
        item.append(button);
        if (!agent.attached && !agent.needsRepair) {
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

const runtimeIdentityText = (binding) => {
  if (binding?.status !== "verified") return binding?.reason === "binding_changed" ? "Build identity unavailable · binding changed" : `Enclavis Connect ${binding?.version ?? ""}`.trim();
  const identity = binding.identity;
  return `Build ${identity.commit.slice(0, 12)} · exe ${identity.executable_digest.slice(0, 12)} · PID ${identity.process_identity.value}`;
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
    "#runtime-identity": runtimeIdentityText(value.runtimeIdentity),
    "#connections": `${count(value.product.connections.models.length, "model", "models")} · ${count(value.product.connections.toolSources.length, "tool source", "tool sources")}`,
    "#catalogue": `${count(value.product.catalogue.modelCount, "model", "models")} · ${count(value.product.catalogue.toolCount, "tool", "tools")}`,
    "#agents": `${count(attached, "attached agent", "attached agents")}`,
  } : {
    "#transport": "Waiting for the one local owner",
    "#runtime-identity": "Build identity unavailable",
    "#connections": "Unavailable while connectd is stopped",
    "#catalogue": "Unavailable while connectd is stopped",
    "#agents": "Unavailable while connectd is stopped",
  };
  connectionRows(value?.product.connections.models ?? [], value?.product.connections.toolSources ?? [], value?.product.catalogue.models ?? [], value === undefined);
  agentRows(agents, value?.product.toolkits?.toolkits ?? [], value === undefined);
  for (const [selector, text] of Object.entries({ "#daemon-status": projection.status, ...details })) {
    const node = document.querySelector(selector);
    if (node.textContent !== text) node.textContent = text;
  }
  return projection;
};


export const oauthSubscriptionProfiles = Object.freeze({"codex_subscription":{"provider":"OpenAI Codex","endpoint":"https://chatgpt.com/backend-api/codex","oauth":{"authorizationEndpoint":"https://auth.openai.com/oauth/authorize","tokenEndpoint":"https://auth.openai.com/oauth/token","clientId":"app_EMoamEEZ73f0CkXaXp7hrann","scopes":"openid email profile offline_access","authorizationParameters":{"prompt":"login","id_token_add_organizations":"true","codex_cli_simplified_flow":"true"}}},"claude_subscription":{"provider":"Claude","endpoint":"https://api.anthropic.com/v1","oauth":{"authorizationEndpoint":"https://claude.ai/oauth/authorize","tokenEndpoint":"https://platform.claude.com/v1/oauth/token","clientId":"9d1c250a-e61b-44d9-88ed-5944d1962f5e","scopes":"user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload","authorizationParameters":{"code":"true"}}}});

// Shared panel contract formerly split into model-provider-directory.js.

/** Curated provider defaults; model IDs remain endpoint-discovered. */
export const modelProviderProfiles = Object.freeze([
  { id: "codex_subscription", label: "ChatGPT / Codex", description: "Use your ChatGPT subscription", provider: oauthSubscriptionProfiles.codex_subscription.provider, endpoint: oauthSubscriptionProfiles.codex_subscription.endpoint, credentialKind: "oauth", credentialKinds: ["oauth"], oauth: { ...oauthSubscriptionProfiles.codex_subscription.oauth, subscriptionProfile: "codex_subscription" } },
  { id: "claude_subscription", label: "Claude", description: "Use your Claude subscription", provider: oauthSubscriptionProfiles.claude_subscription.provider, endpoint: oauthSubscriptionProfiles.claude_subscription.endpoint, credentialKind: "oauth", credentialKinds: ["oauth"], oauth: { ...oauthSubscriptionProfiles.claude_subscription.oauth, subscriptionProfile: "claude_subscription" } },
  { id: "openai_api", label: "OpenAI API", description: "Use an OpenAI API key", provider: "OpenAI", endpoint: "https://api.openai.com/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "anthropic_api", label: "Anthropic API", description: "Use an Anthropic API key", provider: "Anthropic", endpoint: "https://api.anthropic.com/v1", credentialKind: "api_key", credentialKinds: ["api_key"], wireProfile: "anthropic_api" },
  { id: "google_gemini_api", label: "Google Gemini API", description: "Use a Google AI API key with Gemini's OpenAI-compatible endpoint", provider: "Google Gemini", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "google_gemini_native_api", label: "Google Gemini native API", description: "Use a Google AI API key with Gemini's native generateContent and countTokens endpoints", provider: "Google Gemini native API", endpoint: "https://generativelanguage.googleapis.com/v1beta", credentialKind: "api_key", credentialKinds: ["api_key"], wireProfile: "gemini_api" },
  { id: "antigravity_gemini_api", label: "Google Antigravity", description: "Use a Gemini API key; Connect does not import an Antigravity CLI sign-in", provider: "Google Antigravity", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "openrouter_api", label: "OpenRouter", description: "Use an OpenRouter API key", provider: "OpenRouter", endpoint: "https://openrouter.ai/api/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "mistral_api", label: "Mistral", description: "Use a Mistral API key", provider: "Mistral", endpoint: "https://api.mistral.ai/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "groq_api", label: "Groq", description: "Use a Groq key", provider: "Groq", endpoint: "https://api.groq.com/openai/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "deepseek_api", label: "DeepSeek", description: "Use a DeepSeek key", provider: "DeepSeek", endpoint: "https://api.deepseek.com/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "xai_api", label: "xAI", description: "Use an xAI key", provider: "xAI", endpoint: "https://api.x.ai/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "kimi_api", label: "Kimi", description: "Use a Kimi Open Platform API key", provider: "Kimi", endpoint: "https://api.moonshot.ai/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "google_vertex_ai", label: "Google Vertex AI", description: "Use your Google Cloud OAuth application and a Vertex OpenAI endpoint; Connect discovers Gemini models from Model Garden before saving", provider: "Google Vertex AI", endpoint: "", credentialKind: "oauth", credentialKinds: ["oauth"], editable: true, oauth: { subscriptionProfile: "generic_oauth", authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth", tokenEndpoint: "https://oauth2.googleapis.com/token", clientId: "", scopes: "https://www.googleapis.com/auth/cloud-platform" } },
  { id: "opencode_zen", label: "OpenCode Zen", description: "Use an OpenCode Zen key", provider: "OpenCode Zen", endpoint: "https://opencode.ai/zen/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "ollama_local", label: "Ollama (local)", description: "Use models running on this Mac", provider: "Ollama", endpoint: "http://127.0.0.1:11434/v1", credentialKind: "none", credentialKinds: ["none"] },
  { id: "custom_openai", label: "Custom / advanced", description: "Enter an OpenAI-compatible endpoint or your own OAuth application details", provider: "", endpoint: "", credentialKind: "api_key", credentialKinds: ["api_key", "oauth", "none"], editable: true },
]);

export const modelProviderProfile = (id) => modelProviderProfiles.find((profile) => profile.id === id);

// Shared panel contract formerly split into agent-panel.js.
/** Temporary state for the reviewed agent attachment workflow. */
export const createAgentPanel = ({ host, failureText, rejectionText, reconcile }) => {
  let list;
  let planBox;
  let changes;
  let generation;
  let message;
  let approve;
  let cancel;
  let toolkit;
  let boundList;
  let availableToolkits = [];
  let pending;
  let working;
  const clearPlan = () => { pending = undefined; if (planBox) planBox.hidden = true; if (generation) generation.textContent = ""; changes?.replaceChildren(); };
  const reflect = () => {
    for (const button of list?.querySelectorAll("button") ?? []) {
      const busy = working !== undefined && button.dataset.agentId === working.agentId;
      button.disabled = working !== undefined;
      button.textContent = busy ? working.label : button.dataset.agentExternal === "true" && button.dataset.agentAction === "repair" ? "Rotate credential" : button.dataset.agentExternal === "true" && button.dataset.agentAction === "attach" ? "Configure external MCP client" : button.dataset.agentAction === "update" ? "Update" : button.dataset.agentAction === "detach" ? "Disconnect" : button.dataset.agentAction === "repair" ? "Repair" : button.dataset.agentAction === "acquire" ? button.dataset.agentVendor === "true" ? `Get ${button.dataset.agentName} from its vendor` : `Install ${button.dataset.agentName}` : button.dataset.agentAction === "attach_model" ? "Connect models" : button.dataset.agentUpgrade === "true" ? "Add tools" : "Connect models + tools";
    }
  };
  const setToolkits = (toolkits) => {
    availableToolkits = toolkits;
    if (!toolkit) return;
    const selected = toolkit.value || "default";
    const available = toolkits.filter((item) => item.lifecycleState === "active");
    toolkit.replaceChildren(...available.map((item) => Object.assign(document.createElement("option"), { value: item.toolkitId, textContent: item.label })));
    toolkit.value = available.some((item) => item.toolkitId === selected) ? selected : available.some((item) => item.toolkitId === "default") ? "default" : "";
  };
  const decide = async (decision) => {
    if (!pending || working !== undefined) return;
    if (!approve || !cancel || !message) return;
    const { planId, planDigest, agentId, name, kind } = pending;
    const external = agentId === "external-mcp-client";
    approve.disabled = true; cancel.disabled = true;
    working = { agentId, label: decision === "approve" ? (kind === "update" ? "Updating…" : kind === "detach" ? "Disconnecting…" : external && kind === "repair" ? "Rotating…" : external ? "Creating…" : kind === "repair" ? "Repairing…" : kind === "acquire" ? "Installing…" : "Connecting…") : "Cancelling…" };
    reflect();
    message.textContent = decision !== "approve" ? "Cancelling…" : kind === "update" ? `Applying the approved ${name} update and rechecking its owner state…` : kind === "detach" ? external ? "Revoking the external client credential and Toolkit binding…" : `Putting ${name}'s own settings back…` : external ? "Creating a new one-time external client credential…" : kind === "repair" ? `Rechecking that ${name} can use your models and tools. Connect starts ${name} twice, so this can take a few minutes.` : kind === "acquire" ? `Downloading and verifying the official ${name} package. Connect will not attach it until you approve a separate connection.` : kind === "attach_model" ? `Checking that ${name} can use your model. Connect starts ${name} once, so this can take a few minutes.` : `Checking that ${name} can use your models and tools. Connect starts ${name} twice to do it, so this can take a few minutes.`;
    try {
      const result = await host.applyAgent(planId, planDigest, decision, kind);
      clearPlan();
      if (result.planId !== planId || (result.status !== "rejected" && result.planDigest !== planDigest)) { message.textContent = "That answer was about a different change. Review this one again."; return; }
      if (result.status === "applied") message.textContent = result.verification?.mcpToolCanary === "not_configured" ? `${name} is connected to your model. Add tools later with an explicit upgrade.` : `${name} is connected. Start it with the Connect launcher so it can reach your models and tools.`;
      else if (result.status === "external_configuration_pending") {
        if (result.credentialDelivered !== true || typeof result.credential !== "string") {
          message.textContent = "This external client is waiting for configuration, but its one-time credential is no longer available. Rotate the credential to receive a new generation.";
        } else {
          const endpoint = Object.assign(document.createElement("code"), { textContent: result.endpoint });
          const header = Object.assign(document.createElement("code"), { textContent: `${result.headerName}: ${result.authorizationScheme} ${result.credential}` });
          const hide = Object.assign(document.createElement("button"), { type: "button", textContent: "Hide credential" });
          hide.addEventListener("click", () => { message.textContent = "The one-time credential is hidden. The client will become connected after it completes MCP initialize and tool discovery; rotate the credential if you did not save it."; });
          message.replaceChildren(
            "Configure the client now. These values are shown once and are not available from later status reads.",
            document.createElement("br"), "MCP URL: ", endpoint,
            document.createElement("br"), "Header: ", header,
            document.createElement("br"),
            "Connect will activate this generation only after the client completes MCP initialize and tools/list. ", hide,
          );
        }
      }
      else if (result.status === "acquired") message.textContent = `${name} is installed and verified. Connect can attach it when you are ready to connect models and tools.`;
      else if (result.status === "updated") message.textContent = `${name} is updated to ${result.version}. Its prior Connect-owned installation was preserved through verification and settlement.`;
      else if (result.status === "vendor_acquisition_pending") {
        const link = document.createElement("a");
        link.href = result.vendorJourneyUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = `Open ${name}'s official installation journey`;
        message.replaceChildren("Complete the vendor-owned installation, then return to Connect. It will re-detect the exact binary before attachment. ", link);
        window.open(result.vendorJourneyUrl, "_blank", "noopener,noreferrer");
      }
      else if (result.status === "detached") message.textContent = result.settingsLeftBehind === true ? `${name} is disconnected. Connect could not take its own lines out, because the marks naming them are gone from your file. Settings shaped like Connect's, pointed at an address on this machine, are still in it. Connect cannot tell whether they reach this Connect. Check the file yourself.` : `${name} is disconnected. Its own settings were put back.`;
      else if (result.status === "rolled_back") {
        const failedCheck = result.reason === "mcp_canary_failed" ? "passed the model check but did not complete the tool check" : result.reason === "both_canaries_failed" ? "did not complete either the model check or the tool check" : "did not complete the model check";
        const detail = result.reason === "mcp_canary_failed" ? result.canaryDetail?.tool : result.canaryDetail?.model || result.canaryDetail?.tool;
        message.textContent = `${name} ${failedCheck}, so nothing was kept and its own settings were put back.${detail ? ` Diagnostic: ${detail}` : ""}`;
      } else message.textContent = rejectionText[result.reason] ?? "Connect refused that change.";
    } catch (error) { message.textContent = `Connect lost the answer to that change: ${failureText(error)}. Check your agents above before trying again.`; }
    finally { working = undefined; approve.disabled = false; cancel.disabled = false; reflect(); reconcile(); }
  };
  const bind = () => {
    list = document.querySelector("#agent-list");
    planBox = document.querySelector("#agent-plan");
    changes = document.querySelector("#agent-plan-changes");
    generation = document.querySelector("#agent-plan-generation");
    message = document.querySelector("#agent-message");
    approve = document.querySelector("#agent-approve");
    cancel = document.querySelector("#agent-cancel");
    toolkit = document.querySelector("#agent-toolkit");
    if (!list || !planBox || !changes || !message || !approve || !cancel || boundList === list) return;
    if (!toolkit) {
      const label = Object.assign(document.createElement("label"), { textContent: "Toolkit for new attachments" });
      toolkit = Object.assign(document.createElement("select"), { id: "agent-toolkit" });
      label.append(toolkit, Object.assign(document.createElement("span"), { className: "hint", textContent: "The selected Toolkit controls tools for a new attachment." }));
      list.before?.(label);
    }
    if (boundList !== undefined) clearPlan();
    boundList = list;
    setToolkits(availableToolkits);
    approve.addEventListener("click", () => void decide("approve"));
    cancel.addEventListener("click", () => void decide("deny"));
    list.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-agent-action]");
      if (!button || working !== undefined) return;
      const { agentId, agentName: name, agentAction: kind } = button.dataset;
      void (async () => {
        clearPlan(); working = { agentId, label: "Preparing…" }; reflect(); message.textContent = "Preparing this change…";
        try {
          const selectedToolkitId = kind === "repair" ? button.dataset.agentToolkitId : toolkit?.value;
          const command = (kind === "attach" || kind === "repair") && selectedToolkitId ? { kind, agentId, toolkitId: selectedToolkitId } : { kind, agentId };
          const plan = await host.prepareAgent(command);
          if (plan.status !== "ready") { message.textContent = rejectionText[plan.reason] ?? "Connect refused that change."; return; }
          message.textContent = "";
          pending = { planId: plan.planId, planDigest: plan.planDigest, agentId, name, kind };
          if (generation) generation.textContent = plan.command.kind === "detach" ? "This will end the current attachment generation." : plan.command.kind === "acquire" ? "This installs only the pinned official agent package. Connecting its models and tools is a separate approval." : plan.command.kind === "update" ? "This updates the Connect-owned release. Your attachment generation does not change." : `This will use attachment generation ${plan.nextGeneration}.`;
          changes.replaceChildren(...plan.changeSummary.redactedChanges.map((text) => Object.assign(document.createElement("li"), { textContent: text })));
          planBox.hidden = false;
        } catch (error) { message.textContent = `Connect could not prepare that change: ${failureText(error)}`; }
        finally { working = undefined; reflect(); }
      })();
    });
    reflect();
  };
  bind();
  return { bind, reflect, setToolkits };
};

/** Human-only Catalogue search and policy explanation for the attached-agent view. */
export const policyExplanationTemplate = `<section class="connections" id="policy-explanation-panel" aria-label="Explain an attached agent's tool policy">
        <h2>Explain an attached agent's tool policy</h2>
        <p class="hint">Search the complete Catalogue, then select an exact tool to see the current owner policy for one attached agent. Results and explanations are generation-bound and are cleared when they become stale.</p>
        <form id="policy-explanation-search" autocomplete="off">
          <label>Attached agent<select id="policy-explanation-agent" required><option value="">Choose an attached agent</option></select></label>
          <label>Source label <span class="optional">optional</span><input id="policy-explanation-source-label" type="text" maxlength="256"></label>
          <label>Search text <span class="optional">optional</span><input id="policy-explanation-text" type="text" maxlength="256"></label>
          <button id="policy-explanation-submit" type="submit" class="primary">Search Catalogue</button>
        </form>
        <p id="policy-explanation-message" class="hint" role="status"></p>
        <ul id="policy-explanation-results" class="row-list"></ul>
        <button id="policy-explanation-next" type="button" hidden>Next Catalogue page</button>
        <div id="policy-explanation-facts" class="plan" hidden>
          <p class="plan-title">Current policy facts</p>
          <ul id="policy-explanation-facts-list"></ul>
        </div>
      </section>`;

export const createPolicyExplanationPanel = ({ host, failureText }) => {
  let form;
  let agent;
  let sourceLabel;
  let text;
  let search;
  let message;
  let results;
  let next;
  let explanation;
  let facts;
  let boundForm;
  let epoch = 0;
  let agents = [];
  let page;
  let selected;
  let busy = false;
  let latestCatalogueRevision;

  const clearExplanation = () => {
    selected = undefined;
    if (explanation) explanation.hidden = true;
    facts?.replaceChildren();
  };
  const clearResults = () => {
    page = undefined;
    clearExplanation();
    results?.replaceChildren();
    if (next) next.hidden = true;
  };
  const invalidateSelection = () => { epoch += 1; busy = false; clearResults(); };
  const fact = (label, value) => {
    const item = document.createElement("li");
    item.textContent = `${label}: ${value}`;
    return item;
  };
  const renderExplanation = (value) => {
    if (!explanation) return;
    facts?.replaceChildren();
    if (value.status === "failed") {
      facts?.append(fact("Policy explanation", value.message));
      explanation.hidden = false;
      return;
    }
    facts?.append(
      fact("Operation", `${value.operationLabel} (${value.operationKey})`),
      fact("Operation description", value.operationDescription),
      fact("Source", value.sourceLabel ?? "Not labelled"),
      fact("Address", JSON.stringify(value.address)),
      fact("Visibility", value.visible ? "visible" : "hidden"),
      fact("Effective action", value.action),
      fact("Toolkit action", value.toolkitAction),
      fact("Source minimum", value.sourceMinimum),
      fact("Effective reason", value.effectiveReason),
      fact("Policy source", value.policySource),
      fact("Matched rule", value.matchedRule === undefined ? "none" : `${value.matchedRule.ruleId} (${value.matchedRule.action}) ${JSON.stringify(value.matchedRule.selector)}`),
      fact("Required capability", value.requiredCapability ?? "none"),
      fact("Capability included", value.capabilityIncluded === undefined ? "not required" : value.capabilityIncluded ? "yes" : "no"),
      fact("Catalogue revision", value.catalogueRevision),
      fact("Attachment generation", value.attachmentGeneration),
      fact("Toolkit", `${value.toolkitLabel} (${value.toolkitId}) generation ${value.toolkitGeneration}`),
    );
    explanation.hidden = false;
  };
  const renderPage = () => {
    if (!results || !page) return;
    results.replaceChildren(...page.items.map((item, index) => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.policyResult = String(index);
      button.textContent = `${item.label}${item.sourceLabel ? ` · ${item.sourceLabel}` : ""}`;
      const detail = (label, value) => {
        const item = document.createElement("span");
        item.textContent = `${label}: ${value}`;
        return item;
      };
      row.append(button, detail("Description", item.description), detail("Catalogue revision", page.authorityRevision));
      return row;
    }));
    if (page.items.length === 0) results.append(fact("Catalogue", "No matching tools."));
    if (next) { next.hidden = page.nextCursor === null || page.nextCursor === undefined; next.disabled = busy; }
  };
  const setAgents = (value = []) => {
    const nextAgents = Array.isArray(value) ? value.filter((item) => item?.attached === true) : [];
    const currentSelection = selected && agents.find((item) => item.agentId === selected.agentId);
    const nextSelection = selected && nextAgents.find((item) => item.agentId === selected.agentId);
    if (selected && (nextSelection === undefined || currentSelection?.generation !== nextSelection.generation)) invalidateSelection();
    agents = nextAgents;
    if (!agent) return;
    const current = agent.value;
    agent.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "Choose an attached agent" }), ...agents.map((item) => Object.assign(document.createElement("option"), { value: item.agentId, textContent: item.displayName })));
    agent.value = agents.some((item) => item.agentId === current) ? current : "";
    if (search) search.disabled = agents.length === 0 || busy;
  };
  const setCatalogueRevision = (revision) => {
    if (!Number.isSafeInteger(revision)) return;
    if (page && page.authorityRevision !== revision) {
      invalidateSelection();
      if (message) message.textContent = "The Catalogue changed. Search again to select a current result.";
    }
    latestCatalogueRevision = revision;
  };
  const runSearch = async (event, cursor) => {
    event?.preventDefault?.();
    if (busy || !search) return;
    clearResults();
    if (!agent?.value) { message.textContent = "Choose an attached agent first."; return; }
    busy = true; search.disabled = true; if (next) next.disabled = true;
    const requestEpoch = epoch;
    const requestForm = form;
    const currentRequest = () => requestEpoch === epoch && requestForm === form;
    message.textContent = cursor ? "Loading the next Catalogue page…" : "Searching the Catalogue…";
    const query = { resourceKind: "tool" };
    if (cursor) query.cursor = cursor;
    else {
      const label = sourceLabel?.value;
      const term = text?.value.trim();
      if (label) query.sourceLabel = label;
      if (term) query.text = term;
    }
    try {
      const result = await host.searchCatalogue(query);
      if (!currentRequest()) return;
      if (!validCatalogueSearchPage(result)) throw new Error("Connect returned an invalid Catalogue page.");
      if (latestCatalogueRevision !== undefined && result.authorityRevision !== latestCatalogueRevision) { clearResults(); message.textContent = "The Catalogue changed while loading. Search again to select a current result."; return; }
      page = result;
      renderPage();
      message.textContent = result.status === "catalogue_changed" ? "The Catalogue changed. Search again to select a current result." : result.status === "degraded" ? "Catalogue results are available, but the source projection is currently degraded." : `${result.total} matching tool${result.total === 1 ? "" : "s"}. Select one to explain its policy.`;
    } catch (error) {
      if (!currentRequest()) return;
      clearResults();
      message.textContent = `Catalogue search failed: ${failureText(error)}`;
    } finally {
      if (currentRequest()) {
        busy = false;
        if (search) search.disabled = agents.length === 0;
        if (next) next.disabled = false;
        renderPage();
      }
    }
  };
  const explain = async (item) => {
    if (busy || !page || !agent?.value) return;
    selected = { agentId: agent.value, address: item.address, catalogueRevision: page.authorityRevision };
    if (explanation) explanation.hidden = false;
    facts?.replaceChildren(fact("Policy explanation", "Loading current policy facts…"));
    busy = true; if (search) search.disabled = true; if (next) next.disabled = true;
    const requestEpoch = epoch;
    const requestForm = form;
    const currentRequest = () => requestEpoch === epoch && requestForm === form;
    message.textContent = "Loading current policy facts…";
    try {
      const result = await host.explainPolicy(selected);
      if (!currentRequest()) return;
      if (!validPolicyExplanation(result) || result.agentId !== selected.agentId || result.catalogueRevision !== selected.catalogueRevision || !sameAddress(result.address, selected.address)) throw new Error("Connect returned policy facts for a different selection.");
      if (result.status === "available") selected = { ...selected, attachmentGeneration: result.attachmentGeneration };
      if (result.status === "failed" && result.reason === "stale_catalogue") {
        clearResults();
        message.textContent = "The Catalogue changed while this was selected. Search again for a current result.";
      } else {
        renderExplanation(result);
        message.textContent = result.status === "failed" ? `Policy explanation unavailable: ${result.message}` : "Showing the current owner policy facts.";
      }
    } catch (error) {
      if (!currentRequest()) return;
      clearExplanation();
      message.textContent = `Policy explanation failed: ${failureText(error)}`;
    } finally {
      if (currentRequest()) {
        busy = false;
        if (search) search.disabled = agents.length === 0;
        if (next) next.disabled = false;
      }
    }
  };
  const bind = () => {
    form = document.querySelector("#policy-explanation-search");
    agent = document.querySelector("#policy-explanation-agent");
    sourceLabel = document.querySelector("#policy-explanation-source-label");
    text = document.querySelector("#policy-explanation-text");
    search = document.querySelector("#policy-explanation-submit");
    message = document.querySelector("#policy-explanation-message");
    results = document.querySelector("#policy-explanation-results");
    next = document.querySelector("#policy-explanation-next");
    explanation = document.querySelector("#policy-explanation-facts");
    facts = document.querySelector("#policy-explanation-facts-list");
    if (!form || !agent || !search || !message || !results || boundForm === form) return;
    epoch += 1;
    if (boundForm !== undefined) clearResults();
    busy = false;
    boundForm = form;
    setAgents(agents);
    form.addEventListener("submit", (event) => void runSearch(event));
    next?.addEventListener("click", () => void runSearch(undefined, page?.nextCursor));
    agent.addEventListener("change", () => { invalidateSelection(); message.textContent = "Choose Search Catalogue to load current results."; });
    results.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-policy-result]");
      const index = button ? Number(button.dataset.policyResult) : NaN;
      if (Number.isSafeInteger(index) && page?.items[index]) void explain(page.items[index]);
    });
  };
  bind();
  return { bind, setAgents, setCatalogueRevision };
};

// Shared panel contract formerly split into package-panel.js.
/**
 * The Home Package actions enter the Packages owner through one reviewed plan.
 * This module owns only temporary browser state; Packages owns the durable plan.
 */
export const createPackagePanel = ({ host, value, failureText }) => {
  const form = document.querySelector("#package-install");
  const planBox = document.querySelector("#package-plan");
  const changes = document.querySelector("#package-plan-changes");
  const message = document.querySelector("#package-message");
  const approve = document.querySelector("#package-approve");
  const cancel = document.querySelector("#package-cancel");
  const sourceKind = document.querySelector("#package-source-kind");
  const locatorField = document.querySelector("#package-locator-field");
  const recoveryTarget = document.querySelector("#package-recovery-target");
  const recoveryReview = document.querySelector("#package-recovery-review");
  const recoveryChoiceField = document.querySelector("#package-recovery-choice-field");
  const recoveryChoice = document.querySelector("#package-recovery-choice");
  if (!form || !planBox || !changes || !message || !approve || !cancel || !sourceKind || !locatorField || !recoveryTarget || !recoveryReview || !recoveryChoiceField || !recoveryChoice || host.preparePackage === undefined) return () => undefined;
  let pending;
  let working = false;
  const fileSummary = (files) => {
    const shown = files.slice(0, 128).map((file) => `${file.path} [${file.sha256}, ${file.size} bytes; ${file.executable === true ? "executable" : "non-executable"}]`).join(", ");
    return files.length > 128 ? `${shown}, … ${files.length - 128} more files` : shown;
  };
  const executableSummary = (files) => files.filter((file) => file.executable === true).slice(0, 128).map((file) => file.path).join(", ") || "none";
  const clear = () => { pending = undefined; planBox.hidden = true; recoveryChoiceField.hidden = true; changes.replaceChildren(); };
  const prepare = (command) => {
    if (working) return;
    message.textContent = "Preparing this Package change…";
    void host.preparePackage(command).then((plan) => {
      if (plan.status !== "ready") { message.textContent = "Packages refused that change."; return; }
      const recovering = plan.command.kind === "recover";
      if (recovering && (!Array.isArray(plan.recoveryChoices) || plan.recoveryChoices.length === 0)) { message.textContent = "Packages did not provide a recovery choice for that generation."; return; }
      pending = { planId: plan.planId, planDigest: plan.planDigest, recoveryChoices: recovering ? plan.recoveryChoices : undefined };
      const desired = plan.command.desiredState === "enabled" ? "enabled" : "disabled";
      if (recovering) {
        recoveryChoice.replaceChildren(...plan.recoveryChoices.map((choice) => Object.assign(document.createElement("option"), { value: choice, textContent: choice === "complete_original_generation" ? "Complete the original generation" : "Roll back the original generation" })));
        recoveryChoiceField.hidden = false;
      } else recoveryChoiceField.hidden = true;
      changes.replaceChildren(
        Object.assign(document.createElement("li"), { textContent: recovering ? `Recovers ${plan.manifest.label} revision ${plan.manifest.revision} without creating another generation.` : `Stages ${plan.manifest.label} revision ${plan.manifest.revision}.` }),
        Object.assign(document.createElement("li"), { textContent: recovering ? "Choose whether to complete or roll back the same original generation." : `Desired state: ${desired}.` }),
        Object.assign(document.createElement("li"), { textContent: `Licence: ${plan.manifest.license}. Immutable Package digest: ${plan.manifest.rootSha256}.` }),
        ...(plan.projectionTargets === undefined ? [] : [Object.assign(document.createElement("li"), { textContent: `Affected agents: ${[...new Set(plan.projectionTargets.flatMap((target) => target.consumerAttachmentGenerations.map((consumer) => consumer.attachmentId)))].join(", ") || "none"}.` })]),
        ...(plan.manifest.unsupported ?? []).map((item) => Object.assign(document.createElement("li"), { textContent: `Unsupported and not executed: ${item.kind} ${item.id}.` })),
        ...plan.manifest.contributions.map((contribution) => Object.assign(document.createElement("li"), { textContent: contribution.kind === "connection_recipe" ? `Required connection: ${contribution.label} (${contribution.protocol}); inert until separate Connections approval.` : contribution.kind === "skill" ? `Portable Skill: ${contribution.name}; files: ${fileSummary(contribution.files)}; executable helpers: ${executableSummary(contribution.files)}.` : `Engine extension for certified agent ${contribution.agentId} ${contribution.agentVersion}; files: ${fileSummary(contribution.files)}; executable helpers: ${executableSummary(contribution.files)}.` })),
      );
      planBox.hidden = false; message.textContent = recovering ? "Review the original generation recovery and choose its outcome." : "Review the Package change, then approve it below."; planBox.scrollIntoView({ behavior: "smooth", block: "center" });
    }).catch((error) => { message.textContent = `Packages could not prepare that change: ${failureText(error)}`; });
  };
  const decide = async (decision) => {
    if (!pending || working) return;
    const selectedRecoveryChoice = pending.recoveryChoices === undefined ? undefined : value("#package-recovery-choice");
    if (pending.recoveryChoices !== undefined && !pending.recoveryChoices.includes(selectedRecoveryChoice)) { message.textContent = "Choose how to recover the original generation."; return; }
    const recovering = pending.recoveryChoices !== undefined;
    working = true; approve.disabled = true; cancel.disabled = true;
    message.textContent = decision === "approve" ? "Applying the Package…" : "Cancelling…";
    try {
      const result = await host.applyPackage(pending.planId, pending.planDigest, decision, selectedRecoveryChoice);
      clear();
      message.textContent = result.status === "applied" ? recovering ? "Package recovery completed through the Packages owner." : "Package installed through the Packages owner." : result.status === "rejected" ? "Packages refused that change." : "Package change was not applied.";
    } catch (error) { message.textContent = `Packages could not settle that change: ${failureText(error)}`; }
    finally { working = false; approve.disabled = false; cancel.disabled = false; }
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (working) return;
    const rootPath = value("#package-root");
    const selectedKind = value("#package-source-kind");
    if (selectedKind === "claude_plugin_directory" && (!rootPath.startsWith("/") || rootPath.length < 2)) { message.textContent = "Claude plugin directories must be an absolute local path."; return; }
    if (selectedKind === "external_descriptor" && (!rootPath.startsWith("/") || rootPath.length < 2)) { message.textContent = "External Package descriptor files must be an absolute local file path."; return; }
    const source = selectedKind === "external_descriptor" ? { kind: "external_descriptor", descriptorPath: rootPath } : selectedKind === "claude_plugin_directory" ? { kind: "claude_plugin_directory", rootPath, locator: `file://${rootPath}` } : { kind: "local_directory", rootPath, locator: value("#package-locator") };
    prepare({ kind: "install", source, label: value("#package-label"), license: value("#package-license"), desiredState: value("#package-state") });
  });
  sourceKind.addEventListener("change", () => {
    const selectedKind = value("#package-source-kind");
    const plugin = selectedKind === "claude_plugin_directory";
    const external = selectedKind === "external_descriptor";
    locatorField.hidden = plugin || external;
    const locator = document.querySelector("#package-locator");
    if (locator) locator.required = !plugin && !external;
  });
  const parseRecoveryTarget = (raw) => {
    try {
      const candidate = JSON.parse(raw);
      if (Object.prototype.toString.call(candidate) !== "[object Object]") return undefined;
      const { packageId, revision } = candidate;
      return Object.prototype.toString.call(packageId) === "[object String]" && packageId.length > 0 && Number.isSafeInteger(revision) && revision >= 1 ? { packageId, revision } : undefined;
    } catch { return undefined; }
  };
  recoveryReview.addEventListener("click", () => {
    const target = parseRecoveryTarget(recoveryTarget.value);
    if (target === undefined) { message.textContent = "Choose the Package recovery that needs attention."; return; }
    prepare({ kind: "recover", packageId: target.packageId, revision: target.revision });
  });
  approve.addEventListener("click", () => void decide("approve"));
  cancel.addEventListener("click", () => void decide("deny"));
  const controller = () => undefined;
  controller.prepare = prepare;
  return controller;
};

// Shared panel contract formerly split into toolkit-panel.js.
/**
 * The owner-facing editor for named toolkits.
 *
 * A toolkit is deliberately a small policy document: a default disposition
 * plus ordered rules which can narrow it by connection and tool operation.
 * This module owns only the temporary form state. The daemon remains the
 * authority for generations, validation, plans and applying a change.
 */
const rejection = {
  invalid_command: "Check the Toolkit name and every rule.",
  conflict: "That Toolkit changed while this was open. Review it again.",
  attached: "Disconnect agents using this Toolkit before deleting it.",
  invalid_confirmation: "That change is no longer on screen. Review it again.",
  owner_denied: "Nothing was changed.",
  plan_expired: "That change waited too long. Review it again.",
  generation_conflict: "That Toolkit changed while this was open. Review it again.",
  apply_failed: "Connect could not finish that Toolkit change.",
};

const actionLabel = (action) => action === "allow" ? "Allow" : action === "block" ? "Block" : "Require approval";
const text = (node, value) => { if (node) node.textContent = value; };
const value = (node) => node?.value?.trim() ?? "";
const emptyRule = (number) => ({ ruleId: `rule-${number}`, action: "require_approval", selector: { schema: "ToolkitSelectorV1" } });
const clone = (value) => JSON.parse(JSON.stringify(value));

/** A compact, dependency-free editor shared by the native window and browser. */
export const createToolkitPanel = ({ host, reconcile }) => {
  let list;
  let form;
  let slug;
  let label;
  let defaultAction;
  let rules;
  let addRule;
  let reset;
  let mode;
  let planBox;
  let planChanges;
  let approve;
  let cancel;
  let message;
  let boundForm;

  let selected;
  let ruleState = [];
  let pending;
  let working = false;
  let latest = [];

  const clearPlan = () => { pending = undefined; planBox.hidden = true; planChanges.replaceChildren(); };
  const resetEditor = () => {
    selected = undefined;
    ruleState = [];
    form.reset();
    defaultAction.value = "require_approval";
    text(mode, "Create a Toolkit");
    text(reset, "Clear");
    renderRules();
  };
  const renderRules = () => {
    rules.replaceChildren(...ruleState.map((rule, index) => {
      const row = document.createElement("div");
      row.className = "toolkit-rule";
      const scope = document.createElement("input");
      scope.type = "text";
      scope.placeholder = "Connection ID (optional)";
      scope.value = rule.selector.connectionId ?? "";
      scope.setAttribute("aria-label", `Rule ${index + 1} connection ID`);
      const operation = document.createElement("input");
      operation.type = "text";
      operation.placeholder = "Tool operation (optional)";
      operation.value = rule.selector.operationKey?.value ?? "";
      operation.setAttribute("aria-label", `Rule ${index + 1} operation`);
      const kind = document.createElement("select");
      kind.setAttribute("aria-label", `Rule ${index + 1} operation match`);
      for (const entry of [["prefix", "Starts with"], ["exact", "Exactly"]]) {
        const option = document.createElement("option"); option.value = entry[0]; option.textContent = entry[1]; kind.append(option);
      }
      kind.value = rule.selector.operationKey?.kind ?? "prefix";
      const action = document.createElement("select");
      action.setAttribute("aria-label", `Rule ${index + 1} action`);
      for (const entry of [["allow", "Allow"], ["require_approval", "Require approval"], ["block", "Block"]]) {
        const option = document.createElement("option"); option.value = entry[0]; option.textContent = entry[1]; action.append(option);
      }
      action.value = rule.action;
      const remove = document.createElement("button");
      remove.type = "button"; remove.textContent = "Remove rule";
      const update = () => {
        const connectionId = value(scope);
        const operationValue = value(operation);
        const selector = { schema: "ToolkitSelectorV1" };
        if (connectionId) Object.assign(selector, { authorityId: "local", connectionId, resourceKind: "tool" });
        if (operationValue) Object.assign(selector, { operationKey: { kind: kind.value, value: operationValue } });
        ruleState[index] = {
          ruleId: rule.ruleId,
          position: index,
          action: action.value,
          selector,
        };
      };
      for (const control of [scope, operation, kind, action]) control.addEventListener("input", update);
      for (const control of [kind, action]) control.addEventListener("change", update);
      remove.addEventListener("click", () => { ruleState.splice(index, 1); renderRules(); });
      row.append(scope, operation, kind, action, remove);
      return row;
    }));
  };
  const command = () => {
    const common = { slug: value(slug), label: value(label), defaultAction: defaultAction.value, rules: ruleState.map((rule, position) => ({ ...rule, position })) };
    return selected === undefined ? { kind: "create", ...common } : { kind: "update", toolkitId: selected.toolkitId, generation: selected.generation, ...common };
  };
  const decide = async (decision) => {
    if (!pending || working) return;
    working = true; approve.disabled = true; cancel.disabled = true;
    text(message, decision === "approve" ? "Applying this Toolkit…" : "Cancelling…");
    try {
      const result = await host.applyToolkit(pending.planId, pending.planDigest, decision);
      clearPlan();
      text(message, result.status === "applied"
        ? result.lifecycleState === "tombstoned" ? "Toolkit deleted." : "Toolkit saved. Attach agents to it when connecting them."
        : rejection[result.reason] ?? "Connect refused that Toolkit change.");
      if (result.status === "applied") resetEditor();
    } catch (error) { text(message, `Connect could not settle that Toolkit: ${error instanceof Error ? error.message : String(error)}`); }
    finally { working = false; approve.disabled = false; cancel.disabled = false; reconcile(); }
  };
  const review = async (candidate) => {
    if (working) return;
    clearPlan(); working = true; text(message, "Preparing this Toolkit change…");
    try {
      const plan = await host.prepareToolkit(candidate);
      if (plan.status !== "ready") { text(message, rejection[plan.reason] ?? "Connect refused that Toolkit change."); return; }
      pending = plan;
      planChanges.replaceChildren(...(candidate.kind === "delete" ? ["Deletes this Toolkit. Agents still using it must be disconnected first."] : [
        `${candidate.kind === "create" ? "Creates" : "Updates"} ${candidate.label}.`,
        `Default action: ${actionLabel(candidate.defaultAction)}.`,
        `${candidate.rules.length} ordered rule${candidate.rules.length === 1 ? "" : "s"}.`,
      ]).map((item) => Object.assign(document.createElement("li"), { textContent: item })));
      planBox.hidden = false; text(message, "");
    } catch (error) { text(message, `Connect could not prepare that Toolkit: ${error instanceof Error ? error.message : String(error)}`); }
    finally { working = false; }
  };
  const bind = () => {
    list = document.querySelector("#toolkit-list");
    form = document.querySelector("#toolkit-form");
    slug = document.querySelector("#toolkit-slug");
    label = document.querySelector("#toolkit-label");
    defaultAction = document.querySelector("#toolkit-default-action");
    rules = document.querySelector("#toolkit-rules");
    addRule = document.querySelector("#toolkit-add-rule");
    reset = document.querySelector("#toolkit-reset");
    mode = document.querySelector("#toolkit-mode");
    planBox = document.querySelector("#toolkit-plan");
    planChanges = document.querySelector("#toolkit-plan-changes");
    approve = document.querySelector("#toolkit-approve");
    cancel = document.querySelector("#toolkit-cancel");
    message = document.querySelector("#toolkit-message");
    if (!list || !form || !slug || !label || !defaultAction || !rules || !addRule || !reset || !mode || !planBox || !planChanges || !approve || !cancel || !message || boundForm === form) return;
    if (boundForm !== undefined) clearPlan();
    boundForm = form;
    form.addEventListener("submit", (event) => { event.preventDefault(); void review(command()); });
    addRule.addEventListener("click", () => { ruleState.push(emptyRule(ruleState.length + 1)); renderRules(); });
    reset.addEventListener("click", resetEditor);
    approve.addEventListener("click", () => void decide("approve"));
    cancel.addEventListener("click", () => void decide("deny"));
    list.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-toolkit-action]");
      if (!button || working) return;
      const toolkit = latest.find((item) => item.toolkitId === button.dataset.toolkitId);
      if (!toolkit) return;
      if (button.dataset.toolkitAction === "delete") { void review({ kind: "delete", toolkitId: toolkit.toolkitId, generation: toolkit.generation }); return; }
      selected = toolkit; slug.value = toolkit.slug; label.value = toolkit.label; defaultAction.value = toolkit.defaultAction; ruleState = clone(toolkit.rules); text(mode, `Edit ${toolkit.label}`); text(reset, "Create another"); clearPlan(); renderRules();
    });
    resetEditor();
    render(latest);
  };
  const render = (toolkits = []) => {
    latest = toolkits;
    if (!list) return;
    const signature = JSON.stringify(toolkits.map((item) => [item.toolkitId, item.generation, item.label, item.defaultAction, item.rules?.length]));
    if (list.dataset.signature === signature) return;
    list.dataset.signature = signature;
    list.replaceChildren(...toolkits.map((toolkit) => {
      const item = document.createElement("li");
      const name = document.createElement("span"); name.className = "row-name"; name.textContent = toolkit.label;
      const state = document.createElement("span"); state.className = "row-state"; state.textContent = `${actionLabel(toolkit.defaultAction)} by default · ${toolkit.rules.length} rule${toolkit.rules.length === 1 ? "" : "s"}${toolkit.capabilities?.includes("financial") ? " · Financial capability" : ""}`;
      const edit = document.createElement("button"); edit.type = "button"; edit.dataset.toolkitAction = "edit"; edit.dataset.toolkitId = toolkit.toolkitId; edit.textContent = "Edit";
      item.append(name, state, edit);
      if (toolkit.slug !== "default" && toolkit.slug !== "financial") { const remove = document.createElement("button"); remove.type = "button"; remove.dataset.toolkitAction = "delete"; remove.dataset.toolkitId = toolkit.toolkitId; remove.textContent = "Delete"; item.append(remove); }
      return item;
    }));
    if (toolkits.length === 0) list.replaceChildren(Object.assign(document.createElement("li"), { textContent: "No Toolkits are available." }));
  };
  bind();
  return { bind, render };
};

// Shared panel contract formerly split into mcp-app-boundary.js.
const valueTag = (value) => Object.prototype.toString.call(value);
const isText = (value) => valueTag(value) === "[object String]";
export const isJsonRecord = (value) => value !== null && !Array.isArray(value) && valueTag(value) === "[object Object]";
const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
const identifier = (value, maximum = 512) => isText(value) && value.length > 0 && value.length <= maximum;
const isArtifactId = (value) => isText(value) && /^[0-9a-f-]{36}$/.test(value);
const isDigest = (value) => isText(value) && /^[0-9a-f]{64}$/.test(value);
const isArtifactIdList = (value) => Array.isArray(value) && value.every(isArtifactId);
const validMcpAppUrl = (value) => /^http:\/\/127\.0\.0\.1:\d+\/v1\/apps\/[A-Za-z0-9_-]{43}$/.test(value);
const validResourceAddress = (value) => isJsonRecord(value)
  && onlyKeys(value, ["schema", "authorityId", "connectionId", "connectionGeneration", "resourceKind", "operationKey"])
  && value.schema === "ResourceAddressV1"
  && (value.authorityId === "local" || value.authorityId === "enclavis")
  && identifier(value.connectionId)
  && Number.isSafeInteger(value.connectionGeneration) && value.connectionGeneration >= 1
  && (value.resourceKind === "model" || value.resourceKind === "tool")
  && identifier(value.operationKey);
const sameAddress = (left, right) => validResourceAddress(left) && validResourceAddress(right) && left.schema === right.schema && left.authorityId === right.authorityId && left.connectionId === right.connectionId && left.connectionGeneration === right.connectionGeneration && left.resourceKind === right.resourceKind && left.operationKey === right.operationKey;
const validResourceSummary = (value) => isJsonRecord(value)
  && onlyKeys(value, ["address", "label", "sourceLabel", "description"])
  && validResourceAddress(value.address)
  && value.address.resourceKind === "tool"
  && identifier(value.label) && isText(value.description)
  && (value.sourceLabel === undefined || isText(value.sourceLabel));
const validCatalogueSearchPage = (value) => {
  if (!isJsonRecord(value) || value.schema !== "SearchPageV1" || !Array.isArray(value.items) || !value.items.every(validResourceSummary) || !Number.isSafeInteger(value.authorityRevision) || value.authorityRevision < 0 || !Number.isSafeInteger(value.total) || value.total < value.items.length || (value.nextCursor !== null && !identifier(value.nextCursor))) return false;
  if (value.nextCursor !== null && (value.items.length === 0 || value.total <= value.items.length)) return false;
  if (value.status === "empty") return onlyKeys(value, ["schema", "status", "items", "nextCursor", "total", "authorityRevision"]) && value.items.length === 0 && value.nextCursor === null && value.total === 0 && value.authorityRevision === 0;
  if (value.status === "catalogue_changed") return onlyKeys(value, ["schema", "status", "items", "nextCursor", "total", "authorityRevision"]) && value.items.length === 0 && value.nextCursor === null && value.total === 0;
  if (value.status === "ready") return onlyKeys(value, ["schema", "status", "items", "nextCursor", "total", "authorityRevision"]);
  return value.status === "degraded" && onlyKeys(value, ["schema", "status", "items", "nextCursor", "total", "authorityRevision", "degradation"]) && ["authority_unavailable", "stale_projection", "partial_catalogue"].includes(value.degradation);
};
const validSelector = (value) => {
  if (!isJsonRecord(value) || value.schema !== "ToolkitSelectorV1" || !onlyKeys(value, ["schema", "authorityId", "connectionId", "resourceKind", "operationKey"])) return false;
  if (value.authorityId !== undefined && !["local", "enclavis"].includes(value.authorityId)) return false;
  if (value.connectionId !== undefined && !identifier(value.connectionId)) return false;
  if (value.resourceKind !== undefined && value.resourceKind !== "tool") return false;
  return value.operationKey === undefined || isJsonRecord(value.operationKey) && onlyKeys(value.operationKey, ["kind", "value"]) && ["exact", "prefix"].includes(value.operationKey.kind) && identifier(value.operationKey.value);
};
const validMatchedRule = (value) => isJsonRecord(value)
  && onlyKeys(value, ["ruleId", "action", "selector"])
  && identifier(value.ruleId)
  && ["allow", "require_approval", "block"].includes(value.action)
  && validSelector(value.selector);
const validPolicyExplanation = (value) => {
  if (!isJsonRecord(value) || value.schema !== "PolicyExplanationV1" || !identifier(value.agentId) || !Number.isSafeInteger(value.catalogueRevision) || value.catalogueRevision < 0 || !validResourceAddress(value.address)) return false;
  if (value.status === "failed") return onlyKeys(value, ["schema", "status", "agentId", "catalogueRevision", "address", "reason", "message"]) && ["stale_catalogue", "unknown_address", "unattached_agent", "missing_toolkit", "missing_operation"].includes(value.reason) && identifier(value.message);
  if (value.status !== "available" || !onlyKeys(value, ["schema", "status", "agentId", "attachmentId", "attachmentGeneration", "catalogueRevision", "address", "sourceLabel", "operationKey", "operationLabel", "operationDescription", "toolkitId", "toolkitGeneration", "toolkitLabel", "visible", "action", "toolkitAction", "sourceMinimum", "effectiveReason", "policySource", "matchedRule", "requiredCapability", "capabilityIncluded"])) return false;
  return identifier(value.attachmentId)
    && Number.isSafeInteger(value.attachmentGeneration) && value.attachmentGeneration >= 1
    && identifier(value.operationKey) && value.operationKey === value.address.operationKey
    && isText(value.operationLabel) && isText(value.operationDescription)
    && identifier(value.toolkitId) && Number.isSafeInteger(value.toolkitGeneration) && value.toolkitGeneration >= 1 && isText(value.toolkitLabel)
    && valueTag(value.visible) === "[object Boolean]"
    && ["allow", "require_approval", "block"].includes(value.action)
    && ["allow", "require_approval", "block"].includes(value.toolkitAction)
    && ["allow", "require_approval", "block"].includes(value.sourceMinimum)
    && ["toolkit", "source_minimum", "missing_capability", "toolkit_and_source"].includes(value.effectiveReason)
    && ["toolkit_default", "matched_rule"].includes(value.policySource)
    && (value.sourceLabel === undefined || isText(value.sourceLabel))
    && (value.matchedRule === undefined || validMatchedRule(value.matchedRule))
    && (value.requiredCapability === undefined || value.requiredCapability === "financial")
    && (value.capabilityIncluded === undefined || valueTag(value.capabilityIncluded) === "[object Boolean]")
    && (value.policySource === "matched_rule") === (value.matchedRule !== undefined)
    && (value.requiredCapability === undefined) === (value.capabilityIncluded === undefined);
};

export const mcpAppReadRequest = (value) => {
  if (!isJsonRecord(value) || value.schema !== "EnclavisMcpAppBridgeV1" || value.operation !== "read_artifact" || !isText(value.requestId) || value.requestId.length === 0 || value.requestId.length > 128 || !isArtifactId(value.artifactId)) return undefined;
  return { requestId: value.requestId, artifactId: value.artifactId };
};

export const validMcpAppArtifact = (value, artifactId) => isJsonRecord(value) && value.schema === "McpAppArtifactReadV1" && value.artifactId === artifactId && isDigest(value.sha256) && isText(value.mediaType) && isText(value.contentBase64);

export const validMcpApp = (value, artifactId) => isJsonRecord(value) && value.schema === "McpAppOpenV1" && value.artifactId === artifactId && isDigest(value.sha256) && isArtifactIdList(value.declaredArtifactIds) && isText(value.bridgeToken) && /^[A-Za-z0-9_-]{43}$/.test(value.bridgeToken) && isText(value.url) && validMcpAppUrl(value.url);
