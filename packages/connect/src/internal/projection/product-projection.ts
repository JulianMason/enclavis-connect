import { emptyProductProjection } from "../../contracts/empty.js";
import type { ProductProjectionV1 } from "../../contracts/types.js";
import type { ConnectionsOwner } from "../../connections/empty-owner.js";
import type { CatalogueOwner } from "../../catalogue/empty-owner.js";
import type { AgentAccessOwner } from "../../agent-access/empty-owner.js";

export interface ProductProjection {
  snapshot(): ProductProjectionV1;
}

export const createProductProjection = (
  connections?: ConnectionsOwner,
  catalogue?: CatalogueOwner,
  agentAccess?: AgentAccessOwner,
): ProductProjection => ({
  snapshot: () => {
    const empty = emptyProductProjection();
    return {
      ...empty,
      connections: connections?.snapshotSync() ?? empty.connections,
      catalogue: catalogue?.snapshot() ?? empty.catalogue,
      agentAccess: agentAccess?.snapshotSync() ?? empty.agentAccess,
    };
  },
});
