import { describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { composeProductionHost, type ProductionHost } from "../../packages/connect/src/internal/composition/compose.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { acquireOwnerLock, ownerLockIsHeld } from "../../packages/connect/src/internal/lifecycle/owner-lock.js";
import { requestStatus } from "../../packages/connect/src/internal/control/control-client.js";
import { requestBrowserReceipt, requestBrowserTicket } from "../../packages/connect/src/internal/control/control-client.js";
import { latestSchemaVersion } from "../../packages/connect/src/internal/persistence/migrations.js";
import { credentialLocator, createOsCredentialStore, type CredentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { insertStagedModelConnection, listStagedModelConnections } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import type { ConnectionPlanV1 } from "../../packages/connect/src/contracts/types.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { openControlPipe } from "../../packages/connect/src/internal/lifecycle/windows-host.js";

// The store module fixes its keychain service when it loads, before a test names its data directory.
// A test service keeps every host composed here off the items of the installed app.
vi.hoisted(() => { process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE = "com.enclavis.connect.conformance"; });
// Every host composed here launches each agent binary its discovery finds.
// Searching only the system folders keeps this machine's agents out of it.
process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH = "/usr/bin:/bin";
process.env.PATH = "/usr/bin:/bin";
// A composed host fetches the catalogue feed from its Enclavis deployment at start. A closed loopback port keeps that off the network.
process.env.ENCLAVIS_CONNECT_DEPLOYMENT = "http://127.0.0.1:9";
process.env.ENCLAVIS_CONNECT_SIGN_IN_ORIGIN = "http://127.0.0.1:9";
// A composed host also asks public hosts, such as the Workbench release feed. A slow network
// made these tests slow, so a call leaves this machine only for loopback.
vi.mock("../../packages/connect/src/internal/upstream/http-request.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../packages/connect/src/internal/upstream/http-request.js")>();
  return {
    ...actual,
    sendOutbound: (request: Parameters<typeof actual.sendOutbound>[0]) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(request.url).hostname)
      ? actual.sendOutbound(request)
      : Promise.reject(new actual.OutboundTransportError("the test network reaches only loopback", "not_sent")),
  };
});

describe("sole C0 composition path", () => {
  it.each(["malformed JSON", "an invalid product projection"])("rejects a 200 control status response with %s within the timeout", async (kind) => {
    const socketPath = join(mkdtempSync(join(tmpdir(), "enclavis-control-client-test-")), "control.sock");
    const server: Server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(kind === "malformed JSON" ? "{" : JSON.stringify({ product: {}, browser: {} }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(process.platform === "win32" ? openControlPipe(socketPath) : socketPath, resolve));
      await expect(requestStatus(socketPath, 100)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(join(socketPath, ".."), { recursive: true, force: true });
    }
  });

  it("projects identical empty snapshots through the daemon-owned owners", async () => {
    const dataDirectory = isolatedDataDirectory();
    // Sends the Codex adapter at a directory of this test's own. A test must
    // not read or write the file the person running it works with.
    process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), "enclavis-connect-codex-home-"));
    const host = await composeProductionHost();
    try {
      const snapshot = await host.projection.snapshot();
      expect(snapshot).toMatchObject({
        schema: "ProductProjectionV1",
        daemon: { status: "healthy", mode: "empty", socketTransport: "unix-domain" },
        connections: { schema: "ConnectionSnapshotV1", authorityId: "local", status: "empty", models: [], toolSources: [], generation: 0 },
        catalogue: { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [] },
        agentAccess: { schema: "AgentSnapshotV1" },
      });
      // Which agents this machine has is the machine's business, and it
      // changes from one to the next. What this asserts is the part that is
      // the same everywhere: nothing is attached, so the daemon reads empty.
      expect(snapshot.agentAccess.agents.filter((agent) => agent.attached)).toEqual([]);
      expect(host.database.schemaVersion).toBe(latestSchemaVersion);
      expect(host.database.path).toContain("connect.sqlite");
      await expect(host.connections.prepare({ kind: "enable", connectionId: "x" })).resolves.toEqual({ schema: "ConnectionPlanV1", planId: expect.any(String), status: "rejected", reason: "unsupported_in_c0" });
      // No adapter answers to this name, so there is no such agent to attach.
      await expect(host.agentAccess.prepare({ kind: "attach", agentId: "not-an-agent" })).resolves.toEqual({ schema: "AgentPlanV1", planId: expect.any(String), status: "rejected", reason: "invalid_command" });
      // An owner with nothing connected has no tool to call, and says so
      // rather than reaching out to find that out.
      await expect(host.catalogue.invoke({ schema: "InvocationRequestV1", clientRequestId: "x", attachmentId: "agent-x", catalogueRevision: 0, address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "x", connectionGeneration: 1, resourceKind: "tool", operationKey: "x" }, input: {} })).resolves.toMatchObject({ schema: "InvocationResultV1", status: "failed", reason: "stale_address" });
    } finally {
      await host.close();
      rmSync(dataDirectory, { recursive: true, force: true });
    }
  });

  it("keeps an empty status after ProductState selects a presentation view, including after restart", async () => {
    const directory = isolatedDataDirectory();
    let host: ProductionHost = await composeProductionHost();
    try {
      await expect(requestStatus(host.control.socketPath)).resolves.toMatchObject({ product: { daemon: { status: "healthy", mode: "empty" } } });
      await expect(host.productState.patch({ view: "model" })).resolves.toMatchObject({ generation: 1, state: { view: "model" } });
      await expect(requestStatus(host.control.socketPath)).resolves.toMatchObject({ product: { daemon: { status: "healthy", mode: "empty" } } });

      await host.close();
      host = await composeProductionHost();
      await expect(host.productState.get()).resolves.toMatchObject({ generation: 1, state: { view: "model" } });
      await expect(requestStatus(host.control.socketPath)).resolves.toMatchObject({ product: { daemon: { status: "healthy", mode: "empty" } } });
    } finally {
      await host.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("moves an issued browser ticket from pending to redeemed without returning tokens", async () => {
    const dataDirectory = isolatedDataDirectory();
    const socketPath = join(dataDirectory, "connectd.sock");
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
      rmSync(dataDirectory, { recursive: true, force: true });
    }
  });

  it("rejects a raw ticket at the receipt operation", async () => {
    const dataDirectory = isolatedDataDirectory();
    const socketPath = join(dataDirectory, "connectd.sock");
    const host = await composeProductionHost();
    try { await expect(requestBrowserReceipt("raw-ticket", socketPath)).rejects.toThrow(/SHA-256 ticket identifier/); } finally { await host.close(); rmSync(dataDirectory, { recursive: true, force: true }); }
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
    // SAFETY: this fixed PRAGMA projection always returns the named integer column.
    expect((verify.prepare("PRAGMA application_id").get() as { application_id: number }).application_id).toBe(0x12345678);
    // SAFETY: this fixed PRAGMA projection always returns the named integer column.
    expect((verify.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(0);
    expect(verify.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='foreign_state'").all()).toHaveLength(1);
    verify.close();
    rmSync(directory, { recursive: true, force: true });
  });
});

const readyPlan = (plan: ConnectionPlanV1): Extract<ConnectionPlanV1, { status: "ready" }> => {
  if (plan.status !== "ready") throw new Error(`expected a ready plan, got ${plan.status}`);
  return plan;
};

const approve = (plan: Extract<ConnectionPlanV1, { status: "ready" }>) =>
  createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "conformance", confirmedAt: new Date().toISOString() });

/** Records what reached the credential store so a test can prove nothing was written. */
const recordingStore = (): CredentialStore & { readonly writes: CredentialLocator[]; readonly removals: CredentialLocator[] } => {
  const writes: CredentialLocator[] = [];
  const removals: CredentialLocator[] = [];
  const held = new Map<string, string>();
  return {
    writes,
    removals,
    put: async (locator, secret) => { writes.push(locator); held.set(locator.account, secret); },
    read: async (locator) => held.get(locator.account),
    present: async (locator) => held.has(locator.account),
    remove: async (locator) => { removals.push(locator); held.delete(locator.account); },
  };
};

/**
 * An upstream that answers.
 *
 * Every test below is about the two-store write, not about the network, so the
 * outbound check is stubbed. The test that is about the check uses its own stub
 * that refuses, and proves nothing is saved when it does.
 */
const reachableUpstream = { listModels: async (): Promise<readonly string[]> => ["stub-model"] };

const isolatedDataDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-model-"));
  process.env.ENCLAVIS_CONNECT_DATA_DIR = directory;
  process.env.ENCLAVIS_CONNECT_SOCKET = join(directory, "connectd.sock");
  return directory;
};

describe("a model connection survives a daemon restart", () => {
  it("moves the product from empty to active and keeps the connection across a restart", async () => {
    const directory = isolatedDataDirectory();
    // A local upstream that serves a model list, so the production probe measures a real answer.
    const upstream = createServer((request, response) => { response.setHeader("content-type", "application/json"); response.end(request.url === "/v1/models" ? JSON.stringify({ data: [{ id: "stub-model" }] }) : "{}"); });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    const hostPort = `127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
    let host: ProductionHost = await composeProductionHost();
    try {
      await expect(host.projection.snapshot()).resolves.toMatchObject({ daemon: { mode: "empty" }, connections: { status: "empty", generation: 0 } });

      const plan = readyPlan(await host.connections.prepare({ kind: "add_model", provider: "ollama", endpoint: `http://${hostPort}/v1`, credential: { kind: "none" } }));
      expect(plan.command).toEqual({ kind: "add_model", provider: "ollama", endpoint: `http://${hostPort}/v1`, label: `ollama at ${hostPort}`, credential: { kind: "none" } });
      expect(plan.expectedGeneration).toBe(0);

      const result = await host.connections.apply(plan.planId, approve(plan));
      expect(result).toMatchObject({ schema: "ConnectionResultV1", status: "applied", planId: plan.planId, currentGeneration: 1 });

      // A lost response is answered with the settled outcome, not a second effect.
      await expect(host.connections.apply(plan.planId, approve(plan))).resolves.toEqual(result);

      const active = await host.projection.snapshot();
      expect(active.daemon).toMatchObject({ status: "healthy", mode: "active" });
      expect(active.connections).toMatchObject({ status: "ready", generation: 1 });
      expect(active.connections.models).toHaveLength(1);
      expect(active.connections.models[0]).toMatchObject({ authorityId: "local", provider: "ollama", label: `ollama at ${hostPort}`, enabled: true, generation: 1 });

      await host.close();
      host = await composeProductionHost();
      const restartedHost = host;
      // The restart asks the upstream again in the background, and a slow machine may not have the answer at the first look.
      const restarted = await vi.waitFor(async () => {
        const snapshot = await restartedHost.projection.snapshot();
        expect(snapshot.connections.models[0]?.detail?.identity.lastChecked).toMatchObject({ status: "available", provenance: "canonical_probe" });
        return snapshot;
      }, { timeout: 20_000, interval: 100 });
      expect(restarted.daemon.mode).toBe("active");
      // The only thing that moves is when Connect last checked.
      const checked = restarted.connections.models[0]?.detail?.identity.lastChecked;
      expect(checked).toMatchObject({ status: "available", provenance: "canonical_probe" });
      expect(restarted.connections.models).toEqual(active.connections.models.map((model) => model.detail === undefined ? model : { ...model, detail: { ...model.detail, identity: { ...model.detail.identity, lastChecked: checked } } }));
    } finally {
      await host.close();
      upstream.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps a stale same-endpoint plan from writing, then admits a labelled second account", async () => {
    const directory = isolatedDataDirectory();
    const host = await composeProductionHost();
    const store = recordingStore();
    const owner = createLocalConnections({ database: host.database.database, credentials: store, probe: reachableUpstream });
    try {
      const first = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", label: "primary vLLM account", credential: { kind: "api_key", value: "first-key" } }));
      // Both plans are prepared before either applies, so both bind to the same
      // source state. The second must lose rather than write a second connection.
      const second = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", label: "secondary vLLM account", credential: { kind: "api_key", value: "second-key" } }));
      expect(JSON.stringify([first, second])).not.toContain("first-key");
      expect(JSON.stringify([first, second])).not.toContain("second-key");

      await expect(owner.apply(first.planId, approve(first))).resolves.toMatchObject({ status: "applied" });
      expect(store.writes).toHaveLength(1);

      await expect(owner.apply(second.planId, approve(second))).resolves.toEqual({ schema: "ConnectionResultV1", planId: second.planId, status: "rejected", reason: "generation_conflict" });
      // The losing plan wrote nothing, so no credential outlives a change that never happened.
      expect(store.writes).toHaveLength(1);
      expect(store.removals).toHaveLength(0);

      // Same-endpoint accounts are distinct labelled targets.  Only the stale
      // prepared plan loses; a fresh target may be added after the first settles.
      const replacement = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", label: "secondary vLLM account", credential: { kind: "api_key", value: "third-key" } }));
      await expect(owner.apply(replacement.planId, approve(replacement))).resolves.toMatchObject({ status: "applied" });
      expect(store.writes).toHaveLength(2);

      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "ready", generation: 2, models: [expect.objectContaining({ label: "primary vLLM account" }), expect.objectContaining({ label: "secondary vLLM account" })] });
      // Only the opaque locator is persisted; the key itself never reaches a row.
      expect(readFileSync(host.database.path).includes("first-key")).toBe(false);
    } finally {
      await host.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses an unusable endpoint, and an owner denial applies nothing", async () => {
    const directory = isolatedDataDirectory();
    const host = await composeProductionHost();
    const store = recordingStore();
    const owner = createLocalConnections({ database: host.database.database, credentials: store, probe: reachableUpstream });
    try {
      for (const endpoint of ["http://models.example/v1", "https://user:secret@models.example/v1", "ftp://models.example", "not a url"]) {
        await expect(owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "none" } })).resolves.toMatchObject({ status: "rejected", reason: "invalid_command" });
      }

      const plan = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "api_key", value: "denied-key" } }));
      const denial = createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "deny", confirmationContext: "conformance", confirmedAt: new Date().toISOString() });
      await expect(owner.apply(plan.planId, denial)).resolves.toEqual({ schema: "ConnectionResultV1", planId: plan.planId, status: "rejected", reason: "owner_denied" });
      expect(store.writes).toHaveLength(0);
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });
    } finally {
      await host.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("expires a plan the owner leaves unconfirmed", async () => {
    const directory = isolatedDataDirectory();
    const host = await composeProductionHost();
    let clock = new Date("2026-08-19T09:00:00.000Z");
    const owner = createLocalConnections({ database: host.database.database, credentials: recordingStore(), probe: reachableUpstream, now: () => clock });
    try {
      const plan = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "none" } }));
      clock = new Date("2026-08-19T09:05:01.000Z");
      await expect(owner.apply(plan.planId, approve(plan))).resolves.toEqual({ schema: "ConnectionResultV1", planId: plan.planId, status: "rejected", reason: "plan_expired" });
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty" });
    } finally {
      await host.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

/*
 * The adapter runs against a keychain file this test makes and deletes, never the login keychain.
 * The test leaves the user's keychain search list as it found it.
 */
const security = (...args: string[]): string => execFileSync("/usr/bin/security", args, { encoding: "utf8" });

describe("the macOS credential adapter", () => {
  it.skipIf(process.platform !== "darwin")("stores, reads back and removes credential material (macOS only: it drives the macOS keychain through /usr/bin/security; Linux and Windows keep secrets in the sealed file)", async () => {
    const searchList = security("list-keychains", "-d", "user");
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-keychain-"));
    const keychain = join(directory, "conformance.keychain-db");
    const password = randomBytes(16).toString("hex");
    const store = createOsCredentialStore({ keychain });
    const locator = credentialLocator(`conformance-${process.pid}`, "api_key", 1);
    try {
      security("create-keychain", "-p", password, keychain);
      security("unlock-keychain", "-p", password, keychain);
      security("set-keychain-settings", keychain);
      await expect(store.read(locator)).resolves.toBeUndefined();
      await store.put(locator, "sk-conformance-value");
      await expect(store.read(locator)).resolves.toBe("sk-conformance-value");
      // The default keychain never holds it.
      await expect(createOsCredentialStore().read(locator)).resolves.toBeUndefined();
      await store.put(locator, "sk-conformance-rotated");
      await expect(store.read(locator)).resolves.toBe("sk-conformance-rotated");
      // A provider token longer than one chunk round-trips through the chunk format.
      const longCredential = `sk-${"a".repeat(192)}`;
      await store.put(locator, longCredential);
      await expect(store.read(locator)).resolves.toBe(longCredential);
      await expect(store.put(locator, "")).rejects.toThrow(/empty credential material/);
      await expect(store.put(locator, "line\nbreak")).rejects.toThrow(/line break/);
      await store.remove(locator);
      await expect(store.read(locator)).resolves.toBeUndefined();
      // Removing what is already gone is the intended terminal state, so a repeated
      // disconnect settles instead of failing.
      await expect(store.remove(locator)).resolves.toBeUndefined();
    } finally {
      try { if (existsSync(keychain)) security("delete-keychain", keychain); } finally { rmSync(directory, { recursive: true, force: true }); }
    }
    expect(security("list-keychains", "-d", "user")).toBe(searchList);
  }, 20_000);
});

/**
 * The two-store write and what happens when it is interrupted.
 *
 * A model connection lives in two places: a row in SQLite and material in the
 * macOS credential store. Every test below is one way that pair can be torn
 * apart, and each has a positive control so a rule that stopped working would
 * be visible rather than silently passing.
 */
describe("an interrupted model connection write", () => {
  const ownerDatabase = () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-durability-"));
    // A refused open writes a fault report into the data directory; run alone, it would be the owner's own.
    process.env.ENCLAVIS_CONNECT_DATA_DIR = directory;
    return { directory, database: openOwnerDatabase(join(directory, "connect.sqlite")) };
  };

  it("clears an unfinished write and its material at the next start", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const locator = credentialLocator("interrupted", "api_key", 1);
      await store.put(locator, "orphan-key");
      insertStagedModelConnection(database.database, {
        connectionId: "interrupted", provider: "vllm", endpoint: "https://models.example/v1", label: "interrupted",
        enabled: true, generation: 1, revision: 1, lifecycleState: "staging", credentialKind: "api_key",
        credentialLocator: locator.account, accountLabel: undefined, planId: "interrupted-plan", planDigest: "0".repeat(64),
      }, "2026-08-19T09:00:00.000Z");
      // Control: the unfinished write is really there before the next start runs.
      expect(listStagedModelConnections(database.database)).toHaveLength(1);
      await expect(store.read(locator)).resolves.toBe("orphan-key");

      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });
      expect(listStagedModelConnections(database.database)).toHaveLength(0);
      await expect(store.read(locator)).resolves.toBeUndefined();
      expect(store.removals).toEqual([{ kind: "api_key", account: locator.account }]);
      // The upstream is free again, so the owner can simply connect a second time.
      await expect(owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "none" } })).resolves.toMatchObject({ status: "ready" });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("clears an unfinished write that the first attempt could not remove", async () => {
    const { directory, database } = ownerDatabase();
    // A store that fails the write and then fails to clean up after itself. That
    // pair is what leaves a staging row behind while the daemon keeps running.
    const held = new Map();
    let failing = true;
    const store = {
      put: async (locator, secret) => { if (failing) throw new Error("keychain is locked"); held.set(locator.account, secret); },
      read: async (locator) => held.get(locator.account),
      remove: async (locator) => { if (failing) throw new Error("keychain is locked"); held.delete(locator.account); },
    };
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const first = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "api_key", value: "first-attempt-key" } }));
      await expect(owner.apply(first.planId, approve(first))).resolves.toMatchObject({ status: "rejected", reason: "apply_failed" });
      // The unfinished write is still there, still holding the unique index on
      // this upstream, and the daemon has not restarted.
      expect(listStagedModelConnections(database.database)).toHaveLength(1);

      failing = false;
      const second = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "api_key", value: "second-attempt-key" } }));
      await expect(owner.apply(second.planId, approve(second))).resolves.toMatchObject({ status: "applied" });
      expect(listStagedModelConnections(database.database)).toHaveLength(0);
      expect((await owner.snapshot({ authorityId: "local" })).models).toHaveLength(1);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("answers a repeated apply after a restart with the settled outcome", async () => {
    const { directory, database } = ownerDatabase();
    const path = database.path;
    const store = recordingStore();
    let reopened = database;
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const plan = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "api_key", value: "restart-key" } }));
      const confirmation = approve(plan);
      const first = await owner.apply(plan.planId, confirmation);
      expect(first).toMatchObject({ status: "applied" });
      expect(store.writes).toHaveLength(1);

      database.close();
      reopened = openOwnerDatabase(path);
      const restarted = createLocalConnections({ database: reopened.database, credentials: store, probe: reachableUpstream });
      // The plan is gone from memory, so only the database can answer. It must
      // answer with the outcome, not with a second connection.
      await expect(restarted.apply(plan.planId, confirmation)).resolves.toEqual(first);
      expect(store.writes).toHaveLength(1);
      await expect(restarted.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "ready", generation: 1 });
      expect((await restarted.snapshot({ authorityId: "local" })).models).toHaveLength(1);
    } finally {
      reopened.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("settles one of two applies that run at the same time", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: reachableUpstream });
      const first = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://one.example/v1", credential: { kind: "api_key", value: "one-key" } }));
      const second = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://two.example/v1", credential: { kind: "api_key", value: "two-key" } }));
      // Both were prepared against the empty state, so both believe they may write.
      expect(first.expectedSourceDigest).toBe(second.expectedSourceDigest);

      const outcomes = await Promise.all([owner.apply(first.planId, approve(first)), owner.apply(second.planId, approve(second))]);
      expect(outcomes.filter((outcome) => outcome.status === "applied")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === "rejected" && outcome.reason === "generation_conflict")).toHaveLength(1);
      expect(store.writes).toHaveLength(1);
      expect((await owner.snapshot({ authorityId: "local" })).models).toHaveLength(1);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("saves nothing when the upstream does not answer", async () => {
    const { directory, database } = ownerDatabase();
    const store = recordingStore();
    let answers = false;
    try {
      const owner = createLocalConnections({ database: database.database, credentials: store, probe: { listModels: async () => (answers ? ["stub-model"] : undefined) } });
      const refused = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "api_key", value: "unverified-key" } }));
      await expect(owner.apply(refused.planId, approve(refused))).resolves.toMatchObject({ status: "rejected", reason: "verification_failed" });
      // The key was written to reach the upstream, so it must be taken back out
      // again, and the row it belonged to must not survive the failure.
      expect(store.removals).toHaveLength(1);
      expect(await store.read(store.writes[0]!)).toBeUndefined();
      expect(listStagedModelConnections(database.database)).toHaveLength(0);
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ status: "empty", models: [] });

      // Control: the same command against an upstream that answers is applied,
      // so the refusal above came from the check and not from anything else.
      answers = true;
      const accepted = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "api_key", value: "verified-key" } }));
      await expect(owner.apply(accepted.planId, approve(accepted))).resolves.toMatchObject({ status: "applied" });
      expect((await owner.snapshot({ authorityId: "local" })).models).toHaveLength(1);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses an endpoint or a secret that could carry credential material somewhere it must not go", async () => {
    const { directory, database } = ownerDatabase();
    try {
      const owner = createLocalConnections({ database: database.database, credentials: recordingStore(), probe: reachableUpstream });
      for (const endpoint of ["https://models.example/v1?api-key=leak", "https://models.example/v1#api-key=leak"]) {
        await expect(owner.prepare({ kind: "add_model", provider: "vllm", endpoint, credential: { kind: "none" } })).resolves.toMatchObject({ status: "rejected", reason: "invalid_command" });
      }
      for (const value of [" padded-key", "padded-key ", "padded-key\t"]) {
        await expect(owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "api_key", value } })).resolves.toMatchObject({ status: "rejected", reason: "invalid_command" });
      }
      // Control: the same endpoint and the same key without the padding are accepted.
      const plan = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1", credential: { kind: "api_key", value: "padded-key" } }));
      await expect(owner.apply(plan.planId, approve(plan))).resolves.toMatchObject({ status: "applied" });
      // A trailing slash canonicalizes to the same endpoint, while a labelled
      // account remains an independently selectable connection target.
      const secondAccount = readyPlan(await owner.prepare({ kind: "add_model", provider: "vllm", endpoint: "https://models.example/v1/", label: "uncredentialed vLLM account", credential: { kind: "none" } }));
      await expect(owner.apply(secondAccount.planId, approve(secondAccount))).resolves.toMatchObject({ status: "applied" });
      await expect(owner.snapshot({ authorityId: "local" })).resolves.toMatchObject({ models: [expect.any(Object), expect.objectContaining({ label: "uncredentialed vLLM account" })] });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a database whose version number claims a schema it does not have", () => {
    const { directory, database } = ownerDatabase();
    const path = database.path;
    database.close();
    // Control: untouched, the same file opens.
    openOwnerDatabase(path).close();
    const tamper = new DatabaseSync(path);
    tamper.exec("ALTER TABLE model_connections DROP COLUMN plan_digest;");
    tamper.close();
    const corruptedBytes = readFileSync(path);
    expect(() => openOwnerDatabase(path)).toThrow(/refused unknown schema lineage before metadata mutation/);
    // Buffer.equals, not toEqual: toEqual walks the 1 MiB file one byte at a time and takes seconds.
    expect(readFileSync(path).equals(corruptedBytes)).toBe(true);
    rmSync(directory, { recursive: true, force: true });
  });

  it("refuses an unbranded database that already holds another program's tables", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-unbranded-"));
    const path = join(directory, "connect.sqlite");
    const foreign = new DatabaseSync(path);
    foreign.exec("CREATE TABLE notes (id TEXT);");
    foreign.close();
    expect(() => openOwnerDatabase(path)).toThrow(/foreign database/);
    // Schema that is not a table is still somebody's schema. Only a file holding
    // nothing at all can be the remains of a start that died before branding.
    const viewPath = join(directory, "view.sqlite");
    const view = new DatabaseSync(viewPath);
    view.exec("CREATE VIEW notes AS SELECT 1 AS id;");
    view.close();
    expect(() => openOwnerDatabase(viewPath)).toThrow(/foreign database/);
    // Control: a file with no schema at all is a start that died before branding, so it is adopted.
    const emptyPath = join(directory, "empty.sqlite");
    new DatabaseSync(emptyPath).close();
    const adopted = openOwnerDatabase(emptyPath);
    expect(adopted.schemaVersion).toBe(latestSchemaVersion);
    adopted.close();
    rmSync(directory, { recursive: true, force: true });
  });
});
