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
  if (page.status === "empty") return { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [] };
  if (page.status === "degraded") return { schema: "CatalogueSnapshotV1", status: "degraded", authorityRevision: page.authorityRevision, models, tools, degradation: page.degradation };
  if (page.status === "catalogue_changed") return { schema: "CatalogueSnapshotV1", status: "degraded", authorityRevision: page.authorityRevision, models: [], tools: [], degradation: "stale_projection" };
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
    const isDegraded = connectionSnapshot.status === "degraded" || searchPage.status === "degraded" || searchPage.status === "catalogue_changed" || agentSnapshot.status === "degraded";
    // An agent that is only installed is a fact about this machine, not
    // something the owner set up. Connect finds Codex on a laptop that has
    // never heard of Connect, and that laptop is still empty. What counts is
    // an agent the owner attached.
    const anyAttached = agentSnapshot.agents.some((agent) => agent.attached);
    const isEmpty = connectionSnapshot.status === "empty" && searchPage.status === "empty" && !anyAttached;
    return {
      schema: "ProductProjectionV1",
      daemon: isDegraded ? { status: "degraded", mode: "degraded", socketTransport: "unix-domain", reason: "stale_projection" } : { status: "healthy", mode: isEmpty ? "empty" : "active", socketTransport: "unix-domain" },
      connections: connectionSnapshot,
      catalogue: catalogueSnapshot(searchPage),
      agentAccess: agentSnapshot,
    };
  },
});
