import { createHash } from "node:crypto";
import type { CatalogueSnapshotV1, CredentialStoreReasonV1, EnclavisHostedImpactV1, ProductDaemonDiagnosticsV1, ProductProjectionV1, RuntimeIdentityBindingV1 } from "../../contracts/types.js";
import { PRODUCT_CONTROL_QUERY_ACTIONS, type ProductControlQuery, type ProductControlCatalogueSearchPageV1 } from "../control/product-control.js";

export interface ProductProjection {
  snapshot(): Promise<ProductProjectionV1>;
}

export interface ProductProjectionRuntime {
  readonly startedAt: string;
  readonly processId: number;
  readonly version: string;
  readonly runtimeIdentity: () => RuntimeIdentityBindingV1;
  readonly database: { readonly path: string; readonly schemaVersion: number };
  readonly credentialStore: () => Promise<{ readonly available: boolean; readonly reason?: CredentialStoreReasonV1 }>;
  readonly supportId?: string;
}

const defaultRuntime = (): ProductProjectionRuntime => ({
  startedAt: new Date(0).toISOString(),
  processId: 0,
  version: "unknown",
  runtimeIdentity: () => ({ status: "unavailable", reason: "unconfigured" }),
  database: { path: "unavailable", schemaVersion: 0 },
  credentialStore: async () => ({ available: false }),
});

const supportId = (runtime: ProductProjectionRuntime): string => runtime.supportId ?? `CNCT-${createHash("sha256").update(runtime.database.path).digest("hex").slice(0, 12).toUpperCase()}`;

const daemonDiagnostics = (runtime: ProductProjectionRuntime, store: Awaited<ReturnType<ProductProjectionRuntime["credentialStore"]>>, connections: ProductProjectionV1["connections"], hosted: ProductProjectionV1["enclavisConnections"], agents: ProductProjectionV1["agentAccess"]): ProductDaemonDiagnosticsV1 => {
  const models = connections.models.length + hosted.models.length;
  const connectionRows = [...connections.toolSources, ...hosted.toolSources];
  const healthyConnections = connectionRows.filter((row) => row.enabled && row.detail?.health !== "verification_required" && row.detail?.health !== "disconnected").length;
  return {
    startedAt: runtime.startedAt,
    processId: runtime.processId,
    version: runtime.version,
    runtimeIdentity: runtime.runtimeIdentity(),
    database: { status: "ready", schemaVersion: runtime.database.schemaVersion, path: runtime.database.path },
    credentialStore: { mode: "os-credential-store", status: store.available ? "ready" : "unavailable", ...(store.reason === undefined ? {} : { reason: store.reason }) },
    inventory: { attachedAgents: agents.agents.filter((agent) => agent.attached).length, models, connections: connectionRows.length, healthyConnections },
    lastMeaningfulError: { status: "unavailable", reason: "not_recorded" },
    supportId: supportId(runtime),
    applicationUpdate: { status: "unavailable", reason: "packaged_updater_not_available" },
    lifecycle: { stop: "available", start: "unavailable", restart: "unavailable", remove: "available" },
    diagnosticsExport: { status: "available", format: "application/json", redacted: true },
  };
};

// An empty page carries revision 0 by contract, which says nothing about the catalogue, so only two pages that both carry a revision can disagree.
const revisionsDisagree = (models: ProductControlCatalogueSearchPageV1, tools: ProductControlCatalogueSearchPageV1): boolean => models.status !== "empty" && tools.status !== "empty" && models.authorityRevision !== tools.authorityRevision;

const catalogueSnapshot = (models: ProductControlCatalogueSearchPageV1, tools: ProductControlCatalogueSearchPageV1): CatalogueSnapshotV1 => {
  if (models.status === "empty" && tools.status === "empty") return { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [], modelCount: 0, toolCount: 0 };
  if (models.status === "degraded" || tools.status === "degraded") return { schema: "CatalogueSnapshotV1", status: "degraded", authorityRevision: Math.max(models.authorityRevision, tools.authorityRevision), models: models.items, tools: tools.items, modelCount: models.total, toolCount: tools.total, degradation: models.status === "degraded" ? models.degradation : tools.status === "degraded" ? tools.degradation : "stale_projection" };
  if (models.status === "catalogue_changed" || tools.status === "catalogue_changed" || revisionsDisagree(models, tools)) return { schema: "CatalogueSnapshotV1", status: "degraded", authorityRevision: Math.max(models.authorityRevision, tools.authorityRevision), models: [], tools: [], modelCount: 0, toolCount: 0, degradation: "stale_projection" };
  return {
    schema: "CatalogueSnapshotV1",
    status: "ready",
    authorityRevision: Math.max(models.authorityRevision, tools.authorityRevision),
    models: models.items,
    tools: tools.items,
    modelCount: models.total,
    toolCount: tools.total,
  };
};

const hostedImpact = (snapshot: ProductProjectionV1["enclavisConnections"]): EnclavisHostedImpactV1 => {
  const models = snapshot.models.map((model) => ({
    connectionId: model.connectionId,
    label: model.label,
    ...(model.modelKey === undefined ? {} : { modelKey: model.modelKey }),
    enabled: model.enabled,
    generation: model.generation,
  }));
  const toolSources = snapshot.toolSources.map((source) => ({
    connectionId: source.connectionId,
    label: source.label,
    protocol: source.protocol,
    enabled: source.enabled,
    generation: source.generation,
  }));
  const connections = [...new Map([
    ...models.map((model) => [model.connectionId, model.label] as const),
    ...toolSources.map((source) => [source.connectionId, source.label] as const),
  ])].map(([connectionId, label]) => ({ connectionId, label }));
  return {
    connectionIds: [...new Set([...models.map((model) => model.connectionId), ...toolSources.map((source) => source.connectionId)])],
    connections,
    models,
    toolSources,
  };
};

export const createProductProjection = (control: ProductControlQuery, runtime: ProductProjectionRuntime = defaultRuntime()): ProductProjection => ({
  snapshot: async () => {
    // Every visible usage figure comes from the invocation owner in this same
    // snapshot, so the page and exported rows cannot observe different facts.
    const [connectionSnapshot, enclavisConnections, modelResult, toolResult, agentSnapshot, packageSnapshot, workbench, toolkitSnapshot, channels, usage] = await Promise.all([
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.connections, { authorityId: "local" }),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.connections, { authorityId: "enclavis" }),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.catalogueModels),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.catalogueTools),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.agents),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.packages),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.workbench),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.toolkits),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.channels),
      control.query(PRODUCT_CONTROL_QUERY_ACTIONS.usage),
    ]);
    // Read after the Enclavis reads above, so the account says what this same snapshot saw.
    const enclavisAccount = await control.query(PRODUCT_CONTROL_QUERY_ACTIONS.enclavisAccount);
    // Enclavis not answering is an account fact the account says itself, so the catalogue shows what this Mac still has.
    const settle = (page: ProductControlCatalogueSearchPageV1): ProductControlCatalogueSearchPageV1 => page.status !== "degraded" || page.degradation !== "authority_unavailable" ? page
      : page.total === 0 ? { schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, total: 0, authorityRevision: 0 }
      : { schema: "SearchPageV1", status: "ready", items: page.items, nextCursor: page.nextCursor, total: page.total, authorityRevision: page.authorityRevision };
    const modelPage = settle(modelResult);
    const toolPage = settle(toolResult);
    const isDegraded = connectionSnapshot.status === "degraded" || modelPage.status === "degraded" || modelPage.status === "catalogue_changed" || toolPage.status === "degraded" || toolPage.status === "catalogue_changed" || revisionsDisagree(modelPage, toolPage) || agentSnapshot.status === "degraded" || channels.status === "degraded";
    const accountProjection = { ...enclavisAccount, hostedImpact: hostedImpact(enclavisConnections) };
    // An agent that is only installed is a fact about this machine, not
    // something the owner set up. Connect finds Codex on a laptop that has
    // never heard of Connect, and that laptop is still empty. What counts is
    // an agent the owner attached.
    const anyAttached = agentSnapshot.agents.some((agent) => agent.attached);
    const isEmpty = connectionSnapshot.status === "empty" && modelPage.status === "empty" && toolPage.status === "empty" && packageSnapshot.packages.length === 0 && !anyAttached && channels.status === "empty";
    const daemon = daemonDiagnostics(runtime, await runtime.credentialStore(), connectionSnapshot, enclavisConnections, agentSnapshot);
    return {
      schema: "ProductProjectionV1",
      daemon: isDegraded ? { status: "degraded", mode: "degraded", socketTransport: "unix-domain", reason: "stale_projection", diagnostics: daemon } : { status: "healthy", mode: isEmpty ? "empty" : "active", socketTransport: "unix-domain", diagnostics: daemon },
      connections: connectionSnapshot,
      enclavisConnections,
      enclavisAccount: accountProjection,
      catalogue: catalogueSnapshot(modelPage, toolPage),
      agentAccess: agentSnapshot,
      packages: packageSnapshot,
      workbench,
      toolkits: toolkitSnapshot,
      channels,
      usage,
    };
  },
});
