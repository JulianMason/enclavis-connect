import type {
  AgentSnapshotV1,
  CatalogueSnapshotV1,
  ConnectionSnapshotV1,
  PackageSnapshotV1,
  ProductProjectionV1,
  ToolkitSnapshotV1,
  WorkbenchSnapshotV1,
} from "./types.js";

export const EMPTY_CONNECTIONS: ConnectionSnapshotV1 = {
  schema: "ConnectionSnapshotV1",
  authorityId: "local",
  status: "empty",
  models: [],
  toolSources: [],
  generation: 0,
};

export const EMPTY_CATALOGUE: CatalogueSnapshotV1 = {
  schema: "CatalogueSnapshotV1",
  status: "empty",
  authorityRevision: 0,
  models: [],
  tools: [],
  modelCount: 0,
  toolCount: 0,
};

export const EMPTY_AGENTS: AgentSnapshotV1 = {
  schema: "AgentSnapshotV1",
  status: "empty",
  agents: [],
};
export const EMPTY_PACKAGES: PackageSnapshotV1 = { schema: "PackageSnapshotV1", packages: [] };
export const EMPTY_TOOLKITS: ToolkitSnapshotV1 = { schema: "ToolkitSnapshotV1", toolkits: [] };
/** Herdr is inspected only when the owner explicitly opens Workbench. */
export const EMPTY_WORKBENCH: WorkbenchSnapshotV1 = { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_protocol_unsupported", desktopOnly: true };

export const emptyProductProjection = (): ProductProjectionV1 => ({
  schema: "ProductProjectionV1",
  daemon: {
    status: "healthy",
    mode: "empty",
    socketTransport: "unix-domain",
  },
  connections: EMPTY_CONNECTIONS,
  enclavisConnections: { ...EMPTY_CONNECTIONS, authorityId: "enclavis" },
  enclavisAccount: { schema: "EnclavisAccountSnapshotV1", state: "signed_out", sessionGeneration: 0, accessTokenRefreshes: 0 },
  catalogue: EMPTY_CATALOGUE,
  agentAccess: EMPTY_AGENTS,
  packages: EMPTY_PACKAGES,
  workbench: EMPTY_WORKBENCH,
  toolkits: EMPTY_TOOLKITS,
  channels: { schema: "ChannelDeliverySnapshotV1", status: "empty", deliveries: [] },
  usage: {
    schema: "UsageSnapshotV1",
    status: "empty",
    windows: {
      today: { from: new Date(0).toISOString(), to: new Date(0).toISOString(), calls: [], totals: { key: "total", label: "Total", calls: 0, succeeded: 0, failed: 0, effectUnknown: 0, inputTokens: { provenance: "unavailable" }, outputTokens: { provenance: "unavailable" }, totalTokens: { provenance: "unavailable" }, costUsd: { provenance: "unavailable" } }, byAgent: [], byModel: [], byConnection: [] },
      days7: { from: new Date(0).toISOString(), to: new Date(0).toISOString(), calls: [], totals: { key: "total", label: "Total", calls: 0, succeeded: 0, failed: 0, effectUnknown: 0, inputTokens: { provenance: "unavailable" }, outputTokens: { provenance: "unavailable" }, totalTokens: { provenance: "unavailable" }, costUsd: { provenance: "unavailable" } }, byAgent: [], byModel: [], byConnection: [] },
      days30: { from: new Date(0).toISOString(), to: new Date(0).toISOString(), calls: [], totals: { key: "total", label: "Total", calls: 0, succeeded: 0, failed: 0, effectUnknown: 0, inputTokens: { provenance: "unavailable" }, outputTokens: { provenance: "unavailable" }, totalTokens: { provenance: "unavailable" }, costUsd: { provenance: "unavailable" } }, byAgent: [], byModel: [], byConnection: [] },
    },
    providerLimits: [],
  },
});
