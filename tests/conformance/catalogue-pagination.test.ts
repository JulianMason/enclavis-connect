import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedToolConnection, replaceCatalogueTools, settleStagedToolConnection } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import type { CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import type { ToolCallChannel } from "../../packages/connect/src/internal/upstream/mcp-client.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const remove of cleanup.splice(0).reverse()) remove(); });

const catalogueWith = (count: number) => {
  const directory = mkdtempSync(join(tmpdir(), "connect-page-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const owner = openOwnerDatabase(join(directory, "connect.sqlite"));
  cleanup.push(() => owner.close());
  const at = new Date(0).toISOString();
  insertStagedToolConnection(owner.database, {
    connectionId: "source", protocol: "mcp", source: "http://127.0.0.1:9999/mcp", label: "Source", enabled: true, generation: 1,
    lifecycleState: "staging", credentialKind: "none", credentialLocator: undefined, accountLabel: undefined, planId: "plan", planDigest: "d".repeat(64), revision: 1,
  }, at);
  replaceCatalogueTools(owner.database, "source", Array.from({ length: count }, (_, index) => ({
    connectionId: "source", connectionGeneration: 1, operationKey: `operation-${String(index).padStart(3, "0")}`,
    label: `Operation ${index}`, description: "A complete normalized operation", inputSchema: "{}",
  })), at);
  settleStagedToolConnection(owner.database, "source", at);
  const credentials: CredentialStore = { put: async () => undefined, read: async () => undefined, present: async () => false, remove: async () => undefined };
  const tools: ToolCallChannel = { callTool: async () => ({ outcome: "refused", message: "not called" }) };
  return { catalogue: createLocalCatalogue({ database: owner.database, credentials, tools }), database: owner.database };
};

describe("catalogue revision-bound pagination", () => {
  it("returns deterministic bounded pages and rejects a cursor once the catalogue revision changes", async () => {
    const { catalogue, database } = catalogueWith(51);
    const first = await catalogue.search({ resourceKind: "tool" });
    expect(first).toMatchObject({ status: "ready", authorityRevision: 1, total: 51 });
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.items[0]?.address.operationKey).toBe("operation-000");

    const second = await catalogue.search({ resourceKind: "tool", cursor: first.nextCursor ?? undefined });
    expect(second).toMatchObject({ status: "ready", authorityRevision: 1, nextCursor: null, total: 51 });
    expect(second.items.map((item) => item.address.operationKey)).toEqual(["operation-050"]);

    ownerChange(database);
    const stale = await catalogue.search({ resourceKind: "tool", cursor: first.nextCursor ?? undefined });
    expect(stale).toEqual({ schema: "SearchPageV1", status: "catalogue_changed", items: [], nextCursor: null, total: 0, authorityRevision: 2 });
  });
});

const ownerChange = (database: ReturnType<typeof openOwnerDatabase>["database"]): void => {
  database.prepare("UPDATE tool_connections SET revision = 2, updated_at = ? WHERE connection_id = 'source'").run(new Date(1).toISOString());
};
