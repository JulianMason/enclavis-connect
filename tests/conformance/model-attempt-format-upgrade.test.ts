import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { insertModelRouteGeneration } from "../../packages/connect/src/internal/persistence/model-route-store.js";
import { insertStagedModelConnection, settleStagedModelConnection } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { admitModelInvocation, beginInvocation, currentModelAttempt, markModelOutputStarted, replayInvocation, settleModelInvocation, type ModelAttemptFactV1, type ProviderNoEffectFactV1 } from "../../packages/connect/src/internal/persistence/invocation-store.js";
import { latestSchemaVersion, MIGRATION_CHAIN, migrateOwnerDatabase, verifyOwnerSchema } from "../../packages/connect/src/internal/persistence/migrations.js";

const at = "2026-09-04T21:00:00.000Z";
const id = (value: string): string => createHash("sha256").update(value).digest("hex");
type InvalidProviderNoEffectFixture = { readonly schema: "ProviderNoEffectEvidenceV1"; readonly provider: string; readonly dialect: string; readonly code: string; readonly source: "structured_error_code" };
type AttemptFixture = Omit<ModelAttemptFactV1, "status" | "settledAt" | "outputStartedAt" | "terminalClass" | "providerRequestId" | "usage" | "providerStatus" | "providerNoEffect" | "affinityDigest" | "affinityExpiresAt"> & {
  readonly status: ModelAttemptFactV1["status"];
  readonly settledAt?: string;
  readonly outputStartedAt?: string;
  readonly terminalClass?: ModelAttemptFactV1["terminalClass"];
  readonly providerRequestId?: string;
  readonly usage?: ModelAttemptFactV1["usage"];
  readonly providerStatus?: number;
  readonly providerNoEffect?: ProviderNoEffectFactV1 | InvalidProviderNoEffectFixture;
  readonly affinityDigest?: string;
  readonly affinityExpiresAt?: string;
};
type AttemptOverrides = Partial<Omit<AttemptFixture, "schema" | "attempt" | "attemptId" | "connectionId" | "connectionGeneration" | "upstreamModelId" | "admittedAt" | "outputStarted">>;
const leaseAttempt = (invocationId: string, attempt = 0, overrides: AttemptOverrides = {}): AttemptFixture => ({
  schema: "ModelAttemptFactV1",
  attempt,
  attemptId: id(`${invocationId}:${attempt}`),
  status: "admitted",
  connectionId: "connection",
  connectionGeneration: 1,
  upstreamModelId: "model",
  admittedAt: at,
  outputStarted: false,
  ...overrides,
});
const insertLeaseInvocation = (database: DatabaseSync, key: string, attempts: readonly AttemptFixture[], lifecycle: "dispatching" | "effect_unknown" = "dispatching"): string => {
  const invocationId = id(`lease-${key}`);
  database.prepare("INSERT INTO invocations (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, policy_context, lifecycle_state, reconciliation_id, effect_reason, created_at, updated_at) VALUES (?, 'attachment', ?, 'model://route/model', 1, ?, 'route', 1, 'connection', 1, 'model', ?, 'no_toolkit', ?, ?, ?, ?, ?)").run(invocationId, `lease-${key}`, id(invocationId + ":input"), JSON.stringify(attempts), lifecycle, lifecycle === "effect_unknown" ? invocationId : null, lifecycle === "effect_unknown" ? "process_crash" : null, at, at);
  database.prepare("UPDATE invocations SET model_attempt_format = 'lease_v1' WHERE invocation_id = ?").run(invocationId);
  return invocationId;
};

const createSchema53 = (path = ":memory:"): DatabaseSync => {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA foreign_keys = ON");
  // The predecessor fixture is the repository's own schema-53 prefix. The
  // bytes written below intentionally use the legacy empty-attempt shape that
  // the declared 77ec65fe release-hardening baseline emitted.
  // One transaction: on a file each statement would otherwise flush to disk on its own.
  database.exec("BEGIN");
  for (const step of MIGRATION_CHAIN) {
    if (step.version > 53) break;
    for (const statement of step.statements) database.exec(statement);
  }
  database.exec("PRAGMA user_version = 53");
  database.exec("COMMIT");
  return database;
};

const predecessorIdentity = (invocationId: string, clientRequestId: string) => ({
  invocationId,
  request: { attachmentId: "attachment", clientRequestId, catalogueRevision: 1 },
  resourceAddress: "model://route/model",
  inputDigest: id(invocationId + ":input"),
  requestInline: "prompt",
  policyContext: "no_toolkit",
});
const preparePredecessorWriters = (database: DatabaseSync): void => {
  insertStagedModelConnection(database, { connectionId: "connection", provider: "OpenAI", endpoint: "https://example.test", label: "Connection", modelKey: "model", enabled: true, generation: 1, lifecycleState: "staging", credentialKind: "none", subscriptionProfile: "generic_oauth", wireProfile: "openai_compatible", planId: "connection-plan", planDigest: id("connection-plan"), revision: 1 }, at);
  settleStagedModelConnection(database, "connection", at);
  insertModelRouteGeneration(database, { schema: "ModelRouteV1", routeId: "route", generation: 1, revision: 1, label: "Route", modelId: "model", targets: [{ schema: "ModelRouteTargetV1", connectionId: "connection", connectionGeneration: 1, upstreamModelId: "model", label: "Model" }], policy: { schema: "ModelRoutePolicyV1", strategy: "direct", maxPhysicalAttempts: 1, substitution: "exact_model", affinity: { enabled: true, ttlSeconds: 60 } }, planId: "route-plan", planDigest: id("route-plan"), lifecycleState: "active" }, at);
};
const insertPredecessor = (database: DatabaseSync, key: string, lifecycle: "accepted" | "dispatching" = "dispatching"): string => {
  const invocationId = id(`predecessor-${key}`);
  const clientRequestId = `predecessor-${key}`;
  const identity = predecessorIdentity(invocationId, clientRequestId);
  database.prepare("INSERT INTO invocations (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, request_inline, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'route', 1, 'connection', 1, 'model', '[]', ?, ?, NULL, NULL, ?, ?, ?)").run(invocationId, identity.request.attachmentId, identity.request.clientRequestId, identity.resourceAddress, identity.request.catalogueRevision, identity.inputDigest, identity.requestInline, identity.policyContext, lifecycle, at, at);
  return invocationId;
};
const admitPredecessor = (database: DatabaseSync, key: string): string => insertPredecessor(database, key);
const settlePredecessor = (database: DatabaseSync, invocationId: string, outcome: "succeeded" | "effect_unknown", result?: string): void => {
  if (outcome === "succeeded" && result !== undefined) {
    database.prepare("UPDATE invocations SET lifecycle_state = 'succeeded', result_inline = ?, result_sha256 = ?, result_media_type = 'application/json', result_size = ? WHERE invocation_id = ?").run(result, id(result), Buffer.byteLength(result), invocationId);
    return;
  }
  database.prepare("UPDATE invocations SET lifecycle_state = 'effect_unknown', reconciliation_id = ?, effect_reason = 'process_crash' WHERE invocation_id = ?").run(invocationId, invocationId);
};

describe("model attempt format upgrade", () => {
  it("preserves predecessor bytes and keeps legacy uncertainty out of lease decoding", () => {
    const database = createSchema53();
    try {
      const result = JSON.stringify({ answer: "historical" });
      preparePredecessorWriters(database);
      const succeeded = admitPredecessor(database, "succeeded");
      settlePredecessor(database, succeeded, "succeeded", result);
      const dispatching = admitPredecessor(database, "dispatching");
      const observed = admitPredecessor(database, "observed");
      settlePredecessor(database, observed, "effect_unknown");
      const accepted = id("predecessor-accepted");
      insertPredecessor(database, "accepted", "accepted");

      const before = database.prepare("SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, request_inline, policy_context, lifecycle_state, result_inline, result_sha256, result_media_type, result_size, reconciliation_id, effect_reason, created_at, updated_at FROM invocations ORDER BY invocation_id").all();
      expect(migrateOwnerDatabase(database, 53)).toBe(latestSchemaVersion);
      expect(() => verifyOwnerSchema(database, latestSchemaVersion)).not.toThrow();
      const after = database.prepare("SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, (SELECT request_inline FROM invocation_requests WHERE invocation_requests.invocation_id = invocations.invocation_id) AS request_inline, policy_context, lifecycle_state, result_inline, result_sha256, result_media_type, result_size, reconciliation_id, effect_reason, created_at, updated_at FROM invocations ORDER BY invocation_id").all();
      expect(after).toEqual(before);
      expect(database.prepare("SELECT DISTINCT model_attempt_format FROM invocations").all()).toEqual([{ model_attempt_format: "legacy" }]);

      const replayed = replayInvocation(database, succeeded);
      expect(replayed?.status).toBe("completed");
      expect(replayed?.status === "completed" ? replayed.output.canonicalJson : undefined).toBe(result);
      expect(replayInvocation(database, dispatching)?.status).toBe("effect_unknown");
      expect(replayInvocation(database, observed)?.status).toBe("effect_unknown");
      expect(beginInvocation(database, {
        invocationId: accepted,
        request: { attachmentId: "attachment", clientRequestId: "predecessor-accepted", catalogueRevision: 1 },
        resourceAddress: "model://route/model",
        inputDigest: id(accepted + ":input"),
        requestInline: "prompt",
        policyContext: "no_toolkit",
      }, at)).toEqual({ status: "accepted", invocationId: accepted });
      const upgraded = admitModelInvocation(database, { identity: predecessorIdentity(accepted, "predecessor-accepted"), modelId: "model", routeId: "route", routeGeneration: 1, attachmentGeneration: 1, affinityKey: "sticky" }, at, () => true);
      expect(upgraded.status).toBe("accepted");
      expect(database.prepare("SELECT model_attempt_format, lifecycle_state FROM invocations WHERE invocation_id = ?").get(accepted)).toEqual({ model_attempt_format: "lease_v1", lifecycle_state: "dispatching" });
      expect(currentModelAttempt(database, accepted)).toMatchObject({ attempt: 0, status: "admitted", outputStarted: false, affinityDigest: expect.stringMatching(/^[0-9a-f]{64}$/), affinityExpiresAt: expect.stringMatching(/Z$/) });
      database.prepare("UPDATE invocations SET model_attempt_format = 'lease_v1' WHERE invocation_id = ?").run(dispatching);
      expect(() => currentModelAttempt(database, dispatching)).toThrow(/invalid lease model attempt history/);
    } finally {
      database.close();
    }
  });

  it("rejects malformed lease histories instead of skipping or downgrading them", () => {
    const database = createSchema53();
    try {
      expect(migrateOwnerDatabase(database, 53)).toBe(latestSchemaVersion);
      const settled = (invocationId: string, overrides: AttemptOverrides = {}): AttemptFixture => leaseAttempt(invocationId, 0, { status: "settled", settledAt: at, terminalClass: "effect_unknown", outputStarted: true, outputStartedAt: at, ...overrides });
      const cases = [
        { key: "non-final-admitted", lifecycle: "dispatching" as const, attempts: (invocationId: string) => [leaseAttempt(invocationId), leaseAttempt(invocationId, 1)] },
        { key: "missing-settled-at", lifecycle: "effect_unknown" as const, attempts: (invocationId: string) => [settled(invocationId, { settledAt: undefined })] },
        { key: "missing-output-timestamp", lifecycle: "effect_unknown" as const, attempts: (invocationId: string) => [settled(invocationId, { outputStartedAt: undefined })] },
        { key: "invalid-dialect", lifecycle: "effect_unknown" as const, attempts: (invocationId: string) => [settled(invocationId, { providerNoEffect: { schema: "ProviderNoEffectEvidenceV1", provider: "Claude", dialect: "unknown", code: "overloaded_error", source: "structured_error_code" } })] },
        { key: "oversized-request-id", lifecycle: "effect_unknown" as const, attempts: (invocationId: string) => [settled(invocationId, { providerRequestId: "x".repeat(257) })] },
        { key: "nonprintable-request-id", lifecycle: "effect_unknown" as const, attempts: (invocationId: string) => [settled(invocationId, { providerRequestId: "request\n id" })] },
        { key: "retry-position-affinity", lifecycle: "effect_unknown" as const, attempts: (invocationId: string) => [settled(invocationId), leaseAttempt(invocationId, 1, { affinityDigest: "a".repeat(64), affinityExpiresAt: at })] },
        { key: "empty-history", lifecycle: "dispatching" as const, attempts: () => [] },
        { key: "lifecycle-final-status-mismatch", lifecycle: "effect_unknown" as const, attempts: (invocationId: string) => [leaseAttempt(invocationId)] },
      ] as const;
      for (const testCase of cases) {
        const invocationId = insertLeaseInvocation(database, testCase.key, testCase.attempts(id(`lease-${testCase.key}`)), testCase.lifecycle);
        expect(() => currentModelAttempt(database, invocationId), testCase.key).toThrow(/invalid lease model attempt history/);
      }
    } finally {
      database.close();
    }
  });

  it("refuses the v54 database through the actual schema-53 opener", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-model-attempt-format-"));
    const path = join(directory, "owner.sqlite");
    const database = createSchema53(path);
    try {
      // The owner opener migrates in WAL mode (owner-database.ts).
      database.exec("PRAGMA journal_mode = WAL; PRAGMA application_id = 0x45434f4e");
      expect(migrateOwnerDatabase(database, 53)).toBe(latestSchemaVersion);
    } finally {
      database.close();
    }
    try {
      const reopened = new DatabaseSync(path);
      try {
        expect(reopened.prepare("PRAGMA user_version").get()).toEqual({ user_version: latestSchemaVersion });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the admitted output boundary readable through settlement", () => {
    const database = createSchema53();
    try {
      expect(migrateOwnerDatabase(database, 53)).toBe(latestSchemaVersion);
      const invocationId = insertLeaseInvocation(database, "output-boundary", [leaseAttempt(id("lease-output-boundary"))]);
      const attemptId = id(`${invocationId}:0`);
      expect(markModelOutputStarted(database, invocationId, attemptId, at)).toBe(true);
      expect(currentModelAttempt(database, invocationId)).toMatchObject({ status: "admitted", attemptId, outputStarted: true, outputStartedAt: at });
      expect(settleModelInvocation(database, invocationId, attemptId, { outputStarted: false, terminalClass: "effect_unknown", effectReason: "connection_lost" }, at).status).toBe("effect_unknown");
      expect(currentModelAttempt(database, invocationId)).toMatchObject({ status: "settled", attemptId, outputStarted: true, outputStartedAt: at, terminalClass: "effect_unknown" });
    } finally {
      database.close();
    }
  });
});
