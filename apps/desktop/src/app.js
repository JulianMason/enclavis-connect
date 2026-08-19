import { createVisibleRefreshController } from "./refresh-controller.js";
import { render } from "./render.js";

const invoke = window.__TAURI__?.core?.invoke;

const json = async (response) => {
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  return response.json();
};

const browserHost = async () => {
  let session = sessionStorage.getItem("enclavis-connect-session");
  const ticket = new URLSearchParams(window.location.hash.slice(1)).get("ticket");
  if (ticket) {
    // The one-use ticket is never retained in history or storage.
    history.replaceState(null, document.title, window.location.pathname);
    session = (await json(await fetch("/v1/ui/session", { method: "POST", headers: { Authorization: `Bearer ${ticket}` } }))).token;
    sessionStorage.setItem("enclavis-connect-session", session);
  }
  if (!session) throw new Error("This Connect browser session has expired. Run enclavis-connect again.");
  const call = async (path, options = {}) => {
    const response = await fetch(path, { ...options, headers: { ...(options.headers ?? {}), Authorization: `Bearer ${session}` } });
    if (response.status === 401) sessionStorage.removeItem("enclavis-connect-session");
    return json(response);
  };
  const post = (path, value) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  return {
    status: () => call("/v1/ui/status", { method: "POST" }),
    lifecycle: (action) => post("/v1/ui/lifecycle", { action }),
    prepareConnection: (command) => post("/v1/ui/connections/prepare", command),
    applyConnection: (planId, planDigest, decision) => post("/v1/ui/connections/apply", { planId, planDigest, decision }),
  };
};

const host = invoke
  ? {
      status: () => invoke("connect_status"),
      lifecycle: (action) => invoke("connect_lifecycle", { action }),
      prepareConnection: (command) => invoke("connect_connection_prepare", { command }),
      applyConnection: (planId, planDigest, decision) => invoke("connect_connection_apply", { planId, planDigest, decision }),
    }
  : await browserHost();
const status = document.querySelector("#daemon-status");
const transport = document.querySelector("#transport");
let refreshCount = 0;
const refresh = async () => {
  let frameStatus;
  let projection;
  try {
    const value = await host.status();
    projection = render(value);
    frameStatus = { kind: "healthy", statusSnapshot: value };
  } catch (error) {
    projection = render();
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
document.querySelector("#stop").addEventListener("click", () => void action("stop", "Stopping connectd…"));
document.querySelector("#uninstall-preserve").addEventListener("click", () => void action("uninstall-preserve", "Removing connectd; keeping local data…", "Remove connectd? The application itself stays in Applications and local data will be kept."));
document.querySelector("#uninstall-remove").addEventListener("click", () => void action("uninstall-remove", "Removing connectd and local data…", "Remove connectd and its local data? The application itself stays in Applications. This cannot be undone."));
document.addEventListener("visibilitychange", () => refreshController.handleVisibilityChange());
window.addEventListener("focus", () => refreshController.handleFocus());
window.addEventListener("blur", () => refreshController.handleBlur());
const modelForm = document.querySelector("#add-model");
const modelPlan = document.querySelector("#model-plan");
const modelChanges = document.querySelector("#model-plan-changes");
const modelMessage = document.querySelector("#model-message");
const modelReview = document.querySelector("#model-review");
const modelApprove = document.querySelector("#model-approve");
const field = (id) => document.querySelector(id);
const rejectionText = {
  invalid_command: "Check what you typed. The endpoint must be a plain web address such as http://127.0.0.1:11434/v1, with no question mark, no hash and no sign in details. An endpoint outside this machine must use https. A key must have no spaces around it, and must not appear in any other field.",
  conflict: "You are already connected to that endpoint.",
  unsupported_in_c0: "Connect cannot make that change yet.",
  invalid_confirmation: "That change is no longer on screen. Review it again.",
  owner_denied: "Nothing was changed.",
  plan_expired: "That change waited too long. Review it again.",
  generation_conflict: "Your connections changed while this was open. Review the change again.",
  verification_failed: "That endpoint did not answer, or it refused the key. Nothing was saved.",
};
let pendingPlan;

const showPlan = (plan) => {
  pendingPlan = plan;
  modelChanges.replaceChildren(...plan.changeSummary.redactedChanges.map((line) => {
    const item = document.createElement("li");
    item.textContent = line;
    return item;
  }));
  modelPlan.hidden = false;
};

const clearPlan = () => {
  pendingPlan = undefined;
  modelPlan.hidden = true;
  modelChanges.replaceChildren();
};

const failureText = (error) => (error instanceof Error ? error.message : String(error));

modelForm?.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    clearPlan();
    modelMessage.textContent = "Preparing this change…";
    modelReview.disabled = true;
    const key = field("#model-key").value;
    const name = field("#model-name").value.trim();
    const command = {
      kind: "add_model",
      provider: field("#model-provider").value.trim(),
      endpoint: field("#model-endpoint").value.trim(),
      credential: key ? { kind: "api_key", value: key } : { kind: "none" },
      ...(name ? { label: name } : {}),
    };
    try {
      const plan = await host.prepareConnection(command);
      // connectd now holds the key for this one pending change, so the page drops it.
      field("#model-key").value = "";
      if (plan.status !== "ready") { modelMessage.textContent = rejectionText[plan.reason] ?? "Connect refused that change."; return; }
      modelMessage.textContent = "";
      showPlan(plan);
    } catch (error) {
      modelMessage.textContent = `Connect could not prepare that change: ${failureText(error)}`;
    } finally {
      modelReview.disabled = false;
    }
  })();
});

const decide = async (decision) => {
  if (!pendingPlan) return;
  const { planId, planDigest } = pendingPlan;
  modelApprove.disabled = true;
  modelMessage.textContent = decision === "approve" ? "Saving this change…" : "Cancelling…";
  try {
    const result = await host.applyConnection(planId, planDigest, decision);
    clearPlan();
    // The answer must be about the change that was on screen. Anything else is
    // not this approval, whatever it says about itself.
    if (result.planId !== planId || (result.status === "applied" && result.planDigest !== planDigest)) {
      modelMessage.textContent = "That answer was about a different change. Review this one again.";
      return;
    }
    if (result.status === "applied") {
      modelMessage.textContent = "Connected. Your agents can use this model.";
      modelForm.reset();
      refreshController.reconcile();
      return;
    }
    modelMessage.textContent = rejectionText[result.reason] ?? "Connect refused that change.";
  } catch (error) {
    // The daemon may have saved this before the answer was lost, so the owner is
    // pointed at what is true now rather than told it failed.
    modelMessage.textContent = `Connect lost the answer to that change: ${failureText(error)}. Check Connections above before trying again.`;
    refreshController.reconcile();
  } finally {
    modelApprove.disabled = false;
  }
};

modelApprove?.addEventListener("click", () => void decide("approve"));
document.querySelector("#model-cancel")?.addEventListener("click", () => void decide("deny"));

refreshController.start();
