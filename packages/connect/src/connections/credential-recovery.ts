import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isOAuthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { clearModelConnectionCredential, deleteStagedModelConnection, listStagedModelConnections, listUnpurgedModelConnections } from "../internal/persistence/model-connection-store.js";
import { clearToolConnectionCredential, deleteStagedToolConnection, listStagedToolConnections, listUnpurgedToolConnections } from "../internal/persistence/tool-connection-store.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { disconnectWrite, readAuthorityState, type DisconnectDraft } from "./connection-writes.js";

/**
 * The credential material a row is entitled to remove.
 *
 * A locator is derived from the row's own identity, so a row naming anything
 * else is not one this build wrote. Connect will not remove that material and
 * will not record its removal as done either: deleting it could take a key a
 * live connection still needs, and clearing the pointer would throw away the
 * one marker that says the work is unfinished.
 */
export const purgeTarget = (row: { readonly connectionId: string; readonly generation: number; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined }): { readonly locator: CredentialLocator | undefined; readonly ours: boolean } => {
  if (row.credentialLocator === undefined) return { locator: undefined, ours: true };
  const apiKey = credentialLocator(row.connectionId, "api_key", row.generation);
  const oauthGrant = credentialLocator(row.connectionId, "oauth_grant", row.generation);
  if (row.credentialLocator === apiKey.account) return { locator: apiKey, ours: true };
  if (isOAuthAccountLabel(row.accountLabel) && row.credentialLocator === oauthGrant.account) return { locator: oauthGrant, ours: true };
  return { locator: undefined, ours: false };
};

/** How long a sign in that went through waits for the owner to finish its add. */
const signInFinishWindowMs = 10 * 60_000;

export interface CredentialRecoveryOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly oauth: OAuthOperations | undefined;
  readonly verifyDatabaseIdentity: () => void;
  readonly now: () => Date;
  readonly newId: () => string;
}

/** The passes that settle credential material a previous run or an older database left behind. */
export const createCredentialRecovery = ({ database, credentials, oauth, verifyDatabaseIdentity, now, newId }: CredentialRecoveryOptions) => {
  const currentState = () => readAuthorityState(database);
  const stagedRows = (): readonly { readonly row: { readonly connectionId: string; readonly generation: number; readonly credentialKind: "api_key" | "none"; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined }; readonly drop: () => void }[] => [
    ...listStagedModelConnections(database).map((row) => ({ row, drop: () => deleteStagedModelConnection(database, row.connectionId) })),
    ...listStagedToolConnections(database).map((row) => ({ row, drop: () => deleteStagedToolConnection(database, row.connectionId) })),
  ];
  const finishOverdue = (connectionId: string): boolean => {
    const settled = database.prepare("SELECT updated_at FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' ORDER BY created_at DESC LIMIT 1").get(connectionId) as { readonly updated_at?: unknown } | undefined;
    return typeof settled?.updated_at === "string" && Date.parse(settled.updated_at) + signInFinishWindowMs <= now().getTime();
  };

  /**
   * Clears the unfinished writes of a previous run.
   *
   * A staging row means the daemon died between naming a credential and
   * confirming it. The material may or may not exist; removing it is safe either
   * way, because nothing has ever read it. The owner simply connects again.
   *
   * A locator is removed only when it is the one this row's own identity
   * derives. A row that names some other row's material is cleared without
   * touching the credential store, so a tampered row cannot delete a key that a
   * live connection still needs.
   */
  const clearStagedWrites = async (): Promise<void> => {
    for (const { row, drop } of stagedRows()) {
      // A browser authorization is intentionally a staging connection until
      // the provider callback finishes. It is not torn down by ordinary crash
      // debris recovery while its durable OAuth operation is still pending.
      // A sign in that went through waits a while for the owner to finish the
      // add. Left unfinished past that, it goes like one that expired, grant and all.
      if (isOAuthAccountLabel(row.accountLabel) && oauth !== undefined) {
        const state = await oauth.statusForConnection(row.connectionId);
        if (state.status === "authorization_pending" || state.status === "succeeded" && !finishOverdue(row.connectionId)) continue;
      }
      // Read again, immediately before acting on what was read. A file swapped
      // at the configured path while this pass runs would otherwise name a key
      // this daemon then removes, and the row it names is not this daemon's.
      //
      // This narrows the window; it does not close it. The removal is a call to
      // a store outside this database, so a swap during that call is still
      // possible. What this refuses is the larger case: a daemon carrying rows
      // read from a database that is no longer the one at its own path.
      verifyDatabaseIdentity();
      // A row this pass cannot clear is left for the next attempt rather than
      // failing the daemon. Nothing reads a staging row, so keeping it costs the
      // owner nothing.
      try {
        const target = purgeTarget(row);
        if (target.locator !== undefined) await credentials.remove(target.locator);
        drop();
      } catch { /* retried at the next attempt */ }
    }
  };

  /**
   * The disconnects whose credential is not gone yet.
   *
   * A row that has been ended but still names material is the durable trace of
   * a purge that did not finish. The locator is the trace itself, so clearing it
   * is what makes the row stop asking to be finished.
   */
  const unpurgedRows = (): readonly { readonly row: { readonly connectionId: string; readonly generation: number; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined }; readonly purged: (at: string) => void }[] => [
    ...listUnpurgedModelConnections(database).map((row) => ({ row, purged: (at: string) => clearModelConnectionCredential(database, row.connectionId, at) })),
    ...listUnpurgedToolConnections(database).map((row) => ({ row, purged: (at: string) => clearToolConnectionCredential(database, row.connectionId, at) })),
  ];

  /** Finishes what a disconnect started. */
  const purgeDisconnected = async (): Promise<void> => {
    for (const { row, purged } of unpurgedRows()) {
      // Checked here as well as at the top of the pass, for the same reason: a
      // removal acts on the world outside this database, and it must act only
      // on what this daemon's own database named.
      verifyDatabaseIdentity();
      // A row this pass cannot finish keeps its locator, so the next call tries
      // again. Nothing can use the connection in the meantime.
      const target = purgeTarget(row);
      if (!target.ours) continue;
      try {
        if (target.locator !== undefined) await credentials.remove(target.locator);
        purged(now().toISOString());
      } catch { /* retried at the next call */ }
    }
  };

  /**
   * Ends the connections whose credential material is gone.
   *
   * An older copy of the database names material the owner has since removed.
   * Restored, its rows would come back as connections: listed, offered in the
   * catalogue and selectable, with the revision they carried before the ending.
   * So every live row that names material is asked for once at start, and one
   * whose material is absent is ended exactly as a disconnect ends it.
   *
   * Absent is not unavailable. A credential store that cannot answer leaves the
   * row alone, because carrying a connection nobody can use until the next
   * start is better than ending one the owner still has.
   *
   * Absent is also stable here. The material is a generic password this machine
   * wrote and nothing synchronises, so the ways it can be missing are the ways
   * that mean the connection is over: a purge that finished, a database from
   * before one, or the owner removing the key themselves.
   */
  const endConnectionsWithoutMaterial = async (): Promise<void> => {
    const state = currentState();
    const drafts: readonly DisconnectDraft[] = [
      ...state.models.map((row) => ({ kind: "model", row }) as const),
      ...state.toolSources.map((row) => ({ kind: "tool_source", row }) as const),
    ];
    for (const draft of drafts) {
      // A row naming material this build did not write is left as it is. Its
      // credential is not the one its identity derives, so what the store says
      // about that material says nothing about this row.
      const target = purgeTarget(draft.row);
      if (target.locator === undefined) continue;
      let stored: boolean;
      try {
        stored = await credentials.present(target.locator);
      } catch {
        // Only this is turned into "leave the row alone", because only this is
        // the store failing to answer. A database that is not the file at the
        // configured path, or a write that fails, is a failure of the pass and
        // is raised: swallowed, it would read as a keychain that said nothing.
        continue;
      }
      if (stored) continue;
      verifyDatabaseIdentity();
      const stamp = now().toISOString();
      // The ending is written under a plan of its own. Nothing here is a change
      // the owner asked for, so nothing here may answer as one: keeping the
      // row's original plan would let a repeat of that plan's confirmation be
      // told it applied, and told so with a revision it never carried.
      const write = disconnectWrite(draft, { database, planId: `recovered-${newId()}`, planDigest: createHash("sha256").update(JSON.stringify({ recovered: draft.row.connectionId, generation: draft.row.generation })).digest("hex"), revision: nextAuthorityRevision(database) });
      write.end(stamp);
      write.purged(stamp);
    }
  };
  return { stagedRows, clearStagedWrites, unpurgedRows, purgeDisconnected, endConnectionsWithoutMaterial };
};
