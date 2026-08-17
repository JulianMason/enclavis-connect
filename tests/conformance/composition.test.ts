import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFileSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeProductionHost } from "../../packages/connect/src/internal/composition/compose.js";
import { C0BoundaryError } from "../../packages/connect/src/contracts/errors.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { acquireOwnerLock, ownerLockIsHeld } from "../../packages/connect/src/internal/lifecycle/owner-lock.js";
import { requestStatus } from "../../packages/connect/src/internal/control/control-client.js";
import { requestBrowserReceipt, requestBrowserTicket } from "../../packages/connect/src/internal/control/control-client.js";

describe("sole C0 composition path", () => {
  it.each(["malformed JSON", "an invalid product projection"])("rejects a 200 control status response with %s within the timeout", async (kind) => {
    const socketPath = join(mkdtempSync(join(tmpdir(), "enclavis-control-client-test-")), "control.sock");
    const server: Server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(kind === "malformed JSON" ? "{" : JSON.stringify({ product: {}, browser: {} }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      await expect(requestStatus(socketPath, 100)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(join(socketPath, ".."), { recursive: true, force: true });
    }
  });

  it("projects identical empty snapshots through the daemon-owned owners", async () => {
    const dataDirectory = `/tmp/enclavis-connect-test-${process.pid}`;
    process.env.ENCLAVIS_CONNECT_DATA_DIR = dataDirectory;
    process.env.ENCLAVIS_CONNECT_SOCKET = `${dataDirectory}/connectd.sock`;
    const host = await composeProductionHost();
    try {
      await expect(host.projection.snapshot()).resolves.toEqual({
        schema: "ProductProjectionV1",
        daemon: { status: "healthy", mode: "empty", socketTransport: "unix-domain" },
        connections: { schema: "ConnectionSnapshotV1", authorityId: "local", status: "empty", models: [], toolSources: [], generation: 0 },
        catalogue: { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [] },
        agentAccess: { schema: "AgentSnapshotV1", status: "empty", agents: [] },
      });
      expect(host.database.schemaVersion).toBe(1);
      expect(host.database.path).toContain("connect.sqlite");
      await expect(host.connections.prepare({ kind: "enable", connectionId: "x" })).rejects.toBeInstanceOf(C0BoundaryError);
      await expect(host.agentAccess.prepare({ kind: "attach", agentId: "codex" })).rejects.toBeInstanceOf(C0BoundaryError);
      await expect(host.catalogue.invoke({ schema: "InvocationRequestV1", clientRequestId: "x", attachmentId: "agent-x", catalogueRevision: 0, address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "x", connectionGeneration: 1, resourceKind: "tool", operationKey: "x" }, input: {} })).rejects.toBeInstanceOf(C0BoundaryError);
    } finally {
      await host.close();
    }
  });

  it("moves an issued browser ticket from pending to redeemed without returning tokens", async () => {
    const dataDirectory = `/tmp/enclavis-connect-receipt-test-${process.pid}`;
    const socketPath = `${dataDirectory}/connectd.sock`;
    process.env.ENCLAVIS_CONNECT_DATA_DIR = dataDirectory;
    process.env.ENCLAVIS_CONNECT_SOCKET = socketPath;
    const host = await composeProductionHost();
    try {
      const issued = await requestBrowserTicket(socketPath);
      const pending = await requestBrowserReceipt(issued.ticket_sha256, socketPath);
      expect(pending).toMatchObject({ state: "pending", ticket_sha256: issued.ticket_sha256, session_issued: false });
      expect(JSON.stringify(pending)).not.toContain(issued.ticket);
      const wrongTicket = randomBytes(32).toString("base64url");
      const wrongExchange = await fetch(`${host.browser.origin}/v1/ui/session`, { method: "POST", headers: { Host: new URL(host.browser.origin).host, Origin: host.browser.origin, Authorization: `Bearer ${wrongTicket}` } });
      expect(wrongExchange.status).toBe(401);
      expect((await requestBrowserReceipt(issued.ticket_sha256, socketPath)).state).toBe("pending");
      const response = await fetch(`${host.browser.origin}/v1/ui/session`, { method: "POST", headers: { Host: new URL(host.browser.origin).host, Origin: host.browser.origin, Authorization: `Bearer ${issued.ticket}` } });
      expect(response.status).toBe(200);
      const session = JSON.parse(await response.text()).token;
      const redeemed = await requestBrowserReceipt(issued.ticket_sha256, socketPath);
      expect(redeemed).toMatchObject({ state: "redeemed", ticket_sha256: issued.ticket_sha256, session_issued: true });
      expect(JSON.stringify(redeemed)).not.toContain(issued.ticket);
      expect(JSON.stringify(redeemed)).not.toContain(session);
      const replay = await fetch(`${host.browser.origin}/v1/ui/session`, { method: "POST", headers: { Host: new URL(host.browser.origin).host, Origin: host.browser.origin, Authorization: `Bearer ${issued.ticket}` } });
      expect(replay.status).toBe(401);
      expect((await requestBrowserReceipt("b".repeat(64), socketPath)).state).toBe("unknown");
    } finally {
      await host.close();
    }
  });

  it("rejects a raw ticket at the receipt operation", async () => {
    const dataDirectory = `/tmp/enclavis-connect-receipt-raw-test-${process.pid}`;
    const socketPath = `${dataDirectory}/connectd.sock`;
    process.env.ENCLAVIS_CONNECT_DATA_DIR = dataDirectory;
    process.env.ENCLAVIS_CONNECT_SOCKET = socketPath;
    const host = await composeProductionHost();
    try { await expect(requestBrowserReceipt("raw-ticket", socketPath)).rejects.toThrow(/SHA-256 ticket identifier/); } finally { await host.close(); }
  });
});

describe("private persistence seam exercised only by composition tests", () => {
  it("uses the kernel lock as authority and fails closed on an unprobeable existing database", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-owner-probe-"));
    expect(ownerLockIsHeld(directory)).toBe(false);
    const owner = acquireOwnerLock(directory);
    expect(ownerLockIsHeld(directory)).toBe(true);
    owner.release();
    expect(ownerLockIsHeld(directory)).toBe(false);
    writeFileSync(join(directory, "connectd-owner.sqlite"), "not sqlite\n");
    expect(() => ownerLockIsHeld(directory)).toThrow();
    rmSync(directory, { recursive: true, force: true });
  });

  it("rejects a foreign database without mutating its bytes or metadata", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-foreign-db-"));
    const path = join(directory, "foreign.sqlite");
    const foreign = new DatabaseSync(path);
    foreign.exec("PRAGMA application_id = 0x12345678; CREATE TABLE foreign_state (value TEXT); INSERT INTO foreign_state VALUES ('keep');");
    foreign.close();
    const before = readFileSync(path);
    expect(() => openOwnerDatabase(path)).toThrow(/foreign database/);
    expect(readFileSync(path)).toEqual(before);
    const verify = new DatabaseSync(path, { readOnly: true });
    expect((verify.prepare("PRAGMA application_id").get() as { application_id: number }).application_id).toBe(0x12345678);
    expect((verify.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(0);
    expect(verify.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='foreign_state'").all()).toHaveLength(1);
    verify.close();
    rmSync(directory, { recursive: true, force: true });
  });
});
