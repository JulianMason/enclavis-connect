import { createVisibleRefreshController } from "./refresh-controller.js";
import { modelProviderProfile, modelProviderProfiles } from "./model-provider-directory.js";
import { executorPresetDirectory } from "./preset-directory.js";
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
    const result = await requestJson(path, { ...options, headers: { ...(options.headers ?? {}), Authorization: `Bearer ${session}` } });
    if (result.status === 401) sessionStorage.removeItem("enclavis-connect-session");
    return answered(result);
  };
  const post = (path, value) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  return {
    status: () => call("/v1/ui/status", { method: "POST" }),
    lifecycle: (action) => post("/v1/ui/lifecycle", { action }),
    openAgentPane: async () => ({ schema: "WorkbenchOpenResultV1", status: "unsupported", reason: "unsupported_host" }),
    prepareConnection: (command) => post("/v1/ui/connections/prepare", command),
    preparePackageRecipe: (command) => post("/v1/ui/package-recipes/prepare", command),
    applyConnection: (planId, planDigest, decision) => post("/v1/ui/connections/apply", { planId, planDigest, decision }),
    resumeInvocation: (invocationId, continuationId, decision) => post("/v1/ui/invocations/resume", { invocationId, continuationId, decision }),
    openMcpApp: (artifactId) => post("/v1/ui/apps/open", { artifactId }),
    readMcpAppArtifact: (bridgeToken, artifactId) => post("/v1/ui/apps/read", { bridgeToken, artifactId }),
    openAuthorization: (url) => {
      const opened = window.open(url, "_blank", "noopener,noreferrer");
      if (!opened) throw new Error("Your browser blocked the provider sign-in window. Allow it, then try again.");
    },
    prepareAgent: (command) => post("/v1/ui/agents/prepare", command),
    applyAgent: (planId, planDigest, decision) => post("/v1/ui/agents/apply", { planId, planDigest, decision }),
    preparePackage: (command) => post("/v1/ui/packages/prepare", command),
    applyPackage: (planId, planDigest, decision, recoveryChoice) => {
      const confirmation = { planId, planDigest, decision };
      if (recoveryChoice !== undefined) confirmation.recoveryChoice = recoveryChoice;
      return post("/v1/ui/packages/apply", confirmation);
    },
  };
};

const host = invoke
  ? {
      status: () => invoke("connect_status"),
      lifecycle: (action) => invoke("connect_lifecycle", { action }),
      openAgentPane: (agentId) => invoke("connect_workbench_open_agent_pane", { agentId }),
      prepareConnection: (command) => invoke("connect_connection_prepare", { command }),
      preparePackageRecipe: (command) => invoke("connect_package_recipe_prepare", { command }),
      applyConnection: (planId, planDigest, decision) => invoke("connect_connection_apply", { planId, planDigest, decision }),
      resumeInvocation: (invocationId, continuationId, decision) => invoke("connect_invocation_resume", { invocationId, continuationId, decision }),
      openMcpApp: (artifactId) => invoke("connect_mcp_app_open", { artifactId }),
      readMcpAppArtifact: (bridgeToken, artifactId) => invoke("connect_mcp_app_read", { bridgeToken, artifactId }),
      openAuthorization: (url) => invoke("connect_open_authorization", { url }),
      prepareAgent: (command) => invoke("connect_agent_prepare", { command }),
      applyAgent: (planId, planDigest, decision) => invoke("connect_agent_apply", { planId, planDigest, decision }),
      preparePackage: (command) => invoke("connect_package_prepare", { command }),
      applyPackage: (planId, planDigest, decision, recoveryChoice) => {
        const confirmation = { planId, planDigest, decision };
        if (recoveryChoice !== undefined) confirmation.recoveryChoice = recoveryChoice;
        return invoke("connect_package_apply", confirmation);
      },
    }
  : await browserHost();
const status = document.querySelector("#daemon-status");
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
      try { const result = await host.resumeInvocation(item.invocationId, item.continuationId, decision); approvalMessage.textContent = result.status === "completed" ? "The approved request completed." : result.status === "failed" && result.reason === "permission_denied" ? "The request was denied before it reached the source." : result.status === "failed" ? `Connect could not complete that request: ${result.message}` : "Connect could not determine whether that request completed."; refreshController.reconcile(); }
      catch (error) { approvalMessage.textContent = `Connect could not settle that approval: ${failureText(error)}`; refreshController.reconcile(); }
      finally { approve.disabled = false; deny.disabled = false; }
    };
    approve.addEventListener("click", () => void decide("approve")); deny.addEventListener("click", () => void decide("deny"));
    row.append(prompt, approve, deny); return row;
  }));
};
const renderModelRecovery = (items = []) => {
  const box = document.querySelector("#model-recovery");
  if (!box) return;
  box.replaceChildren(); box.hidden = items.length === 0;
  for (const item of items) {
    const text = document.createElement("p"); text.textContent = `${item.state === "authorized" ? "Finish connecting" : "Continue sign-in"}: ${item.label} (${item.provider})`;
    const button = document.createElement("button"); button.type = "button"; button.textContent = item.state === "authorized" ? "Finish connecting" : "Continue sign-in";
    button.addEventListener("click", () => void (async () => {
      button.disabled = true;
      try {
        const result = await host.applyConnection(item.planId, item.planDigest, "approve");
        if (result.planId !== item.planId || (result.status === "applied" && result.planDigest !== item.planDigest) || (result.status === "authorization_pending" && result.planDigest !== item.planDigest)) throw new Error("Connect returned an answer for a different recovery plan");
        if (result.status === "authorization_pending") await host.openAuthorization(result.authorizationUrl);
        else if (result.status === "applied") { box.hidden = true; refreshController.reconcile(); }
      } catch (error) { const message = document.createElement("p"); message.textContent = `Connect could not continue ${item.provider}: ${failureText(error)}`; box.append(message); }
      finally { button.disabled = false; }
    })());
    box.append(text, button);
  }
};
let refreshCount = 0;
let workbenchProjectionKey;
let explicitWorkbenchResult;
let workbenchReady = false;
let workbenchOpening = false;
const refresh = async () => {
  let frameStatus;
  let projection;
  try {
    const value = await host.status();
    projection = render(value);
    reflectWorkbench(value.product?.workbench);
    renderApprovals(value.pendingApprovals);
    renderModelRecovery(value.product?.connections?.pendingAuthorizations ?? []);
    reflectPanels();
    frameStatus = { kind: "healthy", statusSnapshot: value };
  } catch (error) {
    projection = render();
    reflectWorkbench(undefined, true);
    renderApprovals([]);
    renderModelRecovery([]);
    reflectPanels();
    frameStatus = { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
    if (transport.textContent !== "Waiting for the one local owner") transport.textContent = "Waiting for the one local owner";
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
const workbenchStatus = document.querySelector("#workbench-status");
const workbenchOpen = document.querySelector("#workbench-open");
const workbenchProjectionSignature = (workbench) => workbench === undefined ? undefined : JSON.stringify([workbench.status, workbench.reason, workbench.compatibleAgentIds]);
const workbenchResultText = (result) => {
  if (result.status === "focused") return "Codex Workbench focused.";
  if (result.reason === "unsupported_host") return "Workbench requires the native desktop host.";
  return `Workbench unavailable: ${result.reason ?? "open_outcome_unknown"}`;
};
const showWorkbenchResult = (result) => { if (workbenchStatus) workbenchStatus.textContent = workbenchResultText(result); };
const reflectWorkbench = (workbench, preserveExplicit = false) => {
  if (!workbenchStatus || !workbenchOpen) return;
  if (preserveExplicit && explicitWorkbenchResult !== undefined) { showWorkbenchResult(explicitWorkbenchResult); workbenchOpen.disabled = workbenchOpening; return; }
  const nextKey = workbenchProjectionSignature(workbench);
  if (nextKey !== undefined && workbenchProjectionKey !== undefined && nextKey !== workbenchProjectionKey) explicitWorkbenchResult = undefined;
  if (nextKey !== undefined) workbenchProjectionKey = nextKey;
  if (explicitWorkbenchResult !== undefined) { showWorkbenchResult(explicitWorkbenchResult); workbenchOpen.disabled = workbenchOpening; return; }
  const ready = workbench?.status === "ready" && Array.isArray(workbench.compatibleAgentIds) && workbench.compatibleAgentIds.includes("codex");
  workbenchReady = ready;
  workbenchOpen.disabled = !ready || workbenchOpening;
  workbenchStatus.textContent = ready ? "Codex Workbench is available. The folder picker is required for each open." : workbench?.reason === "herdr_protocol_unsupported" ? "Workbench is unavailable: the running Herdr server does not speak the pinned protocol." : "Workbench is unavailable on this host.";
};
workbenchOpen?.addEventListener("click", () => {
  if (!workbenchReady) return;
  workbenchOpening = true;
  workbenchOpen.disabled = true;
  explicitWorkbenchResult = { status: "pending" };
  showWorkbenchResult(explicitWorkbenchResult);
  void host.openAgentPane("codex").then((result) => { explicitWorkbenchResult = result; showWorkbenchResult(result); }).catch((error) => { explicitWorkbenchResult = { status: "unknown", reason: failureText(error) }; showWorkbenchResult(explicitWorkbenchResult); }).finally(() => { workbenchOpening = false; refreshController.reconcile(); });
});
document.querySelector("#stop").addEventListener("click", () => void action("stop", "Stopping connectd…"));
document.querySelector("#uninstall-preserve").addEventListener("click", () => void action("uninstall-preserve", "Removing connectd; keeping local data…", "Remove connectd? The application itself stays in Applications and local data will be kept."));
document.querySelector("#uninstall-remove").addEventListener("click", () => void action("uninstall-remove", "Removing connectd and local data…", "Remove connectd and its local data? The application itself stays in Applications. This cannot be undone."));
document.addEventListener("visibilitychange", () => refreshController.handleVisibilityChange());
window.addEventListener("focus", () => refreshController.handleFocus());
window.addEventListener("blur", () => refreshController.handleBlur());

const value = (id) => document.querySelector(id)?.value ?? "";
const failureText = (error) => (error instanceof Error ? error.message : String(error));
const mcpAppForm = document.querySelector("#open-mcp-app");
const mcpAppArtifactId = document.querySelector("#mcp-app-artifact-id");
const mcpAppMessage = document.querySelector("#mcp-app-message");
const mcpAppHost = document.querySelector("#mcp-app-host");
const validMcpAppUrl = (value) => /^http:\/\/127\.0\.0\.1:\d+\/v1\/apps\/[A-Za-z0-9_-]{43}$/.test(value);
const mcpAppFrames = new Map();
const replyToMcpApp = (frame, requestId, response) => frame.contentWindow?.postMessage({ schema: "EnclavisMcpAppBridgeV1", requestId, ...response }, "*");
window.addEventListener("message", (event) => {
  const frame = [...mcpAppFrames.keys()].find((candidate) => candidate.isConnected && candidate.contentWindow === event.source);
  const request = event.data;
  if (!frame || !request || typeof request !== "object" || Array.isArray(request) || request.schema !== "EnclavisMcpAppBridgeV1" || request.operation !== "read_artifact" || typeof request.requestId !== "string" || request.requestId.length === 0 || request.requestId.length > 128 || typeof request.artifactId !== "string" || !/^[0-9a-f-]{36}$/.test(request.artifactId)) return;
  const app = mcpAppFrames.get(frame);
  if (!app || !app.declaredArtifactIds.includes(request.artifactId)) { replyToMcpApp(frame, request.requestId, { status: "failed", error: "artifact_not_declared" }); return; }
  void host.readMcpAppArtifact(app.bridgeToken, request.artifactId).then((artifact) => {
    if (artifact?.schema !== "McpAppArtifactReadV1" || artifact.artifactId !== request.artifactId || !/^[0-9a-f]{64}$/.test(artifact.sha256) || typeof artifact.mediaType !== "string" || typeof artifact.contentBase64 !== "string") throw new Error("Connect refused an invalid app bridge response.");
    replyToMcpApp(frame, request.requestId, { status: "completed", artifact });
  }).catch(() => replyToMcpApp(frame, request.requestId, { status: "failed", error: "artifact_unavailable" }));
});
if (mcpAppForm && mcpAppArtifactId && mcpAppMessage && mcpAppHost) mcpAppForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const artifactId = mcpAppArtifactId.value.trim().toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(artifactId)) { mcpAppMessage.textContent = "Enter the full immutable artifact ID."; return; }
  mcpAppMessage.textContent = "Opening the sandboxed app…";
  void host.openMcpApp(artifactId).then((app) => {
    if (app?.schema !== "McpAppOpenV1" || app.artifactId !== artifactId || !/^[0-9a-f]{64}$/.test(app.sha256) || !Array.isArray(app.declaredArtifactIds) || !app.declaredArtifactIds.every((value) => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value)) || typeof app.bridgeToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(app.bridgeToken) || typeof app.url !== "string" || !validMcpAppUrl(app.url)) throw new Error("Connect refused an invalid app address.");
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
/** The Home Package actions enter the Packages owner through one reviewed plan. */
const packagePanel = () => {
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
    const command = { kind: "install", source, label: value("#package-label"), license: value("#package-license"), desiredState: value("#package-state") };
    prepare(command);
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
      if (Object.prototype.toString.call(packageId) !== "[object String]" || packageId.length === 0 || !Number.isSafeInteger(revision) || revision < 1) return undefined;
      return { packageId, revision };
    } catch { return undefined; }
  };
  recoveryReview.addEventListener("click", () => {
    const target = parseRecoveryTarget(recoveryTarget.value);
    if (target === undefined) { message.textContent = "Choose the Package recovery that needs attention."; return; }
    prepare({ kind: "recover", packageId: target.packageId, revision: target.revision });
  });
  window.addEventListener("enclavis-generated-package", (event) => prepare(event.detail));
  approve.addEventListener("click", () => void decide("approve")); cancel.addEventListener("click", () => void decide("deny"));
  return () => undefined;
};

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
  review.addEventListener("click", () => {
    if (!select.value) { message.textContent = "Choose an enabled Package recipe first."; return; }
    let reference;
    try { reference = JSON.parse(select.value); } catch { message.textContent = "That Package recipe selection is invalid."; return; }
    const selectedCredential = credential();
    if (selectedCredential === undefined) { message.textContent = value("#package-recipe-credential-kind") === "api_key" ? "Enter an API key before reviewing this recipe." : "Complete the OAuth provider, endpoints, client ID and scopes before reviewing this recipe."; return; }
    message.textContent = "Preparing the separate Connection change…";
    void host.preparePackageRecipe({ ...reference, credential: selectedCredential }).then((plan) => {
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
    void host.applyConnection(current.planId, current.planDigest, "approve").then((result) => { clear(); message.textContent = result.status === "applied" ? "Package recipe connected." : "Connections refused that change."; }).catch((error) => { message.textContent = `Connections could not settle that recipe: ${failureText(error)}`; });
  });
  cancel.addEventListener("click", () => { if (pending) void host.applyConnection(pending.planId, pending.planDigest, "deny"); clear(); message.textContent = "Nothing was changed."; });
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
  model_selection_required: "Choose one of the discovered models before connecting an agent.",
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
  const cancel = document.querySelector(`#${name}-cancel`);
  const authorization = document.querySelector(`#${name}-authorization`);
  const authorizationLink = document.querySelector(`#${name}-authorization-link`);
  const authorizationComplete = document.querySelector(`#${name}-authorization-complete`);
  let pending;
  let answering = false;
  let authorizationUrl;

  const clearPlan = () => {
    pending = undefined;
    planBox.hidden = true;
    changes.replaceChildren();
    if (authorization) authorization.hidden = true;
    authorizationUrl = undefined;
    if (authorizationLink) authorizationLink.href = "#";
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
      if (result.planId !== planId || (result.status === "authorization_pending" && result.planDigest !== planDigest) || (result.status === "applied" && result.planDigest !== planDigest)) {
        message.textContent = "That answer was about a different change. Review this one again.";
        return;
      }
      if (result.status === "authorization_pending") {
        const providerName = name === "model" ? value("#model-provider").trim() : "this provider";
        planBox.hidden = true;
        if (authorization && authorizationLink) {
          authorizationUrl = result.authorizationUrl;
          authorizationLink.href = "#";
          authorizationLink.textContent = `Open ${providerName || "provider"} sign-in`;
          const title = document.querySelector(`#${name}-authorization-title`);
          if (title) title.textContent = `Sign in to finish connecting ${providerName || "your provider"}.`;
          authorization.hidden = false;
        }
        message.textContent = `Authorize ${providerName || "this provider"} in your system browser, then return here.`;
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
        if (name === "model") window.dispatchEvent?.(new Event("enclavis-model-reset"));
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
    if (!authorizationUrl) return;
    void Promise.resolve(host.openAuthorization(authorizationUrl)).catch((error) => { message.textContent = `Connect could not open provider sign-in: ${failureText(error)}`; });
  });
};

const named = (id) => { const name = value(id).trim(); return name ? { label: name } : {}; };
const connectionCredential = (name) => {
  const kind = value(`#${name}-credential-kind`);
  if (!kind) { const key = value(`#${name}-key`); return key ? { kind: "api_key", value: key } : { kind: "none" }; }
  if (kind === "api_key") { const key = value(`#${name}-key`); if (!key) throw new Error("Enter an API key before reviewing this connection."); return { kind, value: key }; }
  if (kind !== "oauth") return { kind: "none" };
  const provider = value(`#${name}-oauth-provider`).trim(); const authorizationEndpoint = value(`#${name}-oauth-authorization-endpoint`).trim(); const tokenEndpoint = value(`#${name}-oauth-token-endpoint`).trim(); const clientId = value(`#${name}-oauth-client-id`).trim();
  const scopes = value(`#${name}-oauth-scopes`).split(/[\s,]+/).filter(Boolean);
  if (!provider || !authorizationEndpoint || !tokenEndpoint || !clientId || scopes.length === 0) throw new Error("Choose a complete OAuth provider profile before reviewing this connection.");
  const clientSecret = value(`#${name}-oauth-client-secret`);
  const credential = { kind: "oauth", provider, authorizationEndpoint, tokenEndpoint, clientId, ...(clientSecret ? { clientSecret } : {}), scopes, subscriptionProfile: value(`#${name}-oauth-profile`).trim() || "generic_oauth" };
  const parameters = document.querySelector(`#${name}-oauth-fields`)?.dataset.authorizationParameters;
  if (parameters) { try { const parsed = JSON.parse(parameters); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) credential.authorizationParameters = parsed; } catch { /* stale profile is ignored */ } }
  return credential;
};
const reflectCredential = (name) => {
  const kind = document.querySelector(`#${name}-credential-kind`);
  const fields = [[document.querySelector(`#${name}-api-key-field`), "api_key"], [document.querySelector(`#${name}-oauth-fields`), "oauth"]];
  const reflect = () => fields.forEach(([field, mode]) => { if (!field) return; const hidden = kind?.value !== mode; field.hidden = hidden; field.querySelectorAll("input, select, textarea").forEach((input) => { input.disabled = hidden; if (hidden && input.type !== "hidden") input.value = ""; }); });
  kind?.addEventListener("change", reflect); reflect(); return reflect;
};
reflectCredential("model");
reflectCredential("tool");

connectPanel({
  name: "model",
  draft: () => {
    const modelKey = value("#model-name").trim();
    const base = modelKey ? { kind: "add_model", provider: value("#model-provider").trim(), endpoint: value("#model-endpoint").trim(), label: modelKey, modelKey } : { kind: "add_model", provider: value("#model-provider").trim(), endpoint: value("#model-endpoint").trim() };
    const wireProfile = value("#model-wire-profile").trim();
    return wireProfile && wireProfile !== "openai_compatible" ? { ...base, wireProfile } : base;
  },
  success: "Connected. The provider's current models are now available to your agents.",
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
    if (kind !== "oauth") return { kind: "none" };
    return {
      kind: "oauth",
      provider: value("#tool-oauth-provider").trim(),
      authorizationEndpoint: value("#tool-oauth-authorization-endpoint").trim(),
      tokenEndpoint: value("#tool-oauth-token-endpoint").trim(),
      clientId: value("#tool-oauth-client-id").trim(),
      ...(() => { const clientSecret = value("#tool-oauth-client-secret"); return clientSecret ? { clientSecret } : {}; })(),
      scopes: value("#tool-oauth-scopes").split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean),
      ...(() => { const deliveryAudience = value("#tool-oauth-delivery-audience").trim(); return deliveryAudience ? { deliveryAudience } : {}; })(),
    };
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
    summary.replaceChildren(document.createTextNode(`${record.summary} Source-pinned Executor record. `), packageInstall);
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
    "microsoft-graph-v1": {
      protocol: "openapi",
      source: "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/f54f11b60956ea7b185ca0447b2b80805836ec7b/openapi/v1.0/openapi.yaml",
      name: "Microsoft Graph",
      provider: "Microsoft Graph",
      authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      scopes: "offline_access User.Read",
      deliveryAudience: "https://graph.microsoft.com",
      summary: "Microsoft Graph uses your own public OAuth client ID. Connect will send its grant only to graph.microsoft.com after you review the connection.",
    },
    "google-oauth-v2": {
      protocol: "discovery",
      source: "https://www.googleapis.com/discovery/v1/apis/oauth2/v2/rest",
      name: "Google account",
      provider: "Google",
      // Google issues a refresh token only for an offline authorization. This
      // is public provider metadata, not a Connect-owned OAuth registration.
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&prompt=consent",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      scopes: "openid email profile",
      deliveryAudience: "https://www.googleapis.com",
      summary: "Google uses your own public OAuth client ID. Connect will send its grant only to www.googleapis.com after you review the connection.",
    },
  };
  select.addEventListener("change", () => {
    const profile = profiles[select.value];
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
    summary.textContent = profile.summary;
  });
};

providerProfilePicker();

const toolCredentialKind = document.querySelector("#tool-credential-kind");
const toolOAuthFields = document.querySelector("#tool-oauth-fields");
const reflectToolCredential = () => { if (toolOAuthFields) toolOAuthFields.hidden = toolCredentialKind?.value !== "oauth"; };
toolCredentialKind?.addEventListener("change", reflectToolCredential);
reflectToolCredential();

/**
 * The agents panel.
 *
 * It is the same review then approve shape as the two connect panels, with one
 * difference: there is nothing to type. The rows come from the owner snapshot,
 * so the only thing the owner chooses is which agent, and whether to go ahead.
 */
const agentPanel = () => {
  const list = document.querySelector("#agent-list");
  const planBox = document.querySelector("#agent-plan");
  const changes = document.querySelector("#agent-plan-changes");
  const generation = document.querySelector("#agent-plan-generation");
  const message = document.querySelector("#agent-message");
  const approve = document.querySelector("#agent-approve");
  const cancel = document.querySelector("#agent-cancel");
  if (!list || !planBox) return () => undefined;
  let pending;
  let working;

  const clearPlan = () => {
    pending = undefined;
    planBox.hidden = true;
    if (generation) generation.textContent = "";
    changes.replaceChildren();
  };

  // A row is rebuilt whenever the snapshot changes, so the button that belongs
  // to work already under way is found again and held, rather than offering the
  // owner a second go at a change that is still happening.
  const reflect = () => {
    for (const button of list.querySelectorAll("button")) {
      const busy = working !== undefined && button.dataset.agentId === working.agentId;
      button.disabled = working !== undefined;
      button.textContent = busy ? working.label : button.dataset.agentAction === "detach" ? "Disconnect" : button.dataset.agentAction === "repair" ? "Repair" : button.dataset.agentAction === "attach_model" ? "Connect models" : button.dataset.agentUpgrade === "true" ? "Add tools" : "Connect models + tools";
    }
  };

  // One answer settles one plan. Both buttons stay on screen while the first
  // answer is being carried out, so a second one is refused here rather than
  // sent: two answers racing for one change would leave the owner reading
  // whichever finished last, which may not be what happened.
  const decide = async (decision) => {
    if (!pending || working !== undefined) return;
    const { planId, planDigest, agentId, name, kind } = pending;
    approve.disabled = true;
    cancel.disabled = true;
    working = { agentId, label: decision === "approve" ? (kind === "detach" ? "Disconnecting…" : kind === "repair" ? "Repairing…" : "Connecting…") : "Cancelling…" };
    reflect();
    message.textContent = decision !== "approve" ? "Cancelling…"
      : kind === "detach" ? `Putting ${name}'s own settings back…`
      : kind === "repair" ? `Rechecking that ${name} can use your models and tools. Connect starts ${name} twice, so this can take a few minutes.`
      : kind === "attach_model" ? `Checking that ${name} can use your model. Connect starts ${name} once, so this can take a few minutes.`
      : `Checking that ${name} can use your models and tools. Connect starts ${name} twice to do it, so this can take a few minutes.`;
    try {
      const result = await host.applyAgent(planId, planDigest, decision);
      clearPlan();
      // The answer must be about the change that was on screen. Anything else is
      // not this approval, whatever it says about itself.
      if (result.planId !== planId || (result.status !== "rejected" && result.planDigest !== planDigest)) {
        message.textContent = "That answer was about a different change. Review this one again.";
        return;
      }
      if (result.status === "applied") message.textContent = result.verification?.mcpToolCanary === "not_configured" ? `${name} is connected to your model. Add tools later with an explicit upgrade.` : `${name} is connected. Start it with the Connect launcher so it can reach your models and tools.`;
      else if (result.status === "detached") message.textContent = result.settingsLeftBehind === true
        ? `${name} is disconnected. Connect could not take its own lines out, because the marks naming them are gone from your file. Settings shaped like Connect's, pointed at an address on this machine, are still in it. Connect cannot tell whether they reach this Connect. Check the file yourself.`
        : `${name} is disconnected. Its own settings were put back.`;
      else if (result.status === "rolled_back") {
        const failedCheck = result.reason === "mcp_canary_failed"
          ? "passed the model check but did not complete the tool check"
          : result.reason === "both_canaries_failed"
            ? "did not complete either the model check or the tool check"
            : "did not complete the model check";
        message.textContent = `${name} ${failedCheck}, so nothing was kept and its own settings were put back.`;
      }
      else message.textContent = agentRejectionText[result.reason] ?? "Connect refused that change.";
    } catch (error) {
      // The daemon may have finished this before the answer was lost, so the
      // owner is pointed at what is true now rather than told it failed.
      message.textContent = `Connect lost the answer to that change: ${failureText(error)}. Check your agents above before trying again.`;
    } finally {
      working = undefined;
      approve.disabled = false;
      cancel.disabled = false;
      reflect();
      refreshController.reconcile();
    }
  };

  list.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-agent-action]");
    if (!button || working !== undefined) return;
    const { agentId, agentName: name, agentAction: kind } = button.dataset;
    void (async () => {
      clearPlan();
      working = { agentId, label: "Preparing…" };
      reflect();
      message.textContent = "Preparing this change…";
      try {
        const plan = await host.prepareAgent({ kind, agentId });
        if (plan.status !== "ready") { message.textContent = agentRejectionText[plan.reason] ?? "Connect refused that change."; return; }
        message.textContent = "";
        pending = { planId: plan.planId, planDigest: plan.planDigest, agentId, name, kind };
        if (generation) generation.textContent = plan.command.kind === "detach" ? "This will end the current attachment generation." : `This will use attachment generation ${plan.nextGeneration}.`;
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

/**
 * The connections panel.
 *
 * The same review then approve shape as the agents panel. A model row can also
 * submit a discovered model choice through the same Connection plan.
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
      button.textContent = busy ? working.label : button.dataset.modelSelect === "true" ? "Use model" : "Disconnect";
    }
  };

  // One answer settles one plan. Both buttons stay on screen while the first
  // answer is being carried out, so a second one is refused here rather than
  // sent.
  const decide = async (decision) => {
    if (!pending || working !== undefined) return;
    const { planId, planDigest, connectionId, name, action, modelKey } = pending;
    approve.disabled = true;
    cancel.disabled = true;
    const selecting = action === "select_model";
    working = { connectionId, label: decision === "approve" ? selecting ? "Selecting…" : "Disconnecting…" : "Cancelling…" };
    reflect();
    message.textContent = decision === "approve" ? selecting ? `Selecting ${modelKey} for ${name}…` : `Ending ${name}…` : "Cancelling…";
    try {
      const result = await host.applyConnection(planId, planDigest, decision);
      clearPlan();
      // The answer must be about the change that was on screen. Anything else is
      // not this approval, whatever it says about itself.
      if (result.planId !== planId || (result.status === "applied" && result.planDigest !== planDigest)) {
        message.textContent = "That answer was about a different change. Review this one again.";
        return;
      }
      if (result.status === "applied") message.textContent = selecting ? `${name} will use ${modelKey}.` : `${name} is ended. Your agents can no longer reach it, and any key you gave for it is gone from the macOS keychain.`;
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
    const button = event.target.closest("button[data-connection-id]");
    if (!button || working !== undefined) return;
    const { connectionId, connectionName: name } = button.dataset;
    const action = button.dataset.modelSelect === "true" ? "select_model" : "disconnect";
    const modelKey = action === "select_model" ? button.closest("li")?.querySelector("select")?.value : undefined;
    if (action === "select_model" && !modelKey) { message.textContent = "Choose a discovered model first."; return; }
    void (async () => {
      clearPlan();
      working = { connectionId, label: "Preparing…" };
      reflect();
      message.textContent = "Preparing this change…";
      try {
        const plan = await host.prepareConnection(action === "select_model" ? { kind: "select_model", connectionId, modelKey } : { kind: "disconnect", connectionId });
        if (plan.status !== "ready") { message.textContent = disconnectRejectionText[plan.reason] ?? "Connect refused that change."; return; }
        message.textContent = "";
        pending = { planId: plan.planId, planDigest: plan.planDigest, connectionId, name, action, modelKey };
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
const modelProviderPicker = () => {
  const options = document.querySelector("#model-provider-options"); const summary = document.querySelector("#model-provider-summary"); const advanced = document.querySelector("#model-advanced-fields"); const kind = document.querySelector("#model-credential-kind"); const authorization = document.querySelector("#model-authorization-field"); const oauthProfile = document.querySelector("#model-oauth-profile"); const oauthFields = document.querySelector("#model-oauth-fields"); const wireProfile = document.querySelector("#model-wire-profile"); const provider = document.querySelector("#model-provider"); const endpoint = document.querySelector("#model-endpoint");
  if (!options || !summary || !advanced || !kind || !authorization || !oauthProfile || !oauthFields || !wireProfile || !provider || !endpoint) return;
  const custom = { id: "custom", label: "Custom endpoint", description: "Use another OpenAI-compatible endpoint" }; const profiles = [...modelProviderProfiles, custom]; let active;
  const set = (selector, next) => { const field = document.querySelector(selector); if (field) field.value = next ?? ""; };
  const clearSecrets = () => ["#model-key", "#model-oauth-provider", "#model-oauth-authorization-endpoint", "#model-oauth-token-endpoint", "#model-oauth-client-id", "#model-oauth-client-secret", "#model-oauth-scopes"].forEach((selector) => set(selector, ""));
  const apply = (profile) => {
    active = profile.id; const customMode = profile.id === custom.id; advanced.hidden = !customMode; provider.disabled = !customMode; endpoint.disabled = !customMode; advanced.querySelectorAll("input, select, textarea").forEach((field) => { field.disabled = !customMode; }); clearSecrets(); wireProfile.value = profile.wireProfile ?? "openai_compatible";
    if (customMode) { set("#model-provider", ""); set("#model-endpoint", ""); set("#model-name", ""); kind.value = "api_key"; oauthProfile.value = "generic_oauth"; delete oauthFields.dataset.authorizationParameters; }
    else { set("#model-provider", profile.provider); set("#model-endpoint", profile.endpoint); set("#model-name", ""); kind.value = profile.credentialKind; oauthProfile.value = profile.oauth?.subscriptionProfile ?? "generic_oauth"; if (profile.oauth) { set("#model-oauth-provider", profile.provider); set("#model-oauth-authorization-endpoint", profile.oauth.authorizationEndpoint); set("#model-oauth-token-endpoint", profile.oauth.tokenEndpoint); set("#model-oauth-client-id", profile.oauth.clientId); set("#model-oauth-scopes", profile.oauth.scopes); oauthFields.dataset.authorizationParameters = JSON.stringify(profile.oauth.authorizationParameters); } }
    kind.dispatchEvent(new Event("change", { bubbles: true })); summary.textContent = customMode ? "Enter the provider name and endpoint below; model IDs are discovered after approval." : `${profile.label}: ${profile.description}. Model IDs are discovered after approval.`;
  };
  for (const profile of profiles) { const label = document.createElement("label"); label.className = "model-provider-option"; const input = document.createElement("input"); input.type = "radio"; input.name = "model-provider-choice"; input.value = profile.id; input.checked = profile.id === "codex_subscription"; input.addEventListener("change", () => apply(profile)); const copy = document.createElement("span"); copy.className = "model-provider-copy"; copy.append(Object.assign(document.createElement("strong"), { textContent: profile.label }), Object.assign(document.createElement("small"), { textContent: profile.description })); label.append(input, copy); options.append(label); }
  kind.addEventListener("change", () => { oauthFields.hidden = active !== custom.id || kind.value !== "oauth"; });
  window.addEventListener("enclavis-model-reset", () => apply(modelProviderProfile("codex_subscription"))); apply(modelProviderProfile("codex_subscription"));
};
modelProviderPicker();

const reflectPanels = () => { reflectConnectionWork(); reflectAgentWork(); reflectPackageWork(); };

for (const actionLink of document.querySelectorAll?.(".home-action[data-package-state]") ?? []) actionLink.addEventListener("click", () => {
  const state = actionLink.dataset.packageState;
  const picker = document.querySelector("#package-state");
  if (picker && (state === "enabled" || state === "disabled")) picker.value = state;
});

refreshController.start();
