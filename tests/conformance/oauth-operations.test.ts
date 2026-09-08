import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { createOAuthOperations, OAuthCleanupPendingError } from "../../packages/connect/src/internal/credentials/oauth-operations.js";
import type { CredentialLocator, CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import type { OAuthExchangeRequest } from "../../packages/connect/src/internal/credentials/oauth-operations.js";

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
        authorizationParameters: { prompt: "login", organization: "true" },
      });
      expect(challenge.status).toBe("authorization_pending");
      const url = new URL(challenge.authorizationUrl);
      const state = url.searchParams.get("state");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("prompt")).toBe("login");
      expect(url.searchParams.get("organization")).toBe("true");
      expect(state).toBeTruthy();
      await expect(owner.reconcileExpiredAuthorizations()).resolves.toBeUndefined();
      await expect(owner.status(challenge.operationId)).resolves.toMatchObject({ status: "authorization_pending" });
      const stored = JSON.stringify(database.database.prepare("SELECT * FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId));
      expect(stored).not.toContain("access-secret");
      expect(stored).not.toContain("refresh-secret");
      expect(stored).not.toContain(state!);

      database.close();
      const reopened = openOwnerDatabase(join(directory, "connect.sqlite"));
      const restarted = createOAuthOperations({ database: reopened.database, credentials, exchange });
      await expect(restarted.status(challenge.operationId)).resolves.toMatchObject({ status: "authorization_pending", operationId: challenge.operationId });
      await expect(restarted.completeByState({ state: state!, code: "authorization-code" })).resolves.toMatchObject({ status: "succeeded", operationId: challenge.operationId });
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

  it("terminalizes pending callback before cancellation cleanup", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    try {
      const owner = createOAuthOperations({ database: database.database, credentials, exchange: async () => ({ accessToken: "unused" }) });
      const challenge = await owner.begin({ connectionId: "connection-cancel", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["profile"] });
      expect(database.database.prepare("SELECT lifecycle_state FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId)).toEqual({ lifecycle_state: "pending_callback" });
      await expect(owner.cancelAuthorization?.("connection-cancel")).resolves.toBeUndefined();
      expect(database.database.prepare("SELECT lifecycle_state, failure_code FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId)).toEqual({ lifecycle_state: "failed", failure_code: "provider_denied" });
      await expect(owner.statusForConnection("connection-cancel")).resolves.toMatchObject({ status: "failed", reason: "provider_denied" });
      expect(credentials.removals.some((locator) => locator.kind === "oauth_operation")).toBe(true);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the same authorization challenge available while its callback is durably dispatching", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    let release: (() => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    try {
      const exchange = async () => {
        signalStarted?.();
        await new Promise<void>((resolve) => { release = resolve; });
        return { accessToken: "dispatch-access" };
      };
      const owner = createOAuthOperations({ database: database.database, credentials, exchange });
      const challenge = await owner.begin({ connectionId: "connection-dispatch", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client-id", redirectUri: "http://localhost:46321/oauth/callback", scopes: ["profile"] });
      const state = new URL(challenge.authorizationUrl).searchParams.get("state");
      if (!state) throw new Error("OAuth challenge omitted state");
      const completing = owner.completeByState({ state, code: "dispatch-code" });
      await started;
      const reconciling = owner.reconcile();
      await expect(owner.status(challenge.operationId)).resolves.toMatchObject({ status: "authorization_pending" });
      await expect(owner.challengeForConnection("connection-dispatch")).resolves.toMatchObject({ authorizationUrl: challenge.authorizationUrl, operationId: challenge.operationId });
      if (!release) throw new Error("OAuth exchange did not reach its durable dispatch fence");
      release();
      await expect(completing).resolves.toMatchObject({ status: "succeeded" });
      await expect(reconciling).resolves.toBeUndefined();
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("serializes concurrent provider denial behind a successful callback and never downgrades it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    let releaseExchange: (() => void) | undefined;
    let signalExchange: (() => void) | undefined;
    const exchangeStarted = new Promise<void>((resolve) => { signalExchange = resolve; });
    const exchangeGate = new Promise<void>((resolve) => { releaseExchange = resolve; });
    try {
      const owner = createOAuthOperations({
        database: database.database,
        credentials,
        exchange: async () => {
          signalExchange?.();
          await exchangeGate;
          return { accessToken: "concurrent-access" };
        },
      });
      const challenge = await owner.begin({ connectionId: "connection-concurrent", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["profile"] });
      const state = new URL(challenge.authorizationUrl).searchParams.get("state");
      if (!state) throw new Error("OAuth challenge omitted state");
      const succeeding = owner.completeByState({ state, code: "success-code" });
      await exchangeStarted;
      const denied = owner.complete({ operationId: challenge.operationId, state, error: "access_denied" });
      releaseExchange?.();
      await expect(succeeding).resolves.toMatchObject({ status: "succeeded", operationId: challenge.operationId });
      await expect(denied).resolves.toMatchObject({ status: "succeeded", operationId: challenge.operationId });
      expect(database.database.prepare("SELECT lifecycle_state, failure_code FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId)).toEqual({ lifecycle_state: "succeeded", failure_code: null });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps a durably stored grant when only transient OAuth-operation cleanup fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    const remove = credentials.remove;
    let failTransientCleanup = true;
    credentials.remove = async (locator) => {
      if (locator.kind === "oauth_operation" && failTransientCleanup) {
        failTransientCleanup = false;
        throw new Error("temporary Keychain cleanup failure");
      }
      await remove(locator);
    };
    try {
      const owner = createOAuthOperations({
        database: database.database,
        credentials,
        exchange: async () => ({ accessToken: "stored-access", refreshToken: "stored-refresh", expiresAt: "2030-01-01T00:00:00.000Z" }),
      });
      const challenge = await owner.begin({ connectionId: "connection-cleanup", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["profile"] });
      const state = new URL(challenge.authorizationUrl).searchParams.get("state");
      if (!state) throw new Error("OAuth challenge omitted state");

      await expect(owner.completeByState({ state, code: "owner-code" })).resolves.toMatchObject({ status: "succeeded" });
      expect([...credentials.held.values()].join(" ")).toContain("stored-access");
      await owner.reconcile();
      expect(credentials.removals.filter((locator) => locator.kind === "oauth_operation")).toHaveLength(1);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refreshes an expired grant after restart through one durable refresh fence", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    let clock = Date.parse("2026-08-21T12:00:00.000Z");
    const requests: OAuthExchangeRequest[] = [];
    const exchange = async (request: OAuthExchangeRequest) => {
      requests.push(request);
      if (request.kind === "authorization_code") return { accessToken: "expired-access", refreshToken: "owner-refresh", expiresAt: new Date(clock + 1_000).toISOString() };
      expect(request).toMatchObject({ tokenEndpoint: "https://login.example/token", clientId: "public-client-id", refreshToken: "owner-refresh" });
      return { accessToken: "fresh-access", expiresAt: new Date(clock + 3_600_000).toISOString() };
    };
    try {
      const owner = createOAuthOperations({ database: database.database, credentials, exchange, now: () => new Date(clock), newId: (() => { let next = 0; return () => `operation-${++next}`; })() });
      const challenge = await owner.begin({ connectionId: "connection-refresh", provider: "microsoft", authorizationEndpoint: "https://login.example/authorize", tokenEndpoint: "https://login.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["User.Read"] });
      const state = new URL(challenge.authorizationUrl).searchParams.get("state");
      if (!state) throw new Error("OAuth challenge omitted state");
      await expect(owner.completeByState({ state, code: "owner-code" })).resolves.toMatchObject({ status: "succeeded" });
      const row = database.database.prepare("SELECT grant_locator FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId) as { grant_locator?: unknown };
      if (typeof row.grant_locator !== "string") throw new Error("OAuth operation omitted grant locator");
      database.close();
      clock += 2_000;
      const reopened = openOwnerDatabase(join(directory, "connect.sqlite"));
      const restarted = createOAuthOperations({ database: reopened.database, credentials, exchange, now: () => new Date(clock), newId: () => "refresh-1" });
      await expect(restarted.maintain({ connectionId: "connection-refresh", grantLocator: { kind: "oauth_grant", account: row.grant_locator } })).resolves.toEqual({ status: "refreshed" });
      expect(requests.map((request) => request.kind)).toEqual(["authorization_code", "refresh_token"]);
      expect([...credentials.held.values()].join(" ")).toContain("fresh-access");
      expect([...credentials.held.values()].join(" ")).toContain("owner-refresh");
      const refresh = reopened.database.prepare("SELECT lifecycle_state, operation_kind FROM oauth_operations WHERE operation_id = 'refresh-1'").get() as { lifecycle_state?: unknown; operation_kind?: unknown };
      expect(refresh).toEqual({ lifecycle_state: "succeeded", operation_kind: "refresh" });
      reopened.close();
    } finally {
      try { database.close(); } catch { /* closed for restart */ }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("lets a current refresh finish before startup reconciliation inspects its dispatch", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    let clock = Date.parse("2026-08-21T12:00:00.000Z");
    let releaseRefresh: (() => void) | undefined;
    let signalRefresh: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => { signalRefresh = resolve; });
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    try {
      const owner = createOAuthOperations({
        database: database.database,
        credentials,
        now: () => new Date(clock),
        newId: (() => { let next = 0; return () => `operation-${++next}`; })(),
        exchange: async (request) => {
          if (request.kind === "authorization_code") return { accessToken: "initial-access", refreshToken: "refresh-secret", expiresAt: new Date(clock + 1_000).toISOString() };
          signalRefresh?.();
          await refreshGate;
          return { accessToken: "refreshed-access", expiresAt: new Date(clock + 3_600_000).toISOString() };
        },
      });
      const challenge = await owner.begin({ connectionId: "connection-refresh-race", provider: "microsoft", authorizationEndpoint: "https://login.example/authorize", tokenEndpoint: "https://login.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["User.Read"] });
      const state = new URL(challenge.authorizationUrl).searchParams.get("state");
      if (!state) throw new Error("OAuth challenge omitted state");
      await expect(owner.completeByState({ state, code: "owner-code" })).resolves.toMatchObject({ status: "succeeded" });
      const row = database.database.prepare("SELECT grant_locator FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId) as { grant_locator?: unknown };
      if (typeof row.grant_locator !== "string") throw new Error("OAuth operation omitted grant locator");
      clock += 2_000;
      const refreshing = owner.maintain({ connectionId: "connection-refresh-race", grantLocator: { kind: "oauth_grant", account: row.grant_locator } });
      await refreshStarted;
      const reconciling = owner.reconcile();
      releaseRefresh?.();
      await expect(refreshing).resolves.toEqual({ status: "refreshed" });
      await expect(reconciling).resolves.toBeUndefined();
      expect([...credentials.held.values()].join(" ")).toContain("refreshed-access");
      expect(database.database.prepare("SELECT lifecycle_state FROM oauth_operations WHERE operation_id = 'operation-2'").get()).toEqual({ lifecycle_state: "succeeded" });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("settles an expired authorization without violating the lifecycle failure invariant", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    let clock = Date.parse("2026-08-21T12:00:00.000Z");
    try {
      const owner = createOAuthOperations({ database: database.database, credentials, exchange: async () => ({ accessToken: "unused" }), now: () => new Date(clock) });
      const challenge = await owner.begin({ connectionId: "connection-expired", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["profile"] });
      clock += 11 * 60_000;
      await expect(owner.reconcile()).resolves.toBeUndefined();
      await expect(owner.status(challenge.operationId)).resolves.toMatchObject({ status: "failed", reason: "expired" });
      expect(database.database.prepare("SELECT lifecycle_state, failure_code FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId)).toEqual({ lifecycle_state: "expired", failure_code: null });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports expired OAuth cleanup when its transient credential cannot be removed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    const remove = credentials.remove;
    credentials.remove = async (locator) => {
      if (locator.kind === "oauth_operation") throw new Error("keychain unavailable");
      await remove(locator);
    };
    let clock = Date.parse("2026-08-21T12:00:00.000Z");
    try {
      const owner = createOAuthOperations({ database: database.database, credentials, exchange: async () => ({ accessToken: "unused" }), now: () => new Date(clock) });
      const challenge = await owner.begin({ connectionId: "connection-cleanup-pending", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["profile"] });
      clock += 11 * 60_000;
      await expect(owner.reconcileExpiredAuthorizations()).rejects.toBeInstanceOf(OAuthCleanupPendingError);
      await expect(owner.status(challenge.operationId)).resolves.toMatchObject({ status: "authorization_pending" });
      expect(database.database.prepare("SELECT lifecycle_state FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId)).toEqual({ lifecycle_state: "pending_callback" });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("clears orphaned staging after restart without affecting a completed authorization", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    try {
      const owner = createOAuthOperations({ database: database.database, credentials, exchange: async () => ({ accessToken: "unused" }), newId: () => "orphan-operation" });
      const challenge = await owner.begin({ connectionId: "connection-orphan", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["profile"] });
      const operationLocator = database.database.prepare("SELECT operation_locator FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId) as { operation_locator?: unknown };
      if (typeof operationLocator.operation_locator !== "string") throw new Error("OAuth operation omitted operation locator");
      database.database.prepare("UPDATE oauth_operations SET lifecycle_state = 'staging' WHERE operation_id = ?").run(challenge.operationId);
      database.close();
      const reopened = openOwnerDatabase(join(directory, "connect.sqlite"));
      const restarted = createOAuthOperations({ database: reopened.database, credentials, exchange: async () => ({ accessToken: "unused" }) });
      await expect(restarted.reconcile()).resolves.toBeUndefined();
      expect(await credentials.present({ kind: "oauth_operation", account: operationLocator.operation_locator })).toBe(false);
      expect(reopened.database.prepare("SELECT lifecycle_state, failure_code FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId)).toEqual({ lifecycle_state: "failed", failure_code: "exchange_failed" });
      reopened.close();
    } finally {
      try { database.close(); } catch { /* closed for restart */ }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not expire an authorization that completes while cleanup is in flight", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-oauth-"));
    const database = openOwnerDatabase(join(directory, "connect.sqlite"));
    const credentials = store();
    const read = credentials.read;
    let readBlocked = true;
    let releaseRead: (() => void) | undefined;
    let signalRead: (() => void) | undefined;
    const readStarted = new Promise<void>((resolve) => { signalRead = resolve; });
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    credentials.read = async (locator) => {
      if (locator.kind === "oauth_operation" && readBlocked) { signalRead?.(); await readGate; }
      return read(locator);
    };
    let releaseExchange: (() => void) | undefined;
    let signalExchange: (() => void) | undefined;
    const exchangeStarted = new Promise<void>((resolve) => { signalExchange = resolve; });
    const exchangeGate = new Promise<void>((resolve) => { releaseExchange = resolve; });
    let clock = Date.parse("2026-08-21T12:00:00.000Z");
    try {
      const owner = createOAuthOperations({ database: database.database, credentials, exchange: async (request) => {
        if (request.kind === "authorization_code") { signalExchange?.(); await exchangeGate; }
        return { accessToken: "race-access" };
      }, now: () => new Date(clock) });
      const challenge = await owner.begin({ connectionId: "connection-race", provider: "google", authorizationEndpoint: "https://accounts.example/authorize", tokenEndpoint: "https://accounts.example/token", clientId: "public-client-id", redirectUri: "http://127.0.0.1:46321/oauth/callback", scopes: ["profile"] });
      const state = new URL(challenge.authorizationUrl).searchParams.get("state");
      if (!state) throw new Error("OAuth challenge omitted state");
      const completing = owner.completeByState({ state, code: "race-code" });
      await readStarted;
      clock += 11 * 60_000;
      const reconciling = owner.reconcileExpiredAuthorizations();
      readBlocked = false;
      releaseRead?.();
      await exchangeStarted;
      await expect(owner.status(challenge.operationId)).resolves.toMatchObject({ status: "authorization_pending" });
      releaseExchange?.();
      await expect(completing).resolves.toMatchObject({ status: "succeeded" });
      await expect(reconciling).resolves.toBeUndefined();
      await expect(owner.status(challenge.operationId)).resolves.toMatchObject({ status: "succeeded" });
      expect([...credentials.held.values()].join(" ")).toContain("race-access");
      expect(database.database.prepare("SELECT lifecycle_state FROM oauth_operations WHERE operation_id = ?").get(challenge.operationId)).toEqual({ lifecycle_state: "succeeded" });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
