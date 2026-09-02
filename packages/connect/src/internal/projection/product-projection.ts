import type { AgentAccess } from "../../agent-access/index.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { Connections } from "../../connections/index.js";
import type { CatalogueSnapshotV1, ProductProjectionV1, WorkbenchSnapshotV1 } from "../../contracts/types.js";
import type { Packages } from "../../packages/index.js";
import type { HerdrHost } from "../host/herdr-host.js";
import type { Toolkits } from "../../toolkits/index.js";

export interface ProductProjection {
  snapshot(): Promise<ProductProjectionV1>;
}

const unavailableWorkbench: WorkbenchSnapshotV1 = { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_incompatible", desktopOnly: true };

/** An optional workbench probe must never hold the desktop's whole status page. */
const workbenchSnapshot = (herdr: HerdrHost): Promise<WorkbenchSnapshotV1> => new Promise((resolve) => {
  let settled = false;
  const finish = (snapshot: WorkbenchSnapshotV1): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    resolve(snapshot);
  };
  const timeout = setTimeout(() => finish(unavailableWorkbench), 500);
  timeout.unref();
  void herdr.snapshot().then(finish, () => finish(unavailableWorkbench));
});

const catalogueSnapshot = (models: Awaited<ReturnType<Catalogue["search"]>>, tools: Awaited<ReturnType<Catalogue["search"]>>): CatalogueSnapshotV1 => {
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

export const createProductProjection = (
  connections: Connections,
  catalogue: Catalogue,
  agentAccess: AgentAccess,
  packages: Packages,
  herdr: HerdrHost,
  toolkits: Toolkits,
): ProductProjection => ({
  snapshot: async () => {
    const [connectionSnapshot, modelPage, toolPage, agentSnapshot, packageSnapshot, workbench, toolkitSnapshot] = await Promise.all([
      connections.snapshot({ authorityId: "local" }),
      catalogue.search({ resourceKind: "model" }),
      catalogue.search({ resourceKind: "tool" }),
      agentAccess.snapshot({}),
      packages.snapshot(),
      workbenchSnapshot(herdr),
      toolkits.snapshot({}),
    ]);
    const isDegraded = connectionSnapshot.status === "degraded" || modelPage.status === "degraded" || modelPage.status === "catalogue_changed" || toolPage.status === "degraded" || toolPage.status === "catalogue_changed" || modelPage.authorityRevision !== toolPage.authorityRevision || agentSnapshot.status === "degraded";
    // An agent that is only installed is a fact about this machine, not
    // something the owner set up. Connect finds Codex on a laptop that has
    // never heard of Connect, and that laptop is still empty. What counts is
    // an agent the owner attached.
    const anyAttached = agentSnapshot.agents.some((agent) => agent.attached);
    const isEmpty = connectionSnapshot.status === "empty" && modelPage.status === "empty" && toolPage.status === "empty" && packageSnapshot.packages.length === 0 && !anyAttached;
    return {
      schema: "ProductProjectionV1",
      daemon: isDegraded ? { status: "degraded", mode: "degraded", socketTransport: "unix-domain", reason: "stale_projection" } : { status: "healthy", mode: isEmpty ? "empty" : "active", socketTransport: "unix-domain" },
      connections: connectionSnapshot,
      catalogue: catalogueSnapshot(modelPage, toolPage),
      agentAccess: agentSnapshot,
      packages: packageSnapshot,
      workbench,
      toolkits: toolkitSnapshot,
    };
  },
});
