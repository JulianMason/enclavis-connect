import type { ControlStatusV1, ResourceSummaryV1 } from "../../../../packages/connect/src/contracts/types";

import { SECTIONS } from "../data/sections";
import type { AccountMood } from "../data/enclavis";
import type { Attend, Field, Stage, Thing, World } from "../data/types";

export interface ProductControlProjection {
  readonly stage: Stage;
  readonly world: World;
}

const fields = (...items: Field[]): Field[] => items;

const stateFor = (status: "empty" | "ready" | "degraded"): string =>
  status === "ready" ? "Ready" : status === "degraded" ? "Needs attention" : "Not configured";

const accountMood = (state: ControlStatusV1["product"]["enclavisAccount"]["state"]): AccountMood => {
  switch (state) {
    case "authorizing": return "pending";
    case "ready": return "in";
    case "reauth_required": return "reauth";
    case "unavailable": return "hosted-down";
    default: return "out";
  }
};

const connectedModel = (model: ControlStatusV1["product"]["connections"]["models"][number]): Thing => ({
  name: model.modelKey ?? model.label,
  state: model.enabled ? "Ready" : "Disabled",
  meta: model.provider,
  from: model.provider,
  authority: model.authorityId === "enclavis" ? "Enclavis" : undefined,
  control: { authorityId: model.authorityId, connectionId: model.connectionId },
  fields: fields(
    ["Provider", model.provider],
    ["Connection", model.label],
    ["Status", model.enabled ? "Enabled" : "Disabled"],
    ["Generation", String(model.generation)],
  ),
});

const catalogueModel = (model: ResourceSummaryV1): Thing => ({
  name: model.label,
  state: "Available",
  meta: model.sourceLabel ?? "Catalogue",
  from: model.sourceLabel,
  fields: fields(
    ["Catalogue", model.sourceLabel ?? "Available"],
    ["Description", model.description],
  ),
});

const toolSource = (source: ControlStatusV1["product"]["connections"]["toolSources"][number]): Thing => ({
  name: source.label,
  state: source.enabled ? "Ready" : "Disabled",
  meta: source.protocol,
  authority: source.authorityId === "enclavis" ? "Enclavis" : undefined,
  control: { authorityId: source.authorityId, connectionId: source.connectionId },
  what: source.label,
  fields: fields(
    ["Protocol", source.protocol],
    ["Status", source.enabled ? "Enabled" : "Disabled"],
    ["Generation", String(source.generation)],
    ...(source.hostedProvider ? [["Provider", source.hostedProvider.kind] as Field, ["Setup", source.hostedProvider.purchaseStatus] as Field] : []),
  ),
});

const agent = (item: ControlStatusV1["product"]["agentAccess"]["agents"][number], workbenchEligible: boolean): Thing => {
  const install = item.installed ? item.supported === false ? "Unsupported" : "Installed" : "Not installed";
  const attached = item.attached ? "Attached" : "Detached";
  const status = item.detecting ? "Checking" : item.needsRepair ? "Needs attention" : item.configurationPending ? "Configuration pending" : item.updateAvailable ? "Update available" : item.attached ? "Ready" : "Detached";
  return {
    name: item.displayName,
    state: status,
    meta: item.binaryVersion ?? item.agentId,
    install,
    attach: attached,
    pane: item.certified ? "certified" : "unavailable",
    fresh: item.updateAvailable,
    drift: item.needsRepair,
    idle: !item.attached,
    agentControl: { agentId: item.agentId, installed: item.installed, attached: item.attached, updateAvailable: item.updateAvailable === true, supported: item.supported !== false, workbenchEligible },
    fields: fields(
      ["Installed", item.installed ? "Yes" : "No"],
      ["Attached", item.attached ? "Yes" : "No"],
      ...(item.binaryVersion ? [["Version", item.binaryVersion] as Field] : []),
      ...(item.toolkitId ? [["Toolkit", item.toolkitId] as Field] : []),
      ...(item.attachmentMode ? [["Attachment", item.attachmentMode] as Field] : []),
    ),
  };
};

const packageRow = (item: ControlStatusV1["product"]["packages"]["packages"][number]): Thing => ({
  name: item.label,
  state: item.lifecycleState === "enabled" ? "Ready" : item.lifecycleState.replaceAll("_", " "),
  meta: `Revision ${item.revision}`,
  fields: fields(
    ["Package id", item.packageId],
    ["Revision", String(item.revision)],
    ["Desired state", item.desiredState],
    ["Lifecycle", item.lifecycleState.replaceAll("_", " ")],
  ),
});

const attention = (status: ControlStatusV1): Attend[] => {
  const product = status.product;
  const items: Attend[] = [];
  const add = (id: string, title: string, body: string, level: Attend["level"], open?: string): void => {
    items.push({ id, title, body, level, act: open ? "Open" : "Refresh", ...(open ? { to: { open } } : {}) });
  };
  if (product.daemon.status === "degraded") add("daemon", "Connect needs attention", product.daemon.reason.replaceAll("_", " "), "Blocked", "diagnostics");
  if (product.connections.status === "degraded") add("connections", "Some connections need attention", product.connections.degradation.replaceAll("_", " "), "Degraded", "connections");
  if (product.catalogue.status === "degraded") add("catalogue", "The catalogue is not current", product.catalogue.degradation.replaceAll("_", " "), "Degraded", "models");
  if (product.agentAccess.status === "degraded") add("agents", "Some agents need attention", product.agentAccess.degradation.replaceAll("_", " "), "Degraded", "agents");
  if (product.enclavisAccount.state === "reauth_required") add("enclavis-reauth", "Your Enclavis account needs signing in again", "Hosted resources remain unavailable until the account is reauthenticated.", "Waiting", "account");
  if (product.enclavisAccount.state === "unavailable") add("enclavis-unavailable", "Your Enclavis account is unavailable", product.enclavisAccount.reason ?? "The hosted account is not answering.", "Degraded", "account");
  if (product.workbench.status === "unavailable") add("workbench", "The local Workbench is unavailable", product.workbench.reason.replaceAll("_", " "), "Degraded", "agents");
  if (product.workbench.status === "ready" && product.workbench.updateAvailable) items.push({ id: "workbench-update", title: "A Workbench update is available", body: product.workbench.targetVersion ? `Version ${product.workbench.targetVersion} is available.` : "An update is available.", level: "Waiting", act: "Review", to: { open: "agents" }, controlAction: "workbench_update" });
  for (const authorization of [...(product.connections.pendingAuthorizations ?? []), ...(product.enclavisConnections.pendingAuthorizations ?? [])]) {
    add(`authorization-${authorization.connectionId}`, `${authorization.label} is waiting for authorization`, authorization.state === "authorized" ? "Authorization completed and is waiting to be applied." : "Finish authorization in your browser, then return to Connect.", "Waiting", "connections");
  }
  for (const approval of status.pendingApprovals) items.push({ id: `approval-${approval.invocationId}`, title: "An agent is waiting for approval", body: approval.prompt, level: "Waiting", act: "Review", to: { open: "attention" }, controlApproval: { authorityId: approval.authorityId, invocationId: approval.invocationId, continuationId: approval.continuationId, prompt: approval.prompt } });
  return items;
};

/**
 * Maps only facts carried by ControlStatusV1 into the old canvas shape. It
 * deliberately leaves prototype-only identity, access and history fields out.
 */
export const projectControlStatus = (status: ControlStatusV1): ProductControlProjection => {
  const product = status.product;
  const world: World = {
    models: { ...SECTIONS.models, marks: [], rows: [] },
    connections: { ...SECTIONS.connections, marks: [] },
    agents: { ...SECTIONS.agents, marks: [] },
    skills: { ...SECTIONS.skills, marks: [] },
    packages: { ...SECTIONS.packages, marks: [] },
    asks: [],
  };
  const models = [...product.connections.models, ...product.enclavisConnections.models];
  const tools = [...product.connections.toolSources, ...product.enclavisConnections.toolSources];
  const connectionStatus = new Map([["local", product.connections.status], ["enclavis", product.enclavisConnections.status]] as const);
  const providers = new Map<string, Thing>();
  for (const model of models) {
    const providerKey = `${model.authorityId}:${model.provider}`;
    const current = providers.get(providerKey);
    providers.set(providerKey, current ?? {
      name: model.provider,
      state: stateFor(connectionStatus.get(model.authorityId) ?? "empty"),
      meta: model.authorityId === "enclavis" ? "Enclavis" : "Local Connect",
      authority: model.authorityId === "enclavis" ? "Enclavis" : undefined,
      fields: fields(["Models", "Available through this connection"]),
    });
    world.models.rows!.push(connectedModel(model));
  }
  for (const model of product.catalogue.models) {
    if (!world.models.rows!.some((row) => row.name === model.label)) world.models.rows!.push(catalogueModel(model));
  }
  world.models.marks = [...providers.values()];
  world.connections.marks = tools.map(toolSource);
  const workbenchAgents = product.workbench.status === "ready" ? new Set(product.workbench.compatibleAgentIds) : new Set<string>();
  world.agents.marks = product.agentAccess.agents.map((item) => agent(item, workbenchAgents.has(item.agentId)));
  world.packages.marks = product.packages.packages.filter((item) => item.lifecycleState !== "uninstalled").map(packageRow);

  const attend = attention(status);
  const health = product.daemon.status === "healthy" ? "Ready" : "Needs attention";
  const stage: Stage = {
    key: "production",
    title: "Current Connect state",
    health,
    ...(product.daemon.status === "degraded" ? { because: product.daemon.reason.replaceAll("_", " ") } : {}),
    wait: 0,
    attend,
    signed: product.enclavisAccount.state === "ready" || product.enclavisAccount.state === "reauth_required" || product.enclavisAccount.state === "unavailable" ? "in" : product.enclavisAccount.state === "authorizing" ? "pending" : "out",
    account: accountMood(product.enclavisAccount.state),
    ...(product.enclavisAccount.principal ? { who: product.enclavisAccount.principal } : {}),
    limited: true,
    still: true,
  };
  return { stage, world };
};
