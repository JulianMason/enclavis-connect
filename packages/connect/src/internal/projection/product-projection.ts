import type { AgentAccess } from "../../agent-access/index.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { Connections } from "../../connections/index.js";
import type { CatalogueSnapshotV1, ProductProjectionV1 } from "../../contracts/types.js";

export interface ProductProjection {
  snapshot(): Promise<ProductProjectionV1>;
}

const catalogueSnapshot = (page: Awaited<ReturnType<Catalogue["search"]>>): CatalogueSnapshotV1 => {
  const models = page.items.filter((item) => item.address.resourceKind === "model");
  const tools = page.items.filter((item) => item.address.resourceKind === "tool");
  return {
    schema: "CatalogueSnapshotV1",
    status: page.status,
    authorityRevision: page.authorityRevision,
    models,
    tools,
  };
};

export const createProductProjection = (
  connections: Connections,
  catalogue: Catalogue,
  agentAccess: AgentAccess,
): ProductProjection => ({
  snapshot: async () => {
    const [connectionSnapshot, searchPage, agentSnapshot] = await Promise.all([
      connections.snapshot({ authorityId: "local" }),
      catalogue.search({}),
      agentAccess.snapshot({}),
    ]);
    return {
      schema: "ProductProjectionV1",
      daemon: { status: "healthy", mode: connectionSnapshot.status === "empty" && searchPage.status === "empty" && agentSnapshot.status === "empty" ? "empty" : "active", socketTransport: "unix-domain" },
      connections: connectionSnapshot,
      catalogue: catalogueSnapshot(searchPage),
      agentAccess: agentSnapshot,
    };
  },
});
