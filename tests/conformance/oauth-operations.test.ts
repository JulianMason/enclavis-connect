import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { createOAuthOperations } from "../../packages/connect/src/internal/credentials/oauth-operations.js";
import type { CredentialLocator, CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";

const store = (): CredentialStore & { readonly held: Map<string, string>; readonly writes: CredentialLocator[]; readonly removals: CredentialLocator[] } => {
  const held = new Map<string, string>();
  const writes: CredentialLocator[] = [];
  const removals: CredentialLocator[] = [];
  return {
    held, writes, removals,
    put: async (locator, value) => { writes.push(locator); held.set(locator.account, value); },
    read: async (locator) => held.get(locator.account),
    present: async (locator) => held.has(locator.account),
    remove: async (locator) => { removals.push(locator); held.delete(locator.account); },
  };
};

describe("durable local OAuth operations", () => {
  it("persists only redacted operation state, survives restart, and completes one PKCE callback once", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    const exchanged: string[] = [];
    try {
      const exchange = async (request: { readonly code: string; readonly codeVerifier: string }) => {
        exchanged.push(request.code);
        expect(request.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
        return { accessToken: "access-secret", refreshToken: "refresh-secret", expiresAt: "2030-01-01T00:00:00.000Z" };
      };
      const owner = createOAuthOperations({
        database: database.database,
        credentials,
        exchange,
      });
      const challenge = await owner.begin({
        connectionId: "connection-1",
        provider: "google",
        authorizationEndpoint: "https://accounts.example/authorize",
        tokenEndpoint: "https://accounts.example/token",
        clientId: "public-client-id",
        redirectUri: "http://127.0.0.1:46321/oauth/callback",
        scopes: ["calendar.readonly"],
      });
      expect(challenge.status).toBe("authorization_pending");
      const url = new URL(challenge.authorizationUrl);
      const state = url.searchParams.get("state");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(state).toBeTruthy();
      const stored = JSON.stringify(database.database.prepare("SELECT * FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId));
      expect(stored).not.toContain("access-secret");
      expect(stored).not.toContain("refresh-secret");
      expect(stored).not.toContain(state!);

      database.close();
      const reopened = openOwnerDatabase(join(directory, "connect.sqlite"));
      const restarted = createOAuthOperations({ database: reopened.database, credentials, exchange });
      await expect(restarted.status(challenge.operationId)).resolves.toMatchObject({ status: "authorization_pending", operationId: challenge.operationId });
      await expect(restarted.complete({ operationId: challenge.operationId, state: state!, code: "authorization-code" })).resolves.toMatchObject({ status: "succeeded", operationId: challenge.operationId });
      await expect(restarted.complete({ operationId: challenge.operationId, state: state!, code: "another-code" })).resolves.toMatchObject({ status: "succeeded", operationId: challenge.operationId });
      expect(exchanged).toEqual(["authorization-code"]);
      expect([...credentials.held.values()].join(" ")).toContain("access-secret");
      expect([...credentials.held.values()].join(" ")).toContain("refresh-secret");
      expect(credentials.removals.some((locator) => locator.kind === "oauth_operation")).toBe(true);
      reopened.close();
    } finally {
      try { database.close(); } catch { /* closed for restart */ }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a callback whose state does not name the pending operation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    let calls = 0;
    try {
      const owner = createOAuthOperations({ database: database.database, credentials, exchange: async () => { calls += 1; return { accessToken: "never" }; } });
      const challenge = await owner.begin({ connectionId: "connection-2", provider: "microsoft", authorizationEndpoint: "https://login.example/authorize", tokenEndpoint: "https://login.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["User.Read"] });
      await expect(owner.complete({ operationId: challenge.operationId, state: "wrong-state", code: "code" })).resolves.toEqual({ status: "rejected", reason: "invalid_callback" });
      expect(calls).toBe(0);
      await expect(owner.status(challenge.operationId)).resolves.toMatchObject({ status: "authorization_pending" });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
