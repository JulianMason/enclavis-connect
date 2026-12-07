import type { DatabaseSync } from "node:sqlite";
import type { BackgroundClock } from "../internal/background-clock.js";
import { readConnectionCredential } from "../internal/credentials/connection-secret.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isOAuthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { connectionChecks, listCatalogueModelsForConnection, listModelConnections, publishRefreshedModelCatalogue, recordConnectionCheck, type ModelConnectionRow } from "../internal/persistence/model-connection-store.js";
import type { UpstreamProbe } from "../internal/upstream/model-probe.js";
import { checkAlone, checkRunning, checkToolSource, startToolSourceMaintenance, type ConnectionCheckOutcome, type ToolCheckParts } from "./tool-source-maintenance.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import type { ConnectionRecheckV1 } from "../contracts/types.js";
import { checkKeychain } from "../internal/credentials/keychain-state.js";
import { borrowedSentence } from "../contracts/harness-sign-in-policy.js";
import type { BorrowingCredentialStore } from "../internal/credentials/harness-sign-ins.js";

type ModelCheckParts = { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly oauth?: OAuthOperations; readonly probe: UpstreamProbe; readonly now: () => Date };

/**
 * Asks one model connection's provider what it serves now, publishes a complete
 * changed list as one revisioned write, and records when Connect asked. A
 * provider that does not answer keeps its last complete list.
 */
/** `record` is false for a trial of settings not saved yet, so a failed trial does not mark the saved connection. */
export const checkModelConnection = async ({ database, credentials, oauth, probe, now }: ModelCheckParts, row: ModelConnectionRow, earlyMs?: number, record = true): Promise<ConnectionCheckOutcome> => {
  const checked = (outcome: ConnectionCheckOutcome): ConnectionCheckOutcome => { if (record && outcome !== "not_checked") recordConnectionCheck(database, row.connectionId, now().toISOString(), outcome); return outcome; };
  if (isOAuthAccountLabel(row.accountLabel) && row.credentialLocator !== undefined) {
    if (oauth === undefined) return "not_checked";
    const maintained = await oauth.maintain({ connectionId: row.connectionId, grantLocator: { kind: "oauth_grant", account: row.credentialLocator }, ...(earlyMs === undefined ? {} : { earlyMs }), ...(row.outboundProxy === undefined ? {} : { proxy: row.outboundProxy }) }).catch(() => undefined);
    // Only a refresh the provider refused says the sign in is gone. A refresh sent with no answer
    // is a provider that did not answer; a grant Connect could not read sent nothing.
    if (maintained === undefined) return "not_checked";
    if (maintained.status === "unavailable") return maintained.reason === "grant_ended" ? checked("credential_rejected") : maintained.reason === "refresh_failed" || maintained.reason === "effect_unknown" ? checked("no_answer") : "not_checked";
  }
  const credential = await readConnectionCredential(credentials, row).catch(() => undefined);
  if (credential === undefined || row.credentialKind === "api_key" && credential.secret === undefined) return "not_checked";
  const { secret, accountId } = credential;
  // A probe that throws was still sent, so it counts as a provider that did not answer, the same for every caller.
  const listed = await probe.listModels(row.endpoint, secret, { credentialKind: row.credentialKind, accountId, subscriptionProfile: row.subscriptionProfile, wireProfile: row.wireProfile, ...(row.outboundProxy === undefined ? {} : { proxy: row.outboundProxy }) }).catch(() => undefined);
  if (listed === "credential_rejected") return checked("credential_rejected");
  if (listed === undefined || listed.length === 0 || secret !== undefined && secret.length >= 8 && JSON.stringify(listed).includes(secret)) return checked("no_answer");
  if (row.modelKey !== undefined && !listed.includes(row.modelKey)) return checked("answered");
  const served = [...new Set(listed)].sort();
  const current = listCatalogueModelsForConnection(database, row.connectionId, row.generation).map((model) => model.operationKey).sort();
  if (JSON.stringify(current) !== JSON.stringify(served)) publishRefreshedModelCatalogue(database, row, served.map((id) => ({ connectionId: row.connectionId, connectionGeneration: row.generation, operationKey: id, label: id.slice(0, 128), description: `served by ${row.label}`.slice(0, 2048) })), now().toISOString());
  return checked("answered");
};

/**
 * Checks one connection now because the owner asked. A connection that is off or not yet accepted is not asked.
 * A check already running for it ends first, so the answer is a fresh one.
 */
export const recheckConnection = (parts: ModelCheckParts & ToolCheckParts, connectionId: string): Promise<ConnectionRecheckV1 | undefined> => checkAlone(parts.database, connectionId, async () => {
  const model = listModelConnections(parts.database).find((row) => row.connectionId === connectionId);
  const tool = model === undefined ? listToolConnections(parts.database).find((row) => row.connectionId === connectionId) : undefined;
  if (model === undefined && tool === undefined) return undefined;
  const on = model !== undefined ? model.enabled && model.lifecycleState === "connected" : tool!.enabled && (tool!.lifecycleState === "connected" || tool!.lifecycleState === "verification_required");
  let outcome: ConnectionCheckOutcome = "not_checked";
  try {
    if (model !== undefined && on) outcome = await checkModelConnection(parts, model);
    else if (tool !== undefined && on) outcome = await checkToolSource(parts, tool);
  } catch {
    outcome = "no_answer";
    recordConnectionCheck(parts.database, connectionId, parts.now().toISOString(), "no_answer");
  }
  projectionChanged(parts.database);
  const lastChecked = connectionChecks(parts.database).get(connectionId)?.at;
  const notChecked = outcome === "not_checked" ? await borrowedNotChecked(parts.credentials, model, on) ?? await whyNotChecked((model ?? tool)!.label, on) : {};
  return { schema: "ConnectionRecheckV1", connectionId, outcome, ...(lastChecked === undefined ? {} : { lastChecked }), ...notChecked };
});

/* A borrowed sign in is not in the keychain, so it says what the panel says, never a keychain line. */
const borrowedNotChecked = async (credentials: CredentialStore, model: ModelConnectionRow | undefined, on: boolean): Promise<Pick<ConnectionRecheckV1, "reason" | "cause"> | undefined> => {
  if (!on || model?.credentialLocator === undefined || !("borrowed" in credentials)) return undefined;
  const borrowed = await (credentials as BorrowingCredentialStore).borrowed({ kind: "oauth_grant", account: model.credentialLocator }).catch(() => undefined);
  if (borrowed === undefined) return undefined;
  return { reason: "credential_unreadable", cause: borrowed.problem === undefined ? `Connect could not read the sign in from ${borrowed.harness} just now. Check again.` : borrowedSentence(borrowed.harness, borrowed.problem) };
};

const whyNotChecked = async (label: string, on: boolean): Promise<Pick<ConnectionRecheckV1, "reason" | "cause" | "fix">> => {
  if (!on) return { reason: "connection_off", cause: `${label} is off or not set up yet, so Connect did not ask it.`, fix: `Turn ${label} on in Connections. Then check again.` };
  const keychain = await checkKeychain();
  if (keychain === "locked") return { reason: "keychain_locked", cause: `The keychain is locked, so Connect could not read the key for ${label} and did not ask it.`, fix: "Unlock the keychain, for example by logging in to this Mac again. Then check again." };
  if (keychain === "missing") return { reason: "keychain_missing", cause: `This Mac user has no default keychain, so Connect could not read the key for ${label} and did not ask it.`, fix: "Set a default keychain in Keychain Access. Then check again." };
  if (keychain === "unchecked") return { reason: "keychain_unchecked", cause: `Connect could not check the keychain, so it did not read the key for ${label} and did not ask it.`, fix: "Check again in a moment." };
  return { reason: "credential_unreadable", cause: `Connect could not read the key or sign in it holds for ${label}, so it did not ask it.`, fix: `Check again. If it stays like this, sign in to ${label} again or add its key again in Connections.` };
};

/**
 * Rereads what each connected model upstream serves, so a model the provider adds or retires shows up without the owner removing and adding it again.
 * A pass that recorded any check tells a waiting window once, at its end, since each check moves the time the window shows.
 */
const startModelCatalogueMaintenance = (clock: BackgroundClock, parts: ModelCheckParts, intervalMs: number): void => {
  // Two passes ahead, so a renewal that fails once is tried again before the sign in runs out and no call waits on it.
  const earlyMs = 2 * intervalMs;
  const run = async (): Promise<void> => {
    let recorded = false;
    try {
      for (const row of listModelConnections(parts.database)) {
        if (!row.enabled || row.lifecycleState !== "connected" || checkRunning(parts.database, row.connectionId)) continue;
        try { if (await checkAlone(parts.database, row.connectionId, () => checkModelConnection(parts, row, earlyMs)) !== "not_checked") recorded = true; } catch { /* this connection keeps its last complete list until the next pass */ }
      }
    } finally { if (recorded) projectionChanged(parts.database); }
  };
  clock.every({ name: "model_catalogue_refresh_failed", everyMs: intervalMs, now: true, quiet: true, run });
};

/**
 * Reads each connected model's credential once after start, so the first call
 * finds it in memory. One at a time, because parallel cold reads contend and all
 * finish late. A call that asks meanwhile shares the read for its connection.
 */
export const warmModelCredentials = async (database: DatabaseSync, credentials: CredentialStore): Promise<void> => {
  for (const row of listModelConnections(database)) {
    if (row.enabled && row.lifecycleState === "connected") await readConnectionCredential(credentials, row).catch(() => undefined);
  }
};

/** Starts both upkeep passes for accepted connections at the same cadence. */
export const startConnectionMaintenance = (clock: BackgroundClock, options: Parameters<typeof startToolSourceMaintenance>[1] & Parameters<typeof startModelCatalogueMaintenance>[1], intervalMs: number): void => {
  startToolSourceMaintenance(clock, options, intervalMs);
  startModelCatalogueMaintenance(clock, options, intervalMs);
};
