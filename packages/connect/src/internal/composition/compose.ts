import type { AgentAccess } from "../../agent-access/index.js";
import { createEmptyAgentAccess, type AgentAccessOwner } from "../../agent-access/empty-owner.js";
import type { Catalogue } from "../../catalogue/index.js";
import { createEmptyCatalogue, type CatalogueOwner } from "../../catalogue/empty-owner.js";
import { createEmptyConnections, type ConnectionsOwner } from "../../connections/empty-owner.js";
import type { Connections } from "../../connections/index.js";
import { removeStaleControlSocket, startControlServer, type ControlServer } from "../control/control-server.js";
import { controlSocketPath } from "../control/control-client.js";
import { dataDirectory, openOwnerDatabase, type OwnerDatabase } from "../persistence/owner-database.js";
import { createProductProjection, type ProductProjection } from "../projection/product-projection.js";
import { acquireOwnerLock, type OwnerLock } from "../lifecycle/owner-lock.js";

export interface ProductionHost {
  readonly connections: Connections;
  readonly catalogue: Catalogue;
  readonly agentAccess: AgentAccess;
  readonly projection: ProductProjection;
  readonly database: OwnerDatabase;
  readonly control: ControlServer;
  readonly lock: OwnerLock;
  close(): Promise<void>;
}

export const composeProductionHost = async (): Promise<ProductionHost> => {
  const lock = acquireOwnerLock(dataDirectory());
  let database: OwnerDatabase;
  try {
    removeStaleControlSocket(controlSocketPath());
    database = openOwnerDatabase();
  } catch (error) {
    lock.release();
    throw error;
  }
  const connections: ConnectionsOwner = createEmptyConnections();
  const catalogue: CatalogueOwner = createEmptyCatalogue();
  const agentAccess: AgentAccessOwner = createEmptyAgentAccess();
  const projection = createProductProjection(connections, catalogue, agentAccess);
  let control: ControlServer;
  try {
    control = await startControlServer(projection, database);
  } catch (error) {
    database.close();
    lock.release();
    throw error;
  }
  return {
    connections,
    catalogue,
    agentAccess,
    projection,
    database,
    control,
    lock,
    close: async () => {
      try {
        await control.close();
      } finally {
        database.close();
        lock.release();
      }
    },
  };
};
