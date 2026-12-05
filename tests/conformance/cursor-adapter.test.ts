import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorAdapter } from "../../packages/connect/src/internal/agents/adapters/cursor.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43123", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "cursor-test", toolUrl: "http://127.0.0.1:43123/mcp", toolKey: "invoke" };
const installation = (root: string): AgentInstallationV1 => ({ agentId: "cursor-cli", displayName: "Cursor CLI", binaryPath: join(root, "cursor-agent"), binaryVersion: "2026.05.05", configPath: join(root, ".cursor", "mcp.json"), supported: true });

describe("Cursor CLI adapter", () => {
  it.skipIf(process.platform === "win32")("detects the installed cursor-agent release and documented global config (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-cursor-adapter-")); roots.push(root);
    const binary = join(root, "cursor-agent"); writeFakeBinary(binary, "#!/bin/sh\nprintf '2026.05.05-84a231c\\n'\n");
    await expect(createCursorAdapter({ searchPath: root, home: join(root, ".cursor") }).detect()).resolves.toMatchObject({ agentId: "cursor-cli", binaryPath: binary, binaryVersion: "2026.5.5", configPath: join(root, ".cursor", "mcp.json"), supported: true });
  });

  it("adds only the documented global MCP server, preserves other servers, and refuses model-only routing", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-cursor-adapter-")); roots.push(root); mkdirSync(join(root, ".cursor")); const config = join(root, ".cursor", "mcp.json");
    const original = JSON.stringify({ mcpServers: { existing: { type: "http", url: "https://example.test/mcp" } } }); writeFileSync(config, original);
    const adapter = createCursorAdapter({ configPath: config }); const result = adapter.compileManagedFragment(installation(root), original, surface);
    expect(result?.bytes).toContain('"enclavis-connect"'); expect(result?.bytes).toContain("${env:ENCLAVIS_CONNECT_TOKEN}"); expect(adapter.compileManagedFragment(installation(root), undefined, { ...surface, toolUrl: undefined })).toBeUndefined();
    await adapter.applyManagedFragment(installation(root), result?.bytes, original);
    expect(JSON.parse(readFileSync(config, "utf8")).mcpServers.existing.url).toBe("https://example.test/mcp");
    expect(adapter.holdsConnect(await adapter.readSource(installation(root)), surface.modelOrigin)).toBe(true);
    expect(adapter.removeManagedFragment(installation(root), result?.bytes, { fileExistedBefore: true, sourceMatchesManaged: true, restoreBytes: original })).toMatchObject({ bytes: original });
    expect(adapter.compileManagedFragment({ ...installation(root), supported: false }, original, surface)).toBeUndefined();
  });

  it("reports model canary as unsupported instead of inventing a provider route", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-cursor-adapter-")); roots.push(root); const install = installation(root); const adapter = createCursorAdapter();
    await expect(adapter.runCanary( { installation: install, surface, grantToken: "test-pass", budgetMs: 100 }, "model")).resolves.toMatchObject({ ran: false });
  });

  it.skipIf(process.platform === "win32")("returns bounded redacted stderr when the MCP canary fails (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-cursor-adapter-")); roots.push(root);
    const binary = join(root, "cursor-agent"); const secret = "cursor-pass-secret";
    writeFakeBinary(binary, `#!/bin/sh\nprintf 'upstream MCP failure token=${secret} Bearer ${secret}\\n' >&2\nexit 1\n`);
    const install = { ...installation(root), binaryPath: binary }; const adapter = createCursorAdapter();
    const result = await adapter.runCanary({ installation: install, surface: { ...surface, toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 1, resourceKind: "tool", operationKey: "invoke" }, catalogueRevision: 1, input: {} } }, grantToken: secret, budgetMs: 5_000 }, "tool");
    expect(result).toMatchObject({ ran: false });
    expect(result.detail).toContain("upstream MCP failure");
    expect(result.detail).not.toContain(secret);
    expect(result.detail).toContain("[redacted]");
  });
});
