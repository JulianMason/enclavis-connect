// The financial connection begins in its own panel so it cannot be mistaken
// for a generic MCP source. The desktop hands its secret directly to the
// reviewed Connections command and never renders it again.
export const mountAgentCardPanel = ({ connectPanel, named, value }) => {
  const toolForm = document.querySelector("#add-tool");
  const section = toolForm?.closest("section");
  if (!section) return;
  const wallet = document.createElement("section");
  wallet.className = "agentcard-wallet";
  const heading = document.createElement("h3"); heading.textContent = "AgentCard wallet";
  const explanation = document.createElement("p"); explanation.className = "hint"; explanation.textContent = "Connect a personal AgentCard connection token. Connect verifies the user toolset and makes it available only through a deliberately enabled Financial Toolkit. AgentCard keeps card setup, KYC, funding, approval, budgets, and settlement authority.";
  const form = document.createElement("form"); form.id = "add-agentcard"; form.autocomplete = "off";
  const tokenLabel = document.createElement("label"); tokenLabel.textContent = "Personal connection token";
  const token = document.createElement("input"); token.id = "agentcard-key"; token.type = "password"; token.required = true; token.autocomplete = "off"; tokenLabel.append(token);
  const label = document.createElement("label"); label.textContent = "Name (optional)";
  const name = document.createElement("input"); name.id = "agentcard-name"; name.maxLength = 128; name.placeholder = "AgentCard Wallet"; label.append(name);
  const review = document.createElement("button"); review.id = "agentcard-review"; review.type = "submit"; review.className = "primary"; review.textContent = "Review AgentCard connection"; form.append(tokenLabel, label, review);
  const plan = document.createElement("div"); plan.id = "agentcard-plan"; plan.className = "plan"; plan.hidden = true;
  const title = document.createElement("p"); title.className = "plan-title"; title.textContent = "Connect will make this financial connection change.";
  const changes = document.createElement("ul"); changes.id = "agentcard-plan-changes";
  const actions = document.createElement("div"); actions.className = "plan-actions";
  const approve = document.createElement("button"); approve.id = "agentcard-approve"; approve.type = "button"; approve.className = "primary"; approve.textContent = "Approve";
  const cancel = document.createElement("button"); cancel.id = "agentcard-cancel"; cancel.type = "button"; cancel.textContent = "Cancel"; actions.append(approve, cancel); plan.append(title, changes, actions);
  const message = document.createElement("p"); message.id = "agentcard-message"; message.className = "hint"; message.setAttribute("role", "status");
  wallet.append(heading, explanation, form, plan, message); section.append(wallet);
  connectPanel({
    name: "agentcard",
    draft: () => ({ kind: "add_agentcard", ...named("#agentcard-name") }),
    success: "AgentCard is connected. Create or select a Financial Toolkit before attaching an agent.",
    credential: () => ({ kind: "agentcard_user_token", value: value("#agentcard-key") }),
  });
};
