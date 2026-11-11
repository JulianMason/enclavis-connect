import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedModelConnection } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import type { OAuthOperations } from "../../packages/connect/src/internal/credentials/oauth-operations.js";
import { createOAuthOperations, OAuthCleanupPendingError } from "../../packages/connect/src/internal/credentials/oauth-operations.js";
import type { CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";

describe("durable model OAuth recovery", () => {
  it("projects only redacted pending authorization identity from a staged model row", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-model-recovery-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = { put: async () => undefined, read: async () => undefined, present: async () => false, remove: async () => undefined };
    const oauth: OAuthOperations = {
      begin: async () => { throw new Error("not used"); }, complete: async () => ({ status: "rejected", reason: "invalid_callback" }), completeByState: async () => ({ status: "rejected", reason: "invalid_callback" }),
      pendingSubscriptionProfiles: () => [],
      status: async () => ({ status: "authorization_pending", operationId: "oauth-model", provider: "OpenAI Codex", subscriptionProfile: "codex_subscription", expiresAt: "2030-01-01T00:00:00.000Z" }),
      statusForConnection: async () => ({ status: "authorization_pending", operationId: "oauth-model", provider: "OpenAI Codex", subscriptionProfile: "codex_subscription", expiresAt: "2030-01-01T00:00:00.000Z" }), challengeForConnection: async () => undefined, maintain: async () => ({ status: "current" }), reconcileExpiredAuthorizations: async () => undefined, reconcile: async () => undefined,
    };
    try {
      insertStagedModelConnection(database.database, { connectionId: "model-oauth", provider: "OpenAI Codex", endpoint: "https://chatgpt.com/backend-api/codex", label: "OpenAI Codex", enabled: true, generation: 1, lifecycleState: "staging", credentialKind: "api_key", credentialLocator: "oauth:model-oauth:oauth_grant:1", accountLabel: "oauth", modelKey: undefined, subscriptionProfile: "codex_subscription", wireProfile: "openai_compatible", planId: "plan-oauth", planDigest: "a".repeat(64), revision: 1 }, "2030-01-01T00:00:00.000Z");
      const owner = createLocalConnections({ database: database.database, credentials, oauth });
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ pendingAuthorizations: [{ connectionId: "model-oauth", provider: "OpenAI Codex", planId: "plan-oauth", planDigest: "a".repeat(64), state: "authorization_pending" }] });
    } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("clears expired OAuth staging before a later connection plan is built", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-model-recovery-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const held = new Map<string, string>();
    const credentials: CredentialStore = {
      put: async (locator, value) => { held.set(locator.account, value); },
      read: async (locator) => held.get(locator.account),
      present: async (locator) => held.has(locator.account),
      remove: async (locator) => { held.delete(locator.account); },
    };
    let clock = Date.parse("2026-08-21T12:00:00.000Z");
    try {
      const oauth = createOAuthOperations({ database: database.database, credentials, exchange: async () => ({ accessToken: "unused" }), now: () => new Date(clock) });
      const challenge = await oauth.begin({
        connectionId: "expired-model",
        provider: "OpenAI Codex",
        subscriptionProfile: "codex_subscription",
        authorizationEndpoint: "https://auth.openai.com/oauth/authorize",
        tokenEndpoint: "https://auth.openai.com/oauth/token",
        clientId: "client",
        redirectUri: "http://localhost:1455/auth/callback",
        scopes: ["openid"],
        grantLocator: { kind: "oauth_grant", account: "g".repeat(64) },
      });
      insertStagedModelConnection(database.database, { connectionId: "expired-model", provider: "OpenAI Codex", endpoint: "https://chatgpt.com/backend-api/codex", label: "OpenAI Codex", enabled: true, generation: 1, lifecycleState: "staging", credentialKind: "api_key", credentialLocator: "g".repeat(64), accountLabel: "oauth", modelKey: undefined, subscriptionProfile: "codex_subscription", wireProfile: "openai_compatible", planId: "expired-plan", planDigest: "a".repeat(64), revision: 1 }, challenge.expiresAt);
      const owner = createLocalConnections({ database: database.database, credentials, oauth, now: () => new Date(clock) });
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ pendingAuthorizations: [{ connectionId: "expired-model", state: "authorization_pending" }] });
      clock += 11 * 60_000;
      await expect(owner.prepare({ kind: "add_model", provider: "OpenAI Codex", endpoint: "https://chatgpt.com/backend-api/codex", credential: { kind: "oauth", provider: "OpenAI Codex", subscriptionProfile: "codex_subscription", authorizationEndpoint: "https://auth.openai.com/oauth/authorize", tokenEndpoint: "https://auth.openai.com/oauth/token", clientId: "app_EMoamEEZ73f0CkXaXp7hrann", scopes: ["openid"] } })).resolves.toMatchObject({ status: "ready" });
      expect(database.database.prepare("SELECT lifecycle_state, failure_code FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId)).toEqual({ lifecycle_state: "expired", failure_code: null });
      expect(database.database.prepare("SELECT COUNT(*) AS count FROM model_connections WHERE lifecycle_state = 'staging'").get()).toEqual({ count: 0 });
    } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("surfaces OAuth cleanup failure to the connection owner", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-model-recovery-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const oauth: OAuthOperations = {
      begin: async () => { throw new Error("not used"); }, complete: async () => ({ status: "rejected", reason: "invalid_callback" }), completeByState: async () => ({ status: "rejected", reason: "invalid_callback" }),
      pendingSubscriptionProfiles: () => [],
      status: async () => ({ status: "authorization_pending", operationId: "oauth-model", provider: "OpenAI Codex", subscriptionProfile: "codex_subscription", expiresAt: "2030-01-01T00:00:00.000Z" }),
      statusForConnection: async () => ({ status: "authorization_pending", operationId: "oauth-model", provider: "OpenAI Codex", subscriptionProfile: "codex_subscription", expiresAt: "2030-01-01T00:00:00.000Z" }), challengeForConnection: async () => undefined, maintain: async () => ({ status: "current" }), reconcileExpiredAuthorizations: async () => { throw new OAuthCleanupPendingError(["oauth-model"]); }, reconcile: async () => undefined,
    };
    try {
      const owner = createLocalConnections({ database: database.database, credentials: { put: async () => undefined, read: async () => undefined, present: async () => false, remove: async () => undefined }, oauth });
      await owner.snapshot({ authorityId: "local" });
      insertStagedModelConnection(database.database, { connectionId: "model-oauth", provider: "OpenAI Codex", endpoint: "https://staged.example/v1", label: "OpenAI Codex", enabled: true, generation: 1, lifecycleState: "staging", credentialKind: "api_key", credentialLocator: "g".repeat(64), accountLabel: "oauth", modelKey: undefined, subscriptionProfile: "codex_subscription", wireProfile: "openai_compatible", planId: "staged-plan", planDigest: "b".repeat(64), revision: 1 }, "2030-01-01T00:00:00.000Z");
      await expect(owner.prepare({ kind: "add_model", provider: "OpenAI Codex", endpoint: "https://model.example/v1", credential: { kind: "none" } })).rejects.toBeInstanceOf(OAuthCleanupPendingError);
    } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
  });
});
