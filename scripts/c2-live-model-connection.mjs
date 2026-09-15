import { execFileSync } from "node:child_process";

const tag = (value) => Object.prototype.toString.call(value);
const text = (value) => tag(value) === "[object String]" && value.trim().length > 0 ? value.trim() : undefined;
const callable = (value) => ["[object Function]", "[object AsyncFunction]"].includes(tag(value));
const fail = (message) => { throw new Error(`C2 live model connection ${message}`); };

const pageState = async (observer) => JSON.parse(await observer.cdp.evaluate(`JSON.stringify({
  modelPlan: document.querySelector("#model-plan")?.hidden === false,
  modelAuthorization: document.querySelector("#model-authorization")?.hidden === false,
  modelMessage: document.querySelector("#model-message")?.textContent ?? "",
  sources: [...document.querySelectorAll("#connection-list li")].map((row) => row.textContent.replace(/\\s+/g, " ").trim())
})`));

const openProviderAuthorization = (url, browser) => {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") fail("refused a non-HTTPS authorization URL");
  execFileSync("open", ["-a", browser, parsed.toString()], { stdio: "ignore", timeout: 15_000 });
};

const selectDiscoveredModel = async ({ observer, eventually, status, provider }) => {
  const selection = await eventually(async () => {
    const encoded = await observer.cdp.evaluate(`JSON.stringify([...document.querySelectorAll("#connection-list li")].map((row) => {
      const picker = row.querySelector("select[data-model-connection-id]");
      const button = row.querySelector("button[data-model-select]");
      const choices = picker ? [...picker.options].map((option) => option.value).filter(Boolean) : [];
      return { text: row.textContent.replace(/\\s+/g, " ").trim(), connectionId: button?.dataset.connectionId, selectedModel: picker?.value, choices };
    }).find((row) => row.text.includes(${JSON.stringify("Model · ")} + ${JSON.stringify(provider)}) && typeof row.connectionId === "string" && row.choices.length > 0) ?? null)`);
    const row = tag(encoded) === "[object String]" ? JSON.parse(encoded) : undefined;
    return row?.connectionId && Array.isArray(row.choices) && row.choices.length > 0 ? row : undefined;
  }, "Desktop did not offer a discovered subscription model", 90_000);
  const modelName = text(selection.selectedModel) ?? text(selection.choices[0]);
  if (modelName === undefined) fail("received an empty discovered model name");
  if (selection.selectedModel !== modelName) {
    const selected = await observer.cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll("button[data-model-select]")].find((candidate) => candidate.dataset.connectionId === ${JSON.stringify(selection.connectionId)});
      const picker = button?.parentElement?.querySelector("select[data-model-connection-id]");
      if (!picker || ![...picker.options].some((option) => option.value === ${JSON.stringify(modelName)})) return false;
      picker.value = ${JSON.stringify(modelName)};
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      button.click();
      return true;
    })()`);
    if (selected !== true) fail("could not select the discovered subscription model");
  }
  const connected = await eventually(async () => {
    const current = await status();
    return current.product?.connections?.models?.find((connection) => connection.connectionId === selection.connectionId && connection.modelKey === modelName);
  }, "canonical model selection did not settle", 90_000);
  return { modelName, connectionId: selection.connectionId, connectionGeneration: connected.generation };
};

export const connectC2LiveModel = async ({ observer, config, status, eventually, browser = "Safari", setStage = () => undefined }) => {
  if (!observer?.cdp || !callable(status) || !callable(eventually)) fail("requires the Desktop observer, status reader, and bounded waiter");
  if (config?.auth !== "api_key" && config?.auth !== "oauth") fail("requires auth=api_key or auth=oauth");
  const before = await status();
  const beforeModels = Array.isArray(before.product?.connections?.models) ? before.product.connections.models : [];
  const modelsBefore = beforeModels.length;
  const connectionIdsBefore = new Set(beforeModels.map((connection) => connection.connectionId));
  let provider = text(config.provider);
  if (config.auth === "oauth") {
    const profile = config.oauthProfile ?? "codex_subscription";
    const label = profile === "claude_subscription" ? "Claude" : "ChatGPT / Codex";
    const chosen = await observer.cdp.evaluate(`(() => { const button = [...document.querySelectorAll("#model-provider-options button")].find((candidate) => candidate.textContent?.includes(${JSON.stringify(label)})); button?.click(); return button !== undefined; })()`);
    if (chosen !== true) fail(`Desktop did not offer ${label}`);
    provider = text(await observer.cdp.evaluate('document.getElementById("model-provider")?.value'));
    if (provider === undefined) fail("Desktop did not resolve the subscription provider");
    const kind = await observer.cdp.evaluate('document.getElementById("model-credential-kind")?.value');
    if (kind !== "oauth") fail("subscription provider did not select OAuth");
    await observer.cdp.evaluate('window.__enclavisC2AuthorizationUrl = undefined; window.open = (url) => { window.__enclavisC2AuthorizationUrl = typeof url === "string" ? url : undefined; return { closed: false }; }');
  } else {
    if (text(config.endpoint) === undefined || provider === undefined || text(config.name) === undefined) fail("direct mode requires endpoint, provider, and model name");
    await observer.cdp.evaluate(`(() => {
      const set = (id, value) => { const input = document.getElementById(id); if (!input) throw new Error("missing model field"); input.value = value; };
      set("model-provider", ${JSON.stringify(config.provider)}); set("model-endpoint", ${JSON.stringify(config.endpoint)}); set("model-name", ${JSON.stringify(config.name)}); set("model-credential-kind", "api_key");
      document.getElementById("model-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
      ${config.key === undefined ? "" : `set("model-key", ${JSON.stringify(config.key)});`}
    })()`);
  }
  setStage("model_review");
  await observer.cdp.evaluate('document.getElementById("model-review")?.click()');
  await eventually(async () => (await pageState(observer)).modelPlan === true ? true : undefined, "Desktop did not render the model review", 90_000);
  setStage("model_commit");
  await observer.cdp.evaluate('document.getElementById("model-approve")?.click()');
  if (config.auth === "api_key") {
    await eventually(async () => {
      const page = await pageState(observer);
      if (page.modelMessage.includes("Connected.")) return true;
      if (text(page.modelMessage) !== undefined && !page.modelMessage.startsWith("Saving")) fail(`Desktop refused the direct model: ${page.modelMessage.slice(0, 256)}`);
      return undefined;
    }, "Desktop could not connect the direct model", 90_000);
    setStage("model_post_status");
    const connected = await eventually(async () => {
      const current = await status();
      const candidates = current.product?.connections?.models?.filter((connection) => !connectionIdsBefore.has(connection.connectionId) && connection.provider === provider && connection.modelKey === config.name) ?? [];
      return candidates.length === 1 ? candidates[0] : undefined;
    }, "canonical direct model identity did not settle", 90_000);
    return { provider, modelName: config.name, connectionId: connected.connectionId, connectionGeneration: connected.generation };
  }
  await eventually(async () => (await pageState(observer)).modelAuthorization === true ? true : undefined, "Desktop did not render the subscription authorization handoff", 90_000);
  const authorizationUrl = await observer.cdp.evaluate("window.__enclavisC2AuthorizationUrl");
  if (text(authorizationUrl) === undefined) fail("Desktop did not provide the subscription authorization URL");
  openProviderAuthorization(authorizationUrl, browser);
  const pending = await eventually(async () => {
    const current = await status();
    return current.product?.connections?.pendingAuthorizations?.find((entry) => entry.state === "authorization_pending");
  }, "canonical subscription authorization did not become pending", 90_000);
  await eventually(async () => {
    const current = await status();
    return current.product?.connections?.pendingAuthorizations?.some((entry) => entry.planId === pending.planId && entry.planDigest === pending.planDigest && entry.state === "authorized") ? true : undefined;
  }, "subscription authorization did not complete", 10 * 60_000);
  await observer.cdp.evaluate('document.getElementById("model-authorization-complete")?.click()');
  setStage("model_post_status");
  await eventually(async () => {
    const current = await status();
    const count = Array.isArray(current.product?.connections?.models) ? current.product.connections.models.length : 0;
    return count > modelsBefore ? true : undefined;
  }, "subscription model catalogue did not populate", 90_000);
  return { provider, ...await selectDiscoveredModel({ observer, eventually, status, provider }) };
};
