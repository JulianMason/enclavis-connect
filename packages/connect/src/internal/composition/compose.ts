import { join } from "node:path";
import type { AgentAccess } from "../../agent-access/index.js";
import { createAgentAdapters } from "../agents/adapters/index.js";
import { createLocalAgentAccess } from "../../agent-access/local-owner.js";
import type { Catalogue } from "../../catalogue/index.js";
import { createLocalCatalogue } from "../../catalogue/local-owner.js";
import { createLocalConnections } from "../../connections/local-owner.js";
import type { Connections } from "../../connections/index.js";
import { removeStaleControlSocket, startControlServer, type ControlServer } from "../control/control-server.js";
import { controlSocketPath } from "../control/control-client.js";
import { dataDirectory, openOwnerDatabase, type OwnerDatabase } from "../persistence/owner-database.js";
import { createProductProjection, type ProductProjection } from "../projection/product-projection.js";
import { acquireOwnerLock, type OwnerLock } from "../lifecycle/owner-lock.js";
import { connectDataRuntimeRoot, ensureOwnedDataDirectory } from "../lifecycle/data-directory.js";
import { startBrowserServer, type BrowserServer } from "../control/browser-server.js";
import { createOsCredentialStore } from "../credentials/os-credential-store.js";
import { createOnePasswordCredentialProvider } from "../credentials/onepassword-provider.js";
import { createOAuthOperations } from "../credentials/oauth-operations.js";
import { createHttpOAuthExchange } from "../credentials/oauth-http-exchange.js";
import { startOAuthCallbackServer, type OAuthCallbackServer } from "../credentials/oauth-callback-server.js";
import { createCanaryWitness } from "../agents/canary-witness.js";
import { createGrantRegister, type GrantRegister } from "../agents/grants.js";
import { startModelEndpoint, type ModelEndpoint } from "../agents/model-endpoint.js";
import { createHttpToolCallChannel } from "../upstream/mcp-client.js";
import { createMcpProtocolAdapter, createProtocolRegistry } from "../protocols/registry.js";
import { createOpenApiProtocolAdapter } from "../protocols/openapi.js";
import { createGraphqlProtocolAdapter } from "../protocols/graphql.js";
import { createGoogleDiscoveryProtocolAdapter } from "../protocols/google-discovery.js";
import { createCustomManifestProtocolAdapter } from "../protocols/custom-manifest.js";
import { createGovernedWebsiteProtocolAdapter } from "../protocols/website.js";
import { createArtifactStore } from "../artifacts/local-owner.js";
import type { Packages } from "../../packages/index.js";
import { createLocalPackages } from "../../packages/local-owner.js";
import type { Toolkits } from "../../toolkits/index.js";
import { createLocalToolkits } from "../../toolkits/local-owner.js";
import { createHerdrHost, type HerdrHost } from "../host/herdr-host.js";

export interface ProductionHost {
  readonly connections: Connections;
  readonly catalogue: Catalogue;
  readonly agentAccess: AgentAccess;
  readonly packages: Packages;
  readonly toolkits: Toolkits;
  readonly herdr: HerdrHost;
  readonly projection: ProductProjection;
  readonly database: OwnerDatabase;
  readonly control: ControlServer;
  readonly browser: BrowserServer;
  readonly agent: ModelEndpoint;
  readonly grants: GrantRegister;
  readonly oauthCallback: OAuthCallbackServer;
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
  const onePassword = createOnePasswordCredentialProvider(credentials);
  const oauth = createOAuthOperations({ database: database.database, credentials, exchange: createHttpOAuthExchange() });
  const oauthCallback = await startOAuthCallbackServer(oauth);
  const artifacts = createArtifactStore(database.database, join(dataDirectory(), "artifacts"));
  artifacts.reconcile();
  const protocolRegistry = createProtocolRegistry({ mcp: createMcpProtocolAdapter(undefined, createHttpToolCallChannel()), openapi: createOpenApiProtocolAdapter(), graphql: createGraphqlProtocolAdapter(), discovery: createGoogleDiscoveryProtocolAdapter(), custom: createCustomManifestProtocolAdapter(), website: createGovernedWebsiteProtocolAdapter() });
  const connections: Connections = createLocalConnections({
    database: database.database,
    credentials,
    onePassword,
    oauth,
    oauthRedirectUri: oauthCallback.origin,
    protocolRegistry,
    artifacts,
    verifyDatabaseIdentity: () => database.verifyIdentity(),
    sourceRefreshMs: 5 * 60 * 1000,
  });
  const catalogue: Catalogue = createLocalCatalogue({ database: database.database, credentials, onePassword, protocolRegistry, artifacts, oauth });
  // Grants live in this process only, so every one of them dies with it. That
  // is the restart rule the plan asks for, and it costs nothing to keep.
  const grants = createGrantRegister();
  // The endpoint reports what arrived; the attachment transition reads that
  // report. Neither of them takes an agent's word for a canary.
  const witness = createCanaryWitness();
  let agent: ModelEndpoint | undefined;
  const adapters = createAgentAdapters();
  const toolkits: Toolkits = createLocalToolkits({ database: database.database });
  const agentAccess = createLocalAgentAccess({
    database: database.database,
    adapters,
    grants,
    witness,
    modelOrigin: () => agent?.origin ?? "",
    toolkits,
    verifyDatabaseIdentity: () => database.verifyIdentity(),
  });
  // Herdr receives only AgentAccess's current, secret-free native proof. It
  // never receives a credential or becomes a second attachment authority.
  const attachmentLeaf = (agentId: string, cwd?: string) => agentAccess.attachmentLeaf?.(agentId, cwd) ?? Promise.resolve(undefined);
  const herdr = createHerdrHost({ attachmentLeaf });
  const packages: Packages = createLocalPackages({ database: database.database, agentAccess });
  const projection = createProductProjection(connections, catalogue, agentAccess, packages, toolkits, herdr);
  let browser: BrowserServer | undefined;
  let control: ControlServer;
  try {
    agent = await startModelEndpoint({ database: database.database, credentials, onePassword, grants, catalogue, artifacts, witness, addressFile: join(connectDataRuntimeRoot(), "agent-endpoint.json") });
    // An agent holds this address in its own configuration file. If another
    // program took it while Connect was stopped, the owner is told plainly
    // rather than left with agents that quietly cannot reach Connect.
    if (agent.moved) console.error("Connect is serving agents at a new address because the one it used before was taken. Attach each agent again.");
    // What the last run of this daemon did not finish is undone before anything
    // is served. An agent's file is never left holding a fragment from a change
    // that was never proved, and no owner has to ask for that to happen.
    await agentAccess.recover();
    await packages.reconcile?.();
    browser = await startBrowserServer(projection, database, connections, agentAccess, agent, catalogue, artifacts, packages, toolkits, herdr);
    control = await startControlServer({ projection, database, browser, connections, agents: agentAccess, agent, grants, catalogue, packages, toolkits, herdr, agentIds: adapters.map((adapter) => adapter.agentId) });
  } catch (error) {
    if (browser) await browser.close().catch(() => undefined);
    if (agent) await agent.close().catch(() => undefined);
    await oauthCallback.close().catch(() => undefined);
    database.close();
    lock.release();
    throw error;
  }
  let closed = false;
  return {
    connections,
    catalogue,
    agentAccess,
    packages,
    toolkits,
    herdr,
    projection,
    database,
    control,
    browser,
    agent,
    grants,
    oauthCallback,
    lock,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        // Authority ends first: no pass outlives the decision to stop, so a
        // call cannot start while the doors are closing. Then every door is
        // closed, whatever any one of them says, because one that refuses must
        // not leave the others open and listening.
        grants.revokeAll();
        const closings = await Promise.allSettled([control.close(), browser.close(), agent.close(), oauthCallback.close()]);
        const refused = closings.find((closing) => closing.status === "rejected");
        if (refused !== undefined) throw refused.reason;
      } finally {
        database.close();
        lock.release();
      }
    },
  };
};
