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
  window.addEventListener("enclavis-generated-package", (event) => prepare(event.detail));
  approve.addEventListener("click", () => void decide("approve"));
  cancel.addEventListener("click", () => void decide("deny"));
  return () => undefined;
};
