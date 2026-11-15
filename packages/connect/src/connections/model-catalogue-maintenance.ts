import type { DatabaseSync } from "node:sqlite";
import { readConnectionCredential } from "../internal/credentials/connection-secret.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isOAuthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { connectionChecks, listCatalogueModelsForConnection, listModelConnections, publishRefreshedModelCatalogue, recordConnectionCheck, type ModelConnectionRow } from "../internal/persistence/model-connection-store.js";
import type { UpstreamProbe } from "../internal/upstream/model-probe.js";
import { checkToolSource, startToolSourceMaintenance, type ConnectionCheckOutcome, type ToolCheckParts } from "./tool-source-maintenance.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import type { ConnectionRecheckV1 } from "../contracts/types.js";

type ModelCheckParts = { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly oauth?: OAuthOperations; readonly probe: UpstreamProbe; readonly now: () => Date };

/**
 * Asks one model connection's provider what it serves now, publishes a complete
 * changed list as one revisioned write, and records when Connect asked. A
 * provider that does not answer keeps its last complete list.
 */
export const checkModelConnection = async ({ database, credentials, oauth, probe, now }: ModelCheckParts, row: ModelConnectionRow): Promise<ConnectionCheckOutcome> => {
  const checked = (outcome: ConnectionCheckOutcome): ConnectionCheckOutcome => { recordConnectionCheck(database, row.connectionId, now().toISOString()); return outcome; };
  if (isOAuthAccountLabel(row.accountLabel) && row.credentialLocator !== undefined) {
    if (oauth === undefined) return "not_checked";
    if ((await oauth.maintain({ connectionId: row.connectionId, grantLocator: { kind: "oauth_grant", account: row.credentialLocator } })).status === "unavailable") return checked("credential_rejected");
  }
  const { secret, accountId } = await readConnectionCredential(credentials, row);
  if (row.credentialKind === "api_key" && secret === undefined) return "not_checked";
  const listed = await probe.listModels(row.endpoint, secret, { credentialKind: row.credentialKind, accountId, subscriptionProfile: row.subscriptionProfile, wireProfile: row.wireProfile });
  if (listed === "credential_rejected") return checked("credential_rejected");
  if (listed === undefined || listed.length === 0 || secret !== undefined && secret.length >= 8 && JSON.stringify(listed).includes(secret)) return checked("no_answer");
  if (row.modelKey !== undefined && !listed.includes(row.modelKey)) return checked("answered");
  const served = [...new Set(listed)].sort();
  const current = listCatalogueModelsForConnection(database, row.connectionId, row.generation).map((model) => model.operationKey).sort();
  if (JSON.stringify(current) !== JSON.stringify(served)) publishRefreshedModelCatalogue(database, row, served.map((id) => ({ connectionId: row.connectionId, connectionGeneration: row.generation, operationKey: id, label: id.slice(0, 128), description: `served by ${row.label}`.slice(0, 2048) })), nextAuthorityRevision(database), now().toISOString());
  return checked("answered");
};

/** Checks one connection now because the owner asked. A connection that is off or not yet accepted is not asked. */
export const recheckConnection = async (parts: ModelCheckParts & ToolCheckParts, connectionId: string): Promise<ConnectionRecheckV1 | undefined> => {
  const model = listModelConnections(parts.database).find((row) => row.connectionId === connectionId);
  const tool = model === undefined ? listToolConnections(parts.database).find((row) => row.connectionId === connectionId) : undefined;
  if (model === undefined && tool === undefined) return undefined;
  let outcome: ConnectionCheckOutcome = "not_checked";
  try {
    if (model?.enabled === true && model.lifecycleState === "connected") outcome = await checkModelConnection(parts, model);
    else if (tool?.enabled === true && (tool.lifecycleState === "connected" || tool.lifecycleState === "verification_required")) outcome = await checkToolSource(parts, tool);
  } catch {
    outcome = "no_answer";
    recordConnectionCheck(parts.database, connectionId, parts.now().toISOString());
  }
  projectionChanged(parts.database);
  const lastChecked = connectionChecks(parts.database).get(connectionId);
  return { schema: "ConnectionRecheckV1", connectionId, outcome, ...(lastChecked === undefined ? {} : { lastChecked }) };
};

/** Rereads what each connected model upstream serves, so a model the provider adds or retires shows up without the owner removing and adding it again. */
const startModelCatalogueMaintenance = (parts: ModelCheckParts, intervalMs: number): void => {
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      for (const row of listModelConnections(parts.database)) {
        if (!row.enabled || row.lifecycleState !== "connected") continue;
        try { await checkModelConnection(parts, row); } catch { /* this connection keeps its last complete list until the next pass */ }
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
