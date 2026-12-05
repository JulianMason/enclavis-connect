import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: [
      { find: "enclavis-connect/client", replacement: resolve(process.cwd(), "packages/connect/src/client.ts") },
      { find: "enclavis-connect/connections", replacement: resolve(process.cwd(), "packages/connect/src/connections/index.ts") },
      { find: "enclavis-connect/catalogue", replacement: resolve(process.cwd(), "packages/connect/src/catalogue/index.ts") },
      { find: "enclavis-connect/agent-access", replacement: resolve(process.cwd(), "packages/connect/src/agent-access/index.ts") },
      { find: "enclavis-connect", replacement: resolve(process.cwd(), "packages/connect/src/index.ts") },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    setupFiles: ["tests/support/event-loop-turn.ts"],
    // GitHub's Intel Mac runners run the heaviest database and 32 MiB request tests several times slower.
    testTimeout: 20_000,
    env: { ENCLAVIS_CONNECT_SCRATCH_PRICE_FEED: "off" },
    // On Windows the first owner database and the first sealed key each start Windows PowerShell, which takes seconds on a cold runner.
    ...(process.platform === "win32" ? { testTimeout: 30_000, hookTimeout: 30_000 } : {}),
  },
});
