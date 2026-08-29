import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedModelConnection } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import type { OAuthOperations } from "../../packages/connect/src/internal/credentials/oauth-operations.js";

describe("durable model OAuth recovery", () => {
  it("projects only redacted pending authorization identity from a staged model row", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-model-recovery-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = { put: async () => undefined, read: async () => undefined, present: async () => false, remove: async () => undefined };
    const oauth: OAuthOperations = {
      begin: async () => { throw new Error("not used"); }, complete: async () => ({ status: "rejected", reason: "invalid_callback" }), completeByState: async () => ({ status: "rejected", reason: "invalid_callback" }),
      status: async () => ({ status: "authorization_pending", operationId: "oauth-model", provider: "OpenAI Codex", subscriptionProfile: "codex_subscription", expiresAt: "2030-01-01T00:00:00.000Z" }),
      statusForConnection: async () => ({ status: "authorization_pending", operationId: "oauth-model", provider: "OpenAI Codex", subscriptionProfile: "codex_subscription", expiresAt: "2030-01-01T00:00:00.000Z" }), challengeForConnection: async () => undefined, maintain: async () => ({ status: "current" }), reconcile: async () => undefined,
    };
    try {
      insertStagedModelConnection(database.database, { connectionId: "model-oauth", provider: "OpenAI Codex", endpoint: "https://chatgpt.com/backend-api/codex", label: "OpenAI Codex", enabled: true, generation: 1, lifecycleState: "staging", credentialKind: "api_key", credentialLocator: "oauth:model-oauth:oauth_grant:1", accountLabel: "oauth", modelKey: undefined, subscriptionProfile: "codex_subscription", wireProfile: "openai_compatible", planId: "plan-oauth", planDigest: "a".repeat(64), revision: 1 }, "2030-01-01T00:00:00.000Z");
      const owner = createLocalConnections({ database: database.database, credentials, oauth });
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ pendingAuthorizations: [{ connectionId: "model-oauth", provider: "OpenAI Codex", planId: "plan-oauth", planDigest: "a".repeat(64), state: "authorization_pending" }] });
    } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
  });
});
