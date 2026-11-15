import type { UsageCallV1, UsageDimensionV1, UsageGroupV1 } from "../../../../packages/connect/src/contracts/usage-types";
import type { Thing, World } from "../data/types";
import { listOf, marksOf } from "../data/world";

/** The things on the other pages that usage rows stand for. A row wears its
 *  thing's own mark, and a row that is that thing also wears its name. */
export interface UsageFaces {
  readonly group: (dimension: UsageDimensionV1, group: UsageGroupV1) => { readonly face?: Thing; readonly own: boolean };
  readonly call: (call: UsageCallV1) => Thing | undefined;
  readonly connection: (connectionId: string) => Thing | undefined;
}

export const usageFacesOf = (world: World): UsageFaces => {
  const provider = (connectionId: string | undefined) => connectionId === undefined ? undefined : marksOf(world, "models").find((thing) => thing.usageControl?.kind === "provider" && thing.usageControl.connectionIds.includes(connectionId));
  const toolConnection = (connectionId: string | undefined) => connectionId === undefined ? undefined : listOf(world, "connections").find((thing) => thing.usageControl?.kind === "connection" && thing.usageControl.connectionId === connectionId);
  const model = (connectionId: string | undefined, operationKey: string) => listOf(world, "models").find((thing) => thing.usageControl?.kind === "model" && thing.usageControl.connectionId === connectionId && thing.usageControl.operationKey === operationKey);
  const harness = (agentId: string) => listOf(world, "agents").find((thing) => thing.usageControl?.kind === "agent" && thing.usageControl.agentId === agentId);
  const skill = (packageId: string) => [...listOf(world, "skills"), ...listOf(world, "packages")].find((thing) => thing.packageControl?.packageId === packageId);
  const own = (face: Thing | undefined) => ({ ...(face === undefined ? {} : { face }), own: face !== undefined });
  const worn = (face: Thing | undefined) => ({ ...(face === undefined ? {} : { face }), own: false });
  return {
    connection: (connectionId) => provider(connectionId) ?? toolConnection(connectionId),
    group: (dimension, group) => {
      const key = group.key;
      if (key === undefined) return { own: false };
      if (dimension === "harness") return own(harness(key));
      if (dimension === "provider") return own(provider(group.connectionId));
      /* A model connection wears its provider's mark but keeps its own name: one provider can hold several connections. */
      if (dimension === "connection") { const tool = toolConnection(key); return tool === undefined ? worn(provider(key)) : own(tool); }
      if (dimension === "skill") return own(skill(key));
      if (dimension === "model") { const found = model(group.connectionId, key); return found === undefined ? worn(provider(group.connectionId)) : own(found); }
      return worn(toolConnection(group.connectionId));
    },
    call: (call) => call.kind === "model" ? provider(call.connection.connectionId) : toolConnection(call.connection?.connectionId),
  };
};
