import type { ConnectionSnapshotV1, ControlStatusV1, CatalogueSnapshotV1, HeldRemovalKindV1 } from "../../../../packages/connect/src/contracts/types";
import type { ProductIntent } from "./Ceremony";

/** A removal that applies at once and waits in Connect for its Undo. */
export type HoldRequest = { readonly kind: HeldRemovalKindV1; readonly itemId: string; readonly label: string; readonly input: Record<string, unknown> };

/** The removals that apply at once with an Undo in place of a confirm. A
 *  removal an edited Skill copy holds back still opens its sheet, because the
 *  owner has a choice to make there first. */
export const holdOf = (intent: ProductIntent, status: ControlStatusV1 | null): HoldRequest | undefined => {
  if (intent.kind === "disconnect") {
    const product = status?.product;
    const provider = [product?.connections, product?.enclavisConnections].some((snapshot) => snapshot?.models.some((item) => item.connectionId === intent.connectionId));
    return { kind: provider ? "provider" : "connection", itemId: intent.connectionId, label: intent.label, input: { kind: "disconnect", authorityId: intent.authorityId, connectionId: intent.connectionId } };
  }
  if (intent.kind === "agent_action" && intent.command === "detach" && intent.unavailableReason === undefined) return { kind: "harness", itemId: intent.agentId, label: intent.label, input: { kind: "detach", agentId: intent.agentId } };
  if (intent.kind === "package_action" && intent.command === "uninstall" && intent.unavailableReason === undefined && !intent.harnesses?.some((harness) => harness.edited || harness.kept?.length)) {
    const contributions = status?.product.packages.packages.find((item) => item.packageId === intent.packageId)?.contributions ?? [];
    const skill = contributions.length > 0 && contributions.every((item) => item.kind === "skill");
    return { kind: skill ? "skill" : "package", itemId: intent.packageId, label: intent.label, input: { kind: "uninstall", packageId: intent.packageId, revision: intent.revision } };
  }
  return undefined;
};

/** The status as the owner sees it: a held removal has already happened, so
 *  the item is gone from every list until its Undo or its purge. */
export const withoutHeld = (status: ControlStatusV1): ControlStatusV1 => {
  const held = status.held ?? [];
  if (!held.length) return status;
  const of = (...kinds: HeldRemovalKindV1[]) => new Set(held.filter((item) => kinds.includes(item.kind)).map((item) => item.itemId));
  const sources = of("provider", "connection");
  const agents = of("harness");
  const packages = of("skill", "package");
  const folders = of("folder");
  const product = status.product;
  const connections = (snapshot: ConnectionSnapshotV1) => ({ ...snapshot, models: snapshot.models.filter((item) => !sources.has(item.connectionId)), toolSources: snapshot.toolSources.filter((item) => !sources.has(item.connectionId)) }) as ConnectionSnapshotV1;
  const catalogue = product.catalogue;
  const models = catalogue.models.filter((item) => !sources.has(item.address.connectionId));
  const tools = catalogue.tools.filter((item) => !sources.has(item.address.connectionId));
  const roomWake = product.enclavisAccount.roomWake;
  return {
    ...status,
    product: {
      ...product,
      connections: connections(product.connections),
      enclavisConnections: connections(product.enclavisConnections),
      catalogue: { ...catalogue, models, tools, modelCount: catalogue.modelCount - (catalogue.models.length - models.length), toolCount: catalogue.toolCount - (catalogue.tools.length - tools.length) } as CatalogueSnapshotV1,
      agentAccess: { ...product.agentAccess, agents: product.agentAccess.agents.map((item) => agents.has(item.agentId) ? { ...item, attached: false, attachmentId: undefined, toolsAttached: false, configurationPending: undefined, needsRepair: false, needsDetach: undefined } : item) } as typeof product.agentAccess,
      packages: { ...product.packages, packages: product.packages.packages.filter((item) => !packages.has(item.packageId)) },
      enclavisAccount: roomWake === undefined ? product.enclavisAccount : { ...product.enclavisAccount, roomWake: { ...roomWake, links: roomWake.links.filter((item) => !folders.has(item.projectId)) } },
    },
  };
};
