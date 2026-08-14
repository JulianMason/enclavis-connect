import type { AgentAccess } from "../../agent-access/index.js";
import { createEmptyAgentAccess, type AgentAccessOwner } from "../../agent-access/empty-owner.js";
import type { Catalogue } from "../../catalogue/index.js";
import { createEmptyCatalogue, type CatalogueOwner } from "../../catalogue/empty-owner.js";
import { createEmptyConnections, type ConnectionsOwner } from "../../connections/empty-owner.js";
import type { Connections } from "../../connections/index.js";
import { startControlServer, type ControlServer } from "../control/control-server.js";
import { openOwnerDatabase, type OwnerDatabase } from "../persistence/owner-database.js";
import { createProductProjection, type ProductProjection } from "../projection/product-projection.js";

export interface ProductionHost {
  readonly connections: Connections;
  readonly catalogue: Catalogue;
  readonly agentAccess: AgentAccess;
  readonly projection: ProductProjection;
  readonly database: OwnerDatabase;
  readonly control: ControlServer;
  close(): Promise<void>;
}

export const composeProductionHost = async (): Promise<ProductionHost> => {
  const database = openOwnerDatabase();
  const connections: ConnectionsOwner = createEmptyConnections();
  const catalogue: CatalogueOwner = createEmptyCatalogue();
  const agentAccess: AgentAccessOwner = createEmptyAgentAccess();
  const projection = createProductProjection(connections, catalogue, agentAccess);
  let control: ControlServer;
  try {
    control = await startControlServer(projection, database);
  } catch (error) {
    database.close();
    throw error;
  }
  return {
    connections,
    catalogue,
    agentAccess,
    projection,
    database,
    control,
    close: async () => {
      await control.close();
      database.close();
    },
  };
};
