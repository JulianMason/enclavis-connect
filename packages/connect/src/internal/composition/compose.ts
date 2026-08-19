import type { AgentAccess } from "../../agent-access/index.js";
import { createEmptyAgentAccess } from "../../agent-access/empty-owner.js";
import type { Catalogue } from "../../catalogue/index.js";
import { createLocalCatalogue } from "../../catalogue/local-owner.js";
import { createLocalConnections } from "../../connections/local-owner.js";
import type { Connections } from "../../connections/index.js";
import { removeStaleControlSocket, startControlServer, type ControlServer } from "../control/control-server.js";
import { controlSocketPath } from "../control/control-client.js";
import { dataDirectory, openOwnerDatabase, type OwnerDatabase } from "../persistence/owner-database.js";
import { createProductProjection, type ProductProjection } from "../projection/product-projection.js";
import { acquireOwnerLock, type OwnerLock } from "../lifecycle/owner-lock.js";
import { ensureOwnedDataDirectory } from "../lifecycle/data-directory.js";
import { startBrowserServer, type BrowserServer } from "../control/browser-server.js";
import { createOsCredentialStore } from "../credentials/os-credential-store.js";

export interface ProductionHost {
  readonly connections: Connections;
  readonly catalogue: Catalogue;
  readonly agentAccess: AgentAccess;
  readonly projection: ProductProjection;
  readonly database: OwnerDatabase;
  readonly control: ControlServer;
  readonly browser: BrowserServer;
  readonly lock: OwnerLock;
  close(): Promise<void>;
}

export const composeProductionHost = async (): Promise<ProductionHost> => {
  // This is the serving boundary. It must run before the owner lock, database
  // or socket can create anything in a data directory being judged.
  ensureOwnedDataDirectory();
  const lock = acquireOwnerLock(dataDirectory());
  let database: OwnerDatabase;
  try {
    removeStaleControlSocket(controlSocketPath());
    database = openOwnerDatabase();
  } catch (error) {
    lock.release();
    throw error;
  }
  const connections: Connections = createLocalConnections({
    database: database.database,
    credentials: createOsCredentialStore(),
    verifyDatabaseIdentity: () => database.verifyIdentity(),
  });
  const catalogue: Catalogue = createLocalCatalogue({ database: database.database });
  const agentAccess: AgentAccess = createEmptyAgentAccess();
  const projection = createProductProjection(connections, catalogue, agentAccess);
  let browser: BrowserServer | undefined;
  let control: ControlServer;
  try {
    browser = await startBrowserServer(projection, database, connections);
    control = await startControlServer(projection, database, browser, connections);
  } catch (error) {
    if (browser) await browser.close().catch(() => undefined);
    database.close();
    lock.release();
    throw error;
  }
  let closed = false;
  return {
    connections,
    catalogue,
    agentAccess,
    projection,
    database,
    control,
    browser,
    lock,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await control.close();
        await browser.close();
      } finally {
        database.close();
        lock.release();
      }
    },
  };
};
