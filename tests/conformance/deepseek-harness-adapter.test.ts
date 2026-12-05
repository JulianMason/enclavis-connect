import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeepSeekHarnessAdapter } from "../../packages/connect/src/internal/agents/adapters/deepseek-harness.js";
import type { ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";
const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43123", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "dsh-test" };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
describe("DeepSeek Harness adapter", () => {
  it("reports no installation when dsh is absent", async () => { const adapter = createDeepSeekHarnessAdapter({ searchPath: "/path/that/does/not/exist", home: "/tmp/dsh-test" }); await expect(adapter.detect()).resolves.toBeUndefined(); });
  it.skipIf(process.platform === "win32")("records a discovered binary but refuses an uncertified attachment (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-dsh-adapter-")); roots.push(root); const binary = join(root, "dsh"); writeFakeBinary(binary, "#!/bin/sh\nprintf 'dsh 0.1.0\\n'\n");
    const adapter = createDeepSeekHarnessAdapter({ searchPath: root, home: join(root, ".dsh") }); const installation = await adapter.detect();
    expect(installation).toMatchObject({ agentId: "deepseek-harness", displayName: "DeepSeek Harness", binaryPath: binary, binaryVersion: "0.1.0", configPath: join(root, ".dsh", "cordis.patch.yml"), supported: false });
    expect(adapter.compileManagedFragment(installation!, undefined, surface)).toBeUndefined(); await expect(adapter.runCanary!({ installation: installation!, surface, grantToken: "test-pass", budgetMs: 100 }, "model")).resolves.toMatchObject({ ran: false });
  });
});
