import { describe, expect, it } from "vitest";
import { composeProductionHost } from "../../packages/connect/src/internal/composition/compose.js";

describe("sole C0 composition path", () => {
  it("projects identical empty snapshots through the daemon-owned owners", async () => {
    const dataDirectory = `/tmp/enclavis-connect-test-${process.pid}`;
    process.env.ENCLAVIS_CONNECT_DATA_DIR = dataDirectory;
    process.env.ENCLAVIS_CONNECT_SOCKET = `${dataDirectory}/connectd.sock`;
    const host = await composeProductionHost();
    try {
      expect(host.projection.snapshot()).toEqual({
        schema: "ProductProjectionV1",
        daemon: { status: "healthy", mode: "offline-empty", socketTransport: "unix-domain" },
        connections: { schema: "ConnectionSnapshotV1", authorityId: "local", status: "empty", models: [], toolSources: [], generation: 0 },
        catalogue: { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [] },
        agentAccess: { schema: "AgentSnapshotV1", status: "empty", agents: [] },
      });
      expect(host.database.schemaVersion).toBe(1);
      expect(host.database.path).toContain("connect.sqlite");
    } finally {
      await host.close();
    }
  });
});
