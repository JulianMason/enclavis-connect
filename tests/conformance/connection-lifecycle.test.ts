import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { latestSchemaVersion, verifyOwnerSchema } from "../../packages/connect/src/internal/persistence/migrations.js";
import { listCatalogueModels } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import type { ConnectionPlanV1 } from "../../packages/connect/src/contracts/types.js";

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
        "remove its API key from the macOS credential store",
        "your agents stop seeing the models it serves",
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

  it("keeps a database whose endpoint index would block that upstream out", () => {
    const { directory, database } = ownerDatabase();
    try {
      // Control: the schema this build writes passes its own check.
      expect(() => verifyOwnerSchema(database.database, latestSchemaVersion)).not.toThrow();
      database.database.exec("DROP INDEX model_connections_endpoint");
      database.database.exec("CREATE UNIQUE INDEX model_connections_endpoint ON model_connections (endpoint)");
      expect(() => verifyOwnerSchema(database.database, latestSchemaVersion)).toThrow(/applies to every row/);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
