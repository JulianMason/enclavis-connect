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
import { createGrantRegister, type GrantRegister } from "../agents/grants.js";
import { startModelEndpoint, type ModelEndpoint } from "../agents/model-endpoint.js";
import { createHttpToolCallChannel } from "../upstream/mcp-client.js";

export interface ProductionHost {
  readonly connections: Connections;
  readonly catalogue: Catalogue;
  readonly agentAccess: AgentAccess;
  readonly projection: ProductProjection;
  readonly database: OwnerDatabase;
  readonly control: ControlServer;
  readonly browser: BrowserServer;
  readonly agent: ModelEndpoint;
  readonly grants: GrantRegister;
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
  const credentials = createOsCredentialStore();
  const connections: Connections = createLocalConnections({
    database: database.database,
    credentials,
    verifyDatabaseIdentity: () => database.verifyIdentity(),
  });
  const catalogue: Catalogue = createLocalCatalogue({ database: database.database, credentials, tools: createHttpToolCallChannel() });
  const agentAccess: AgentAccess = createEmptyAgentAccess();
  const projection = createProductProjection(connections, catalogue, agentAccess);
  // Grants live in this process only, so every one of them dies with it. That
  // is the restart rule the plan asks for, and it costs nothing to keep.
  const grants = createGrantRegister();
  let agent: ModelEndpoint | undefined;
  let browser: BrowserServer | undefined;
  let control: ControlServer;
  try {
    agent = await startModelEndpoint({ database: database.database, credentials, grants, catalogue });
    browser = await startBrowserServer(projection, database, connections, agent);
    control = await startControlServer({ projection, database, browser, connections, agent, grants });
  } catch (error) {
    if (browser) await browser.close().catch(() => undefined);
    if (agent) await agent.close().catch(() => undefined);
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
    agent,
    grants,
    lock,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await control.close();
        await browser.close();
        await agent.close();
      } finally {
        database.close();
        lock.release();
      }
    },
  };
};
