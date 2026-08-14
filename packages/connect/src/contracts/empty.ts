import type {
  AgentSnapshotV1,
  CatalogueSnapshotV1,
  ConnectionSnapshotV1,
  ProductProjectionV1,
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
};

export const EMPTY_AGENTS: AgentSnapshotV1 = {
  schema: "AgentSnapshotV1",
  status: "empty",
  agents: [],
};

export const emptyProductProjection = (): ProductProjectionV1 => ({
  schema: "ProductProjectionV1",
  daemon: {
    status: "healthy",
    mode: "offline-empty",
    socketTransport: "unix-domain",
  },
  connections: EMPTY_CONNECTIONS,
  catalogue: EMPTY_CATALOGUE,
  agentAccess: EMPTY_AGENTS,
});
