import { describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { latestSchemaVersion, verifyOwnerSchema } from "../../packages/connect/src/internal/persistence/migrations.js";
import { listCatalogueModels } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { listCurrentModelRoutes } from "../../packages/connect/src/internal/persistence/model-route-store.js";
import { listCatalogueTools, listToolConnections } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { createProtocolRegistry } from "../../packages/connect/src/internal/protocols/registry.js";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { createToolSourceMaintenance } from "../../packages/connect/src/connections/tool-source-maintenance.js";
import { currentAuthorityRevision } from "../../packages/connect/src/internal/persistence/authority-revision.js";
import { createBackgroundClock } from "../../packages/connect/src/internal/background-clock.js";
import { createArtifactStore } from "../../packages/connect/src/internal/artifacts/local-owner.js";
import { readMcpAppArtifact } from "../../packages/connect/src/internal/artifacts/mcp-app.js";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { readConnectionSecret } from "../../packages/connect/src/internal/credentials/connection-secret.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import type { ConnectionPlanV1 } from "../../packages/connect/src/contracts/types.js";
import type { OAuthOperations } from "../../packages/connect/src/internal/credentials/oauth-operations.js";

const readyPlan = (plan: ConnectionPlanV1): Extract<ConnectionPlanV1, { status: "ready" }> => {
  if (plan.status !== "ready") throw new Error(`expected a ready plan, got ${plan.status}`);
  return plan;
};

const approve = (plan: Extract<ConnectionPlanV1, { status: "ready" }>) =>
  createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "conformance", confirmedAt: new Date().toISOString() });

/** Records what reached the credential store, so a test can prove what was removed. */
const recordingStore = (): CredentialStore & { readonly removals: CredentialLocator[] } => {
  const removals: CredentialLocator[] = [];
  const held = new Map<string, string>();
  return {
    removals,
    put: async (locator, secret) => { held.set(locator.account, secret); },
    read: async (locator) => held.get(locator.account),
    present: async (locator) => held.has(locator.account),
    remove: async (locator) => { removals.push(locator); held.delete(locator.account); },
  };
};

/** These tests are about the lifecycle, not the network, so the outbound check is stubbed. */
const reachableUpstream = { listModels: async (): Promise<readonly string[]> => ["stub-model"] };

const ownerDatabase = () => {
  const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-lifecycle-"));
  return { directory, database: openOwnerDatabase(join(directory, "connect.sqlite")) };
};

/**
 * The catalogue rows in the database, not the ones a live connection still
 * offers. A reader that hides a disconnected connection's models would report
 * an empty catalogue whether or not the rows were ever removed, so it cannot
 * prove the removal.
 */
const storedCatalogueRows = (database: DatabaseSync): number =>
  Number((database.prepare("SELECT COUNT(*) AS stored FROM model_catalogue").get() as { stored: number }).stored);

const endpoint = "https://models.example/v1";

describe("a model connection", () => {
  it("makes a pinned model callable as part of the reviewed add", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, label: "Pinned model", modelKey: "stub-model", credential: { kind: "none" } }));

      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied", currentGeneration: 1 });
      expect(listCurrentModelRoutes(database.database)).toEqual([expect.objectContaining({
        routeId: "default",
        modelId: "stub-model",
        targets: [expect.objectContaining({ upstreamModelId: "stub-model" })],
      })]);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a requested model that the upstream did not advertise", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: { listModels: async () => ["other-model"] } });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, label: "requested-model", modelKey: "requested-model", credential: { kind: "none" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "rejected", reason: "verification_failed" });
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });
      expect(listCatalogueModels(database.database)).toHaveLength(0);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

/**
 * Ending a connection.
 *
 * A disconnect is the two-store write run backwards, and it has the same hazard:
 * a row and a credential can be torn apart. So each test below is one way that
 * can happen, with a positive control, and the one that matters most is the last
 * one: Connect must never call a disconnect done while the owner's key is still
 * in the credential store.
 */
describe("a connection the owner ends", () => {
  it("takes back what it offered and removes the key it named", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "api_key", value: "live-key" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied", currentGeneration: 1 });

      const connected = await owner.snapshot({ authorityId: "local" });
      expect(connected.models).toHaveLength(1);
      expect(listCatalogueModels(database.database)).toHaveLength(1);
      expect(storedCatalogueRows(database.database)).toBe(1);
      const connectionId = connected.models[0].connectionId;
      const locator = credentialLocator(connectionId, "api_key", 1);
      await expect(store.read(locator)).resolves.toBe("live-key");

      const ending = readyPlan(await owner.prepare({ kind: "disconnect", connectionId }));
      expect(ending.command).toEqual({ kind: "disconnect", connectionId });
      expect(ending.changeSummary.redactedChanges).toEqual([
        "disconnect vllm at models.example",
        `endpoint ${endpoint}`,
        // A Mac keeps the key in its keychain; Linux has no keychain and keeps it in the sealed file.
        `remove its API key from ${process.platform === "darwin" ? "the macOS credential store" : "the sealed credential file in Connect's data folder"}`,
        "your harnesses stop seeing the models it serves",
      ]);

      // The number that describes the whole authority moves forward, never back,
      // so a consumer that saw the connection cannot mistake this for an older
      // state.
      await expect(owner.apply(ending.planId, approve(ending))).resolves.toMatchObject({ status: "applied", planId: ending.planId, currentGeneration: 2 });
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });
      expect(listCatalogueModels(database.database)).toHaveLength(0);
      expect(storedCatalogueRows(database.database)).toBe(0);
      await expect(store.read(locator)).resolves.toBeUndefined();
      expect(store.removals).toEqual([{ kind: "api_key", account: locator.account }]);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("can be connected again afterwards, as a new connection", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "none" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied" });
      const first = (await owner.snapshot({ authorityId: "local" })).models[0].connectionId;

      const ending = readyPlan(await owner.prepare({ kind: "disconnect", connectionId: first }));
      await expect(owner.apply(ending.planId, approve(ending))).resolves.toMatchObject({ status: "applied" });

      // The record of the ended connection is still there, and it must not stand
      // between the owner and the upstream they want back.
      const again = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "none" } }));
      await expect(owner.apply(again.planId, approve(again))).resolves.toMatchObject({ status: "applied", currentGeneration: 3 });
      const reconnected = await owner.snapshot({ authorityId: "local" });
      expect(reconnected.models).toHaveLength(1);
      expect(reconnected.models[0].connectionId).not.toBe(first);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("answers a repeated disconnect from the database after a restart", async () => {
    const { directory, database } = ownerDatabase();
    const path = database.path;
    const store = recordingStore();
    let reopened = database;
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "api_key", value: "restart-key" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied" });
      const connectionId = (await owner.snapshot({ authorityId: "local" })).models[0].connectionId;

      const ending = readyPlan(await owner.prepare({ kind: "disconnect", connectionId }));
      const confirmation = approve(ending);
      const ended = await owner.apply(ending.planId, confirmation);
      expect(ended).toMatchObject({ status: "applied" });

      database.close();
      reopened = openOwnerDatabase(path);
      const restarted = createLocalConnections({ database: reopened.database, credentials: store, probe: reachableUpstream });
      // The plan is gone from memory, so only the database can answer, and it
      // must answer with the same outcome rather than a second removal.
      await expect(restarted.apply(ending.planId, confirmation)).resolves.toEqual(ended);
      expect(store.removals).toHaveLength(1);
      await expect(restarted.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });

      // A change made after that disconnect does not move the number the
      // disconnect was given. Its answer is its own, not a reading of the
      // authority whenever the owner happens to ask again.
      const later = readyPlan(await restarted.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://later.example/v1", credential: { kind: "none" } }));
      await expect(restarted.apply(later.planId, approve(later))).resolves.toMatchObject({ status: "applied", currentGeneration: 3 });
      await expect(restarted.apply(ending.planId, confirmation)).resolves.toMatchObject({ status: "applied", currentGeneration: 2 });
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("is not called done while the owner's key is still stored", async () => {
    const { directory, database } = ownerDatabase();
    const held = new Map<string, string>();
    let locked = false;
    const store: CredentialStore = {
      put: async (locator, secret) => { held.set(locator.account, secret); },
      read: async (locator) => held.get(locator.account),
      present: async (locator) => held.has(locator.account),
      remove: async (locator) => {
        if (locked) throw new Error("keychain is locked");
        held.delete(locator.account);
      },
    };
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "api_key", value: "stuck-key" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied" });
      const connectionId = (await owner.snapshot({ authorityId: "local" })).models[0].connectionId;
      const locator = credentialLocator(connectionId, "api_key", 1);

      locked = true;
      const ending = readyPlan(await owner.prepare({ kind: "disconnect", connectionId }));
      const confirmation = approve(ending);
      await expect(owner.apply(ending.planId, confirmation)).resolves.toEqual({ schema: "ConnectionResultV1", planId: ending.planId, status: "rejected", reason: "apply_failed" });
      // The connection is over either way: nothing can reach it and nothing it
      // served is offered. What is not done is the removal, and the owner is
      // told exactly that.
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });
      expect(storedCatalogueRows(database.database)).toBe(0);
      await expect(store.read(locator)).resolves.toBe("stuck-key");

      // Every retry while the store stays locked gets that same answer. One
      // plan collecting a different reason on each attempt would tell the owner
      // the request was never made, or was never theirs.
      await expect(owner.apply(ending.planId, confirmation)).resolves.toEqual({ schema: "ConnectionResultV1", planId: ending.planId, status: "rejected", reason: "apply_failed" });
      await expect(owner.apply(ending.planId, confirmation)).resolves.toEqual({ schema: "ConnectionResultV1", planId: ending.planId, status: "rejected", reason: "apply_failed" });

      locked = false;
      await expect(owner.apply(ending.planId, confirmation)).resolves.toMatchObject({ status: "applied", planId: ending.planId });
      await expect(store.read(locator)).resolves.toBeUndefined();
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses to end something that is not a connection", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      await expect(owner.prepare({ kind: "disconnect", connectionId: "not-a-connection" })).resolves.toMatchObject({ status: "rejected", reason: "invalid_command" });

      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "none" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied" });
      const connectionId = (await owner.snapshot({ authorityId: "local" })).models[0].connectionId;
      const ending = readyPlan(await owner.prepare({ kind: "disconnect", connectionId }));
      await expect(owner.apply(ending.planId, approve(ending))).resolves.toMatchObject({ status: "applied" });

      // A connection that has already been ended is not there to be ended again.
      await expect(owner.prepare({ kind: "disconnect", connectionId })).resolves.toMatchObject({ status: "rejected", reason: "invalid_command" });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("will not remove material the row does not own, and does not call that done", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "api_key", value: "not-yours" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied" });
      const connectionId = (await owner.snapshot({ authorityId: "local" })).models[0].connectionId;
      const mine = credentialLocator(connectionId, "api_key", 1);

      // A locator is derived from the row's own identity, so a row naming
      // another is one nothing in this build wrote.
      database.database.exec(`UPDATE model_connections SET credential_locator = '${"a".repeat(64)}' WHERE connection_id = '${connectionId}'`);
      const ending = readyPlan(await owner.prepare({ kind: "disconnect", connectionId }));
      await expect(owner.apply(ending.planId, approve(ending))).resolves.toEqual({ schema: "ConnectionResultV1", planId: ending.planId, status: "rejected", reason: "apply_failed" });

      // Nothing was removed, the marker that says so is still there, and the
      // owner was not told otherwise.
      expect(store.removals).toEqual([]);
      await expect(store.read(mine)).resolves.toBe("not-yours");
      const left = database.database.prepare("SELECT lifecycle_state AS state, credential_locator AS locator FROM model_connections WHERE connection_id = ?").get(connectionId) as { state: string; locator: string | null };
      expect(left).toEqual({ state: "disconnected", locator: "a".repeat(64) });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not come back from a database restored from before it ended", async () => {
    const { directory, database } = ownerDatabase();
    const path = database.path;
    const backup = `${path}.backup`;
    const store = recordingStore();
    let reopened = database;
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "api_key", value: "old-key" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied" });
      const connectionId = (await owner.snapshot({ authorityId: "local" })).models[0].connectionId;
      database.close();
      copyFileSync(path, backup);

      reopened = openOwnerDatabase(path);
      const ending2 = createLocalConnections({ database: reopened.database, credentials: store, probe: reachableUpstream });
      const ending = readyPlan(await ending2.prepare({ kind: "disconnect", connectionId }));
      await expect(ending2.apply(ending.planId, approve(ending))).resolves.toMatchObject({ status: "applied" });
      reopened.close();

      // The owner restores the machine from a copy taken while the connection
      // was live. The row says connected and names a key that is not there.
      copyFileSync(backup, path);
      reopened = openOwnerDatabase(path);
      const restarted = createLocalConnections({ database: reopened.database, credentials: store, probe: reachableUpstream });
      await expect(restarted.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });
      expect(storedCatalogueRows(reopened.database)).toBe(0);

      // The ending was Connect's own housekeeping, so it does not answer for
      // the owner's plan. A repeat of the confirmation that added this
      // connection is told the change is not on screen, rather than told it
      // applied at a revision the first answer never carried.
      await expect(restarted.apply(added.planId, approve(added))).resolves.toEqual({ schema: "ConnectionResultV1", planId: added.planId, status: "rejected", reason: "invalid_confirmation" });
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses to work from a database that is not the file at the configured path, and tries again when it is", async () => {
    const { directory, database } = ownerDatabase();
    const path = database.path;
    const held = new Map<string, string>();
    const store: CredentialStore = {
      put: async (locator, secret) => { held.set(locator.account, secret); },
      read: async (locator) => held.get(locator.account),
      present: async (locator) => held.has(locator.account),
      remove: async (locator) => { held.delete(locator.account); },
    };
    let reopened = database;
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "api_key", value: "removed-later" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied" });
      database.close();
      // The material the row names is gone, so recovery has an ending to write.
      held.clear();

      let sameFile = false;
      reopened = openOwnerDatabase(path);
      const restarted = createLocalConnections({
        database: reopened.database,
        credentials: store,
        probe: reachableUpstream,
        verifyDatabaseIdentity: () => { if (!sameFile) throw new Error("the connectd database is no longer the file at the configured path"); },
      });

      // A write to the wrong file is refused, and refusing it is not the same
      // as having nothing to write. Answering from the handle that is open
      // would hand the owner a connection this pass had not finished judging.
      await expect(restarted.snapshot({ authorityId: "local" })).rejects.toThrow(/configured path/);

      // The pass did not happen, so it is not stepped over. Once the database
      // is the file it should be, the same call ends the connection.
      sameFile = true;
      await expect(restarted.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps a connection whose credential store cannot answer", async () => {
    const { directory, database } = ownerDatabase();
    const path = database.path;
    const held = new Map<string, string>();
    let answering = true;
    const store: CredentialStore = {
      put: async (locator, secret) => { held.set(locator.account, secret); },
      read: async (locator) => held.get(locator.account),
      present: async (locator) => { if (!answering) throw new Error("keychain is locked"); return held.has(locator.account); },
      remove: async (locator) => { held.delete(locator.account); },
    };
    let reopened = database;
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const added = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "api_key", value: "still-mine" } }));
      await expect(owner.apply(added.planId, approve(added))).resolves.toMatchObject({ status: "applied" });
      database.close();

      // A store that cannot say is not a store saying no. Ending the owner's
      // connection because the keychain was locked would lose them the
      // connection and the reason for it at once.
      answering = false;
      reopened = openOwnerDatabase(path);
      const restarted = createLocalConnections({ database: reopened.database, credentials: store, probe: reachableUpstream });
      const kept = await restarted.snapshot({ authorityId: "local" });
      expect(kept.models).toHaveLength(1);
      expect(kept.models[0].enabled).toBe(true);
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a plan made against a state that only looks like the one it is applied to", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      // Made against an authority with nothing in it.
      const waiting = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "none" } }));

      const other = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://other.example/v1", credential: { kind: "none" } }));
      await expect(owner.apply(other.planId, approve(other))).resolves.toMatchObject({ status: "applied" });
      const connectionId = (await owner.snapshot({ authorityId: "local" })).models[0].connectionId;
      const ending = readyPlan(await owner.prepare({ kind: "disconnect", connectionId }));
      await expect(owner.apply(ending.planId, approve(ending))).resolves.toMatchObject({ status: "applied" });

      // The rows are back to none, so what the plan was shown looks unchanged.
      // The authority is two changes older, and the owner approved the older one.
      await expect(owner.apply(waiting.planId, approve(waiting))).resolves.toMatchObject({ status: "rejected", reason: "generation_conflict" });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps a database whose endpoint index would block that upstream out", () => {
    const { directory, database } = ownerDatabase();
    try {
      // Control: the schema this build writes passes its own check.
      expect(() => verifyOwnerSchema(database.database, latestSchemaVersion)).not.toThrow();
      // Pooled model accounts share an upstream, so a unique endpoint index would block the second account.
      database.database.exec("DROP INDEX model_connections_endpoint");
      database.database.exec("CREATE UNIQUE INDEX model_connections_endpoint ON model_connections (endpoint)");
      expect(() => verifyOwnerSchema(database.database, latestSchemaVersion)).toThrow(/is not non-unique/);
      database.database.exec("DROP INDEX model_connections_endpoint");
      database.database.exec("CREATE INDEX model_connections_endpoint ON model_connections (endpoint)");
      expect(() => verifyOwnerSchema(database.database, latestSchemaVersion)).toThrow(/applies where there is no condition/);

      // A condition of the wrong shape is still a condition. The check reads the condition, so it is refused too.
      database.database.exec("DROP INDEX model_connections_endpoint");
      database.database.exec("CREATE INDEX model_connections_endpoint ON model_connections (endpoint) WHERE lifecycle_state = 'disconnected'");
      expect(() => verifyOwnerSchema(database.database, latestSchemaVersion)).toThrow(/applies where lifecycle_state = 'disconnected'/);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("an OAuth connection", () => {
  it("does not reconcile an in-progress OAuth operation again during ordinary status reads", async () => {
    const { directory, database } = ownerDatabase();
    const credentials = recordingStore();
    let reconciliations = 0;
    const oauth: OAuthOperations = {
      begin: async () => ({ status: "authorization_pending", operationId: "oauth-status", provider: "google", expiresAt: "2030-01-01T00:00:00.000Z", authorizationUrl: "https://accounts.example/authorize?state=redacted" }),
      complete: async () => ({ status: "rejected", reason: "invalid_callback" }),
      completeByState: async () => ({ status: "rejected", reason: "invalid_callback" }),
      pendingSubscriptionProfiles: () => [],
      status: async () => ({ status: "authorization_pending", operationId: "oauth-status", provider: "google", expiresAt: "2030-01-01T00:00:00.000Z" }),
      statusForConnection: async () => ({ status: "authorization_pending", operationId: "oauth-status", provider: "google", expiresAt: "2030-01-01T00:00:00.000Z" }),
      challengeForConnection: async () => undefined,
      maintain: async () => ({ status: "current" }),
      reconcileExpiredAuthorizations: async () => undefined,
      reconcile: async () => { reconciliations += 1; },
    };
    try {
      const owner = createLocalConnections({ database: database.database, credentials, oauth });
      await owner.snapshot({ authorityId: "local" });
      await owner.snapshot({ authorityId: "local" });
      expect(reconciliations).toBe(1);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("makes a separate OAuth delivery origin explicit in the bound owner plan", async () => {
    const { directory, database } = ownerDatabase();
    const credentials = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials });
      const plan = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "openapi", source: "https://raw.githubusercontent.example/graph/openapi.yaml", credential: { kind: "oauth", provider: "Microsoft Graph", authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize", tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token", clientId: "owner-client", scopes: ["offline_access", "User.Read"], deliveryAudience: "https://graph.microsoft.com" } }));
      expect(plan.command).toMatchObject({ credential: { kind: "oauth", provider: "Microsoft Graph", deliveryAudience: "https://graph.microsoft.com" } });
      expect(plan.changeSummary.redactedChanges).toContain("send the OAuth grant only to https://graph.microsoft.com");
      await expect(owner.prepare({ kind: "add_tool_source", protocol: "openapi", source: "https://raw.githubusercontent.example/graph/openapi.yaml", credential: { kind: "oauth", provider: "Microsoft Graph", authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize", tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token", clientId: "owner-client", scopes: ["offline_access", "User.Read"], deliveryAudience: "https://graph.microsoft.com/v1.0" } })).resolves.toMatchObject({ status: "rejected", reason: "invalid_command" });
      const oversizedOrigin = `https://${"a".repeat(63)}.${"b".repeat(63)}.example`;
      await expect(owner.prepare({ kind: "add_tool_source", protocol: "openapi", source: "https://raw.githubusercontent.example/graph/openapi.yaml", credential: { kind: "oauth", provider: "Microsoft Graph", authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize", tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token", clientId: "owner-client", scopes: ["offline_access", "User.Read"], deliveryAudience: oversizedOrigin } })).resolves.toMatchObject({ status: "rejected", reason: "invalid_command" });
    } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("durably cancels staged OAuth after restart and after provider denial", async () => {
    const { directory, database } = ownerDatabase();
    const credentials = recordingStore();
    let connectionId = "";
    let operationStatus: "authorization_pending" | "failed" = "authorization_pending";
    let cancellations = 0;
    const challenge = { status: "authorization_pending" as const, operationId: "oauth-cancel", provider: "google", subscriptionProfile: "generic_oauth" as const, expiresAt: "2030-01-01T00:00:00.000Z", authorizationUrl: "https://accounts.example/authorize?state=cancel" };
    const oauth: OAuthOperations = {
      begin: async (request) => { connectionId = request.connectionId ?? ""; return challenge; },
      complete: async () => ({ status: "rejected", reason: "invalid_callback" }),
      completeByState: async () => ({ status: "rejected", reason: "invalid_callback" }),
      pendingSubscriptionProfiles: () => [],
      status: async () => operationStatus === "failed" ? { status: "failed", operationId: "oauth-cancel", provider: "google", subscriptionProfile: "generic_oauth", reason: "provider_denied" } : challenge,
      statusForConnection: async (id) => id === connectionId ? (operationStatus === "failed" ? { status: "failed", operationId: "oauth-cancel", provider: "google", subscriptionProfile: "generic_oauth", reason: "provider_denied" } : challenge) : { status: "rejected", reason: "unknown_operation" },
      challengeForConnection: async (id) => id === connectionId && operationStatus === "authorization_pending" ? challenge : undefined,
      cancelAuthorization: async () => { cancellations += 1; },
      maintain: async () => ({ status: "current" }),
      reconcileExpiredAuthorizations: async () => undefined,
      reconcile: async () => undefined,
    };
    try {
      const owner = createLocalConnections({ database: database.database, credentials, oauth, oauthRedirectUri: "http://127.0.0.1:46321/oauth/callback", toolProbe: { discoverTools: async () => ({ serverLabel: "Tools", protocolVersion: "2025-03-26", tools: [] }) } });
      const plan = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "mcp", source: "https://tools.example/mcp", credential: { kind: "oauth", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client", scopes: ["profile"], deliveryAudience: "https://api.example" } }));
      await expect(owner.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "authorization_pending" });
      const denied = await owner.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "deny", confirmationContext: "conformance", confirmedAt: new Date().toISOString() })); expect(denied).toEqual({ schema: "ConnectionResultV1", status: "rejected", planId: plan.planId, reason: "owner_denied" });
      expect(cancellations).toBe(1);
      expect(await owner.snapshot({ authorityId: "local" })).toMatchObject({ status: "empty" });

      const second = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "mcp", source: "https://tools.example/mcp", credential: { kind: "oauth", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client", scopes: ["profile"], deliveryAudience: "https://api.example" } }));
      await expect(owner.apply(second.planId, approve(second))).resolves.toMatchObject({ status: "authorization_pending" });
      operationStatus = "failed";
      const secondDenied = await owner.apply(second.planId, createOwnerConfirmation({ planId: second.planId, planDigest: second.planDigest, decision: "deny", confirmationContext: "conformance", confirmedAt: new Date().toISOString() })); expect(secondDenied).toMatchObject({ status: "rejected", reason: "owner_denied" });
      expect(cancellations).toBeGreaterThanOrEqual(1);
    } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("returns one durable browser challenge, then settles that same staged source after the callback", async () => {
    const { directory, database } = ownerDatabase();
    const held = new Map<string, string>();
    const credentials: CredentialStore = { put: async (locator, value) => { held.set(locator.account, value); }, read: async (locator) => held.get(locator.account), present: async (locator) => held.has(locator.account), remove: async (locator) => { held.delete(locator.account); } };
    let complete = false;
    let begins = 0;
    let maintenance = 0;
    const challenge = { status: "authorization_pending" as const, operationId: "oauth-1", provider: "google", expiresAt: "2030-01-01T00:00:00.000Z", authorizationUrl: "https://accounts.example/authorize?state=redacted" };
    let connectionId = "";
    const oauth: OAuthOperations = {
      begin: async (request) => { begins += 1; connectionId = request.connectionId ?? ""; await credentials.put(request.grantLocator!, JSON.stringify({ accessToken: "oauth-access-token" })); return challenge; },
      complete: async () => ({ status: "rejected", reason: "invalid_callback" }), completeByState: async () => ({ status: "rejected", reason: "invalid_callback" }),
      pendingSubscriptionProfiles: () => [],
      status: async () => complete ? { status: "succeeded", operationId: "oauth-1", provider: "google" } : challenge,
      statusForConnection: async (id) => id === connectionId && complete ? { status: "succeeded", operationId: "oauth-1", provider: "google" } : challenge,
      challengeForConnection: async (id) => id === connectionId && !complete ? challenge : undefined,
      maintain: async () => { maintenance += 1; return { status: "current" as const }; },
      ownClientId: async () => undefined,
      reconcileExpiredAuthorizations: async () => undefined,
      reconcile: async () => undefined,
    };
    const observed: string[] = [];
    try {
      const owner = createLocalConnections({ database: database.database, credentials, oauth, oauthRedirectUri: "http://127.0.0.1:46321/oauth/callback", toolProbe: { discoverTools: async (_source, secret) => { observed.push(secret ?? ""); return { serverLabel: "Tools", protocolVersion: "2025-03-26", tools: [{ operationKey: "read", label: "read", description: "read", inputSchema: "{\"type\":\"object\"}", deliveryRecipe: "{}" }] }; } } });
      const plan = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "mcp", source: "https://tools.example/mcp", credential: { kind: "oauth", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client", scopes: ["profile"], deliveryAudience: "https://api.example" } }));
      await expect(owner.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "authorization_pending", operationId: "oauth-1" });
      await expect(owner.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "authorization_pending", operationId: "oauth-1" });
      expect(begins).toBe(1);
      // The original prepared plan is intentionally in-memory, but an OAuth
      // approval has already become durable: the staging row names the exact
      // operation. Restarting therefore resumes that one operation instead of
      // claiming the plan disappeared or beginning a second authorization.
      database.close();
      const reopened = openOwnerDatabase(join(directory, "connect.sqlite"));
      const restarted = createLocalConnections({ database: reopened.database, credentials, oauth, oauthRedirectUri: "http://127.0.0.1:46321/oauth/callback", toolProbe: { discoverTools: async (_source, secret) => { observed.push(secret ?? ""); return { serverLabel: "Tools", protocolVersion: "2025-03-26", tools: [{ operationKey: "read", label: "read", description: "read", inputSchema: "{\"type\":\"object\"}", deliveryRecipe: "{}" }] }; } } });
      await expect(restarted.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "authorization_pending", operationId: "oauth-1" });
      expect(begins).toBe(1);
      complete = true;
      await expect(restarted.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "applied" });
      expect(observed).toEqual(["oauth-access-token"]);
      await expect(restarted.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "ready", toolSources: [{ label: "tools.example" }] });
      const connected = listToolConnections(reopened.database)[0];
      if (connected === undefined) throw new Error("OAuth source was not published");
      expect(connected.accountLabel).toBe("oauth:https://api.example");
      await expect(readConnectionSecret(credentials, connected)).resolves.toBe("oauth-access-token");
      const delivered: string[] = [];
      const catalogue = createLocalCatalogue({ database: reopened.database, credentials, oauth, toolPolicy: () => "allow", protocolRegistry: createProtocolRegistry({ mcp: {
        discoverTools: async () => ({ serverLabel: "Tools", protocolVersion: "2025-03-26", tools: [] }),
        callTool: async (_source, secret) => { delivered.push(secret ?? ""); return { outcome: "answered", result: { ok: true } }; },
      } }) });
      await expect(catalogue.invoke({ schema: "InvocationRequestV1", attachmentId: "agent-oauth", clientRequestId: "oauth-maintain", catalogueRevision: currentAuthorityRevision(reopened.database), address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: connected.connectionId, connectionGeneration: connected.generation, resourceKind: "tool", operationKey: "read" }, input: {} })).resolves.toMatchObject({ status: "completed" });
      expect(maintenance).toBe(1);
      expect(delivered).toEqual(["oauth-access-token"]);
      reopened.close();
    } finally { try { database.close(); } catch { /* closed for restart */ } rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("the injected protocol registry", () => {
  it("binds an MCP-advertised app resource to an immutable catalogue bundle and refreshes it as a source revision", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    const artifacts = createArtifactStore(database.database, join(directory, "artifacts"));
    let html = "<!doctype html><button>first</button>";
    const protocols = createProtocolRegistry({ mcp: {
      discoverTools: async () => ({
        serverLabel: "App source",
        protocolVersion: "2025-06-18",
        tools: [{
          operationKey: "show_dashboard",
          label: "Show dashboard",
          description: "Shows a dashboard",
          inputSchema: "{}",
          appResource: { uri: "ui://source/dashboard.html", mediaType: "text/html; charset=utf-8", bytes: Buffer.from(html, "utf8") },
        }],
      }),
    } });
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream, protocolRegistry: protocols, artifacts });
      const plan = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "mcp", source: "https://tools.example/mcp", credential: { kind: "none" } }));
      await expect(owner.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "applied" });

      const first = listCatalogueTools(database.database)[0];
      expect(first?.appArtifactId).toMatch(/^[0-9a-f-]{36}$/);
      const firstApp = first?.appArtifactId === undefined ? undefined : readMcpAppArtifact(artifacts, first.appArtifactId);
      expect(firstApp).toMatchObject({ html, declaredArtifactIds: expect.any(Array) });
      expect(firstApp?.declaredArtifactIds).toHaveLength(1);
      expect(Number((database.database.prepare("SELECT COUNT(*) AS total FROM artifacts").get() as { total: number }).total)).toBe(2);

      const initialRevision = currentAuthorityRevision(database.database);
      html = "<!doctype html><button>second</button>";
      await createToolSourceMaintenance({ database: database.database, credentials: store, protocols, artifacts }).run();

      const refreshed = listCatalogueTools(database.database)[0];
      expect(currentAuthorityRevision(database.database)).toBeGreaterThan(initialRevision);
      expect(refreshed?.appArtifactId).not.toBe(first?.appArtifactId);
      expect(refreshed?.appArtifactId === undefined ? undefined : readMcpAppArtifact(artifacts, refreshed.appArtifactId)?.html).toBe(html);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("revalidates a persisted source immediately when the owner restarts", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    let reachable = true;
    const protocols = createProtocolRegistry({ openapi: {
      discoverTools: async () => reachable ? {
        serverLabel: "Restarted API", protocolVersion: "3.1",
        tools: [{ operationKey: "read", label: "Read", description: "A complete source", inputSchema: "{}", deliveryRecipe: "{}" }],
      } : undefined,
    } });
    let restarted: ReturnType<typeof createLocalConnections> | undefined;
    const eventually = async (message: string): Promise<void> => {
      const deadline = Date.now() + 500;
      while (Date.now() < deadline) {
        if (restarted !== undefined && (await restarted.snapshot({ authorityId: "local" })).status === "degraded") return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(message);
    };
    const clock = createBackgroundClock();
    try {
      const first = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream, protocolRegistry: protocols });
      const plan = readyPlan(await first.prepare({ kind: "add_tool_source", protocol: "openapi", source: "https://api.example/openapi.json", credential: { kind: "none" } }));
      await expect(first.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "applied" });
      reachable = false;
      restarted = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream, protocolRegistry: protocols, sourceRefresh: { clock, everyMs: 60_000 } });
      await eventually("a persisted unreachable source was not revalidated promptly after restart");
      expect(listCatalogueTools(database.database).map((tool) => tool.operationKey)).toEqual(["read"]);
    } finally { await clock.stop(); database.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("keeps the last complete source while unavailable, then atomically publishes a changed revision", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    let state: "available" | "unavailable" | "changed" = "available";
    const protocols = createProtocolRegistry({ openapi: {
      discoverTools: async () => state === "unavailable" ? undefined : {
        serverLabel: "Revisioned API", protocolVersion: "3.1",
        tools: state === "available"
          ? [{ operationKey: "before", label: "Before", description: "The original complete source", inputSchema: "{}", deliveryRecipe: "{}" }]
          : [{ operationKey: "after", label: "After", description: "The next complete source", inputSchema: "{}", deliveryRecipe: "{}" }],
      },
    } });
    const eventually = async <T>(action: () => Promise<T | undefined>, message: string): Promise<T> => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) { const found = await action(); if (found !== undefined) return found; await new Promise((resolve) => setTimeout(resolve, 5)); }
      throw new Error(message);
    };
    const clock = createBackgroundClock();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream, protocolRegistry: protocols, sourceRefresh: { clock, everyMs: 5 } });
      const plan = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "openapi", source: "https://api.example/openapi.json", credential: { kind: "none" } }));
      await expect(owner.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "applied" });
      const originalRevision = currentAuthorityRevision(database.database);
      const source = listToolConnections(database.database)[0];
      if (source === undefined) throw new Error("source was not connected");
      const catalogue = createLocalCatalogue({ database: database.database, credentials: store, protocolRegistry: protocols, toolPolicy: () => "allow" });

      state = "unavailable";
      await eventually(async () => (await owner.snapshot({ authorityId: "local" })).status === "degraded" ? true : undefined, "source outage was not surfaced");
      expect(listCatalogueTools(database.database).map((tool) => tool.operationKey)).toEqual(["before"]);
      await expect(catalogue.search({ resourceKind: "tool" })).resolves.toMatchObject({ status: "degraded", authorityRevision: originalRevision, items: [{ address: { operationKey: "before" } }] });

      state = "changed";
      await eventually(async () => currentAuthorityRevision(database.database) > originalRevision ? true : undefined, "changed source was not published as a new revision");
      expect(listToolConnections(database.database)[0]).toMatchObject({ connectionId: source.connectionId, generation: source.generation, lifecycleState: "connected" });
      expect(listCatalogueTools(database.database).map((tool) => tool.operationKey)).toEqual(["after"]);
      await expect(catalogue.search({ resourceKind: "tool" })).resolves.toMatchObject({ status: "ready", items: [{ address: { operationKey: "after" } }] });
    } finally { await clock.stop(); database.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("lets Connections own an OpenAPI-shaped source lifecycle while the adapter only discovers operations", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    const calls: Array<{ source: string; secret: string | undefined }> = [];
    const deliveries: Array<{ operationKey: string; deliveryRecipe: string | undefined; input: Readonly<Record<string, unknown>> }> = [];
    const protocols = createProtocolRegistry({
      openapi: {
        discoverTools: async (source, secret) => {
          calls.push({ source, secret });
          return { serverLabel: "Example API", protocolVersion: "openapi-3.1", tools: [{ operationKey: "pets.list", label: "List pets", description: "Lists pets", inputSchema: "{\"type\":\"object\"}", deliveryRecipe: "{\"schema\":\"FakeOpenApiDeliveryV1\"}" }] };
        },
        callTool: async (_source, _secret, operationKey, deliveryRecipe, input) => {
          deliveries.push({ operationKey, deliveryRecipe, input });
          return { outcome: "answered", result: { pets: [] } };
        },
      },
    });
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream, protocolRegistry: protocols });
      const plan = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "openapi", source: "https://api.example/openapi.json", credential: { kind: "api_key", value: "owner-key" } }));
      await expect(owner.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "applied" });
      expect(calls).toEqual([{ source: "https://api.example/openapi.json", secret: "owner-key" }]);
      expect(listToolConnections(database.database)).toMatchObject([{ protocol: "openapi" }]);
      expect(listCatalogueTools(database.database).map((row) => [row.operationKey, row.deliveryRecipe])).toEqual([["pets.list", "{\"schema\":\"FakeOpenApiDeliveryV1\"}"]]);
      const connection = listToolConnections(database.database)[0];
      if (connection === undefined) throw new Error("tool connection was not published");
      const catalogue = createLocalCatalogue({ database: database.database, credentials: store, protocolRegistry: protocols, toolPolicy: () => "allow" });
      await expect(catalogue.invoke({
        schema: "InvocationRequestV1", attachmentId: "agent-1", clientRequestId: "openapi-1", catalogueRevision: currentAuthorityRevision(database.database),
        address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: "pets.list" }, input: { limit: 10 },
      })).resolves.toMatchObject({ status: "completed" });
      expect(deliveries).toEqual([{ operationKey: "pets.list", deliveryRecipe: "{\"schema\":\"FakeOpenApiDeliveryV1\"}", input: { limit: 10 } }]);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("allows two owner accounts to connect the same source URL independently", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    const protocols = createProtocolRegistry({ openapi: { discoverTools: async () => ({ serverLabel: "Shared API", protocolVersion: "3.1", tools: [{ operationKey: "pets.list", label: "List", description: "", inputSchema: "{}", deliveryRecipe: "{}" }] }) } });
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream, protocolRegistry: protocols });
      const first = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "openapi", source: "https://api.example/openapi.json", label: "Personal", credential: { kind: "api_key", value: "personal-key" } }));
      await expect(owner.apply(first.planId, approve(first))).resolves.toMatchObject({ status: "applied" });
      const second = readyPlan(await owner.prepare({ kind: "add_tool_source", protocol: "openapi", source: "https://api.example/openapi.json", label: "Work", credential: { kind: "api_key", value: "work-key" } }));
      await expect(owner.apply(second.planId, approve(second))).resolves.toMatchObject({ status: "applied" });
      expect(listToolConnections(database.database).map((connection) => connection.label)).toEqual(["Personal", "Work"]);
    } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
  });
});
