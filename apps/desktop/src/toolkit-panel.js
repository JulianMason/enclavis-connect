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
  const list = document.querySelector("#toolkit-list");
  const form = document.querySelector("#toolkit-form");
  const slug = document.querySelector("#toolkit-slug");
  const label = document.querySelector("#toolkit-label");
  const defaultAction = document.querySelector("#toolkit-default-action");
  const rules = document.querySelector("#toolkit-rules");
  const addRule = document.querySelector("#toolkit-add-rule");
  const reset = document.querySelector("#toolkit-reset");
  const mode = document.querySelector("#toolkit-mode");
  const planBox = document.querySelector("#toolkit-plan");
  const planChanges = document.querySelector("#toolkit-plan-changes");
  const approve = document.querySelector("#toolkit-approve");
  const cancel = document.querySelector("#toolkit-cancel");
  const message = document.querySelector("#toolkit-message");
  if (!list || !form || !slug || !label || !defaultAction || !rules || !addRule || !reset || !mode || !planBox || !planChanges || !approve || !cancel || !message) return { render: () => undefined };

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
  const render = (toolkits = []) => {
    latest = toolkits;
    const signature = JSON.stringify(toolkits.map((item) => [item.toolkitId, item.generation, item.label, item.defaultAction, item.rules?.length]));
    if (list.dataset.signature === signature) return;
    list.dataset.signature = signature;
    list.replaceChildren(...toolkits.map((toolkit) => {
      const item = document.createElement("li");
      const name = document.createElement("span"); name.className = "row-name"; name.textContent = toolkit.label;
      const state = document.createElement("span"); state.className = "row-state"; state.textContent = `${actionLabel(toolkit.defaultAction)} by default · ${toolkit.rules.length} rule${toolkit.rules.length === 1 ? "" : "s"}`;
      const edit = document.createElement("button"); edit.type = "button"; edit.dataset.toolkitAction = "edit"; edit.dataset.toolkitId = toolkit.toolkitId; edit.textContent = "Edit";
      item.append(name, state, edit);
      if (toolkit.slug !== "default") { const remove = document.createElement("button"); remove.type = "button"; remove.dataset.toolkitAction = "delete"; remove.dataset.toolkitId = toolkit.toolkitId; remove.textContent = "Delete"; item.append(remove); }
      return item;
    }));
    if (toolkits.length === 0) list.replaceChildren(Object.assign(document.createElement("li"), { textContent: "No Toolkits are available." }));
  };
  resetEditor();
  return { render };
};
