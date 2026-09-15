import type { CatalogueSnapshotV1, ProductProjectionV1 } from "../../contracts/types.js";
import { PRODUCT_CONTROL_QUERY_ACTIONS, type ProductControlQuery, type ProductControlCatalogueSearchPageV1 } from "../control/product-control.js";

export interface ProductProjection {
  snapshot(): Promise<ProductProjectionV1>;
}

const catalogueSnapshot = (models: ProductControlCatalogueSearchPageV1, tools: ProductControlCatalogueSearchPageV1): CatalogueSnapshotV1 => {
  if (models.status === "empty" && tools.status === "empty") return { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [], modelCount: 0, toolCount: 0 };
  if (models.status === "degraded" || tools.status === "degraded") return { schema: "CatalogueSnapshotV1", status: "degraded", authorityRevision: Math.max(models.authorityRevision, tools.authorityRevision), models: models.items, tools: tools.items, modelCount: models.total, toolCount: tools.total, degradation: models.status === "degraded" ? models.degradation : tools.status === "degraded" ? tools.degradation : "stale_projection" };
  if (models.status === "catalogue_changed" || tools.status === "catalogue_changed" || models.authorityRevision !== tools.authorityRevision) return { schema: "CatalogueSnapshotV1", status: "degraded", authorityRevision: Math.max(models.authorityRevision, tools.authorityRevision), models: [], tools: [], modelCount: 0, toolCount: 0, degradation: "stale_projection" };
  return {
    schema: "CatalogueSnapshotV1",
    status: "ready",
    authorityRevision: models.authorityRevision,
    models: models.items,
    tools: tools.items,
    modelCount: models.total,
    toolCount: tools.total,
  };
};

export const createProductProjection = (control: ProductControlQuery): ProductProjection => ({
  snapshot: async () => {
    // ProductState is queried as part of the shared projection topology, but its
    // presentation context does not determine whether the product is active.
    const [connectionSnapshot, enclavisConnections, enclavisAccount, modelPage, toolPage, agentSnapshot, packageSnapshot, workbench, toolkitSnapshot, channels] = await Promise.all([
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.connections, { authorityId: "local" }),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.connections, { authorityId: "enclavis" }),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.enclavisAccount),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.catalogueModels),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.catalogueTools),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.agents),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.packages),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.workbench),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.toolkits),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.channels),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.productState),
    ]);
    const isDegraded = connectionSnapshot.status === "degraded" || modelPage.status === "degraded" || modelPage.status === "catalogue_changed" || toolPage.status === "degraded" || toolPage.status === "catalogue_changed" || modelPage.authorityRevision !== toolPage.authorityRevision || agentSnapshot.status === "degraded" || channels.status === "degraded";
    // An agent that is only installed is a fact about this machine, not
    // something the owner set up. Connect finds Codex on a laptop that has
    // never heard of Connect, and that laptop is still empty. What counts is
    // an agent the owner attached.
    const anyAttached = agentSnapshot.agents.some((agent) => agent.attached);
    const isEmpty = connectionSnapshot.status === "empty" && enclavisAccount.state === "signed_out" && modelPage.status === "empty" && toolPage.status === "empty" && packageSnapshot.packages.length === 0 && !anyAttached && channels.status === "empty";
    return {
      schema: "ProductProjectionV1",
      daemon: isDegraded ? { status: "degraded", mode: "degraded", socketTransport: "unix-domain", reason: "stale_projection" } : { status: "healthy", mode: isEmpty ? "empty" : "active", socketTransport: "unix-domain" },
      connections: connectionSnapshot,
      enclavisConnections,
      enclavisAccount,
      catalogue: catalogueSnapshot(modelPage, toolPage),
      agentAccess: agentSnapshot,
      packages: packageSnapshot,
      workbench,
      toolkits: toolkitSnapshot,
      channels,
    };
  },
});
