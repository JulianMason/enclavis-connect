import type { DatabaseSync } from "node:sqlite";
import { readConnectionCredential } from "../internal/credentials/connection-secret.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isOAuthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { listCatalogueModelsForConnection, listModelConnections, publishRefreshedModelCatalogue } from "../internal/persistence/model-connection-store.js";
import type { UpstreamProbe } from "../internal/upstream/model-probe.js";
import { startToolSourceMaintenance } from "./tool-source-maintenance.js";

/**
 * Rereads what each connected model upstream serves, so a model the provider
 * adds or retires shows up without the owner removing and adding it again.
 * Only a complete, changed list is published, as one revisioned write; a
 * provider that does not answer keeps its last complete list.
 */
const startModelCatalogueMaintenance = ({ database, credentials, oauth, probe, now }: { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly oauth?: OAuthOperations; readonly probe: UpstreamProbe; readonly now: () => Date }, intervalMs: number): void => {
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      for (const row of listModelConnections(database)) {
        if (!row.enabled || row.lifecycleState !== "connected") continue;
        try {
          if (isOAuthAccountLabel(row.accountLabel) && row.credentialLocator !== undefined) {
            if (oauth === undefined || (await oauth.maintain({ connectionId: row.connectionId, grantLocator: { kind: "oauth_grant", account: row.credentialLocator } })).status === "unavailable") continue;
          }
          const { secret, accountId } = await readConnectionCredential(credentials, row);
          if (row.credentialKind === "api_key" && secret === undefined) continue;
          const listed = await probe.listModels(row.endpoint, secret, { credentialKind: row.credentialKind, accountId, subscriptionProfile: row.subscriptionProfile, wireProfile: row.wireProfile });
          if (listed === undefined || listed === "credential_rejected" || listed.length === 0) continue;
          if (secret !== undefined && secret.length >= 8 && JSON.stringify(listed).includes(secret)) continue;
          if (row.modelKey !== undefined && !listed.includes(row.modelKey)) continue;
          const served = [...new Set(listed)].sort();
          const current = listCatalogueModelsForConnection(database, row.connectionId, row.generation).map((model) => model.operationKey).sort();
          if (JSON.stringify(current) === JSON.stringify(served)) continue;
          publishRefreshedModelCatalogue(database, row, served.map((id) => ({ connectionId: row.connectionId, connectionGeneration: row.generation, operationKey: id, label: id.slice(0, 128), description: `served by ${row.label}`.slice(0, 2048) })), nextAuthorityRevision(database), now().toISOString());
        } catch { /* this connection keeps its last complete list until the next pass */ }
      }
    } finally { running = false; }
  };
  void run().catch(() => undefined);
  setInterval(() => { void run().catch(() => undefined); }, intervalMs).unref();
};

/** Starts both upkeep passes for accepted connections at the same cadence. */
export const startConnectionMaintenance = (options: Parameters<typeof startToolSourceMaintenance>[0] & Parameters<typeof startModelCatalogueMaintenance>[0], intervalMs: number): void => {
  startToolSourceMaintenance(options, intervalMs);
  startModelCatalogueMaintenance(options, intervalMs);
};
