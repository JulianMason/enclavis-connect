import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDroidAdapter } from "../../packages/connect/src/internal/agents/adapters/droid.js";
import { prepareAgentLaunchEnvironment } from "../../packages/connect/src/internal/agents/launch-environment.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43123", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "droid-for-test", toolUrl: "http://127.0.0.1:43123/mcp", toolKey: "invoke" };
interface DroidFixture { readonly root: string; readonly settings: string; readonly mcp: string; readonly installation: AgentInstallationV1 }
const fixture = (): DroidFixture => {
  const root = mkdtempSync(join(tmpdir(), "enclavis-droid-adapter-")); roots.push(root);
  const settings = join(root, "settings.json"); const mcp = join(root, "mcp.json");
  return { root, settings, mcp, installation: { agentId: "droid", displayName: "Droid", binaryPath: "/usr/local/bin/droid", binaryVersion: "0.36.0", configPath: settings, supported: true } };
};

describe("Droid adapter", () => {
  it("uses global settings.json and user mcp.json with an environment-only pass", () => {
    const f = fixture(); const adapter = createDroidAdapter({ settingsPath: f.settings, mcpPath: f.mcp });
    const result = adapter.compileManagedFragment(f.installation, undefined, surface);
    expect(result?.bytes).toContain('\\"customModels\\"');
    expect(result?.bytes).toContain('\\"apiKey\\": \\"${ENCLAVIS_CONNECT_TOKEN}\\"');
    expect(result?.bytes).toContain('\\"type\\": \\"http\\"');
    expect(result?.bytes).not.toContain("grant-token");
    expect(adapter.launchArguments?.(f.installation, result?.bytes, ["--auto", "low"])).toEqual(["exec", "--model", "custom:Enclavis-Connect-0", "--auto", "low"]);
    const environment = prepareAgentLaunchEnvironment({ adapter, request: { installation: f.installation, source: result?.bytes, modelOrigin: surface.modelOrigin, grantToken: "grant-token-that-must-not-be-persisted" }, inherited: {} });
    expect(environment?.ENCLAVIS_CONNECT_TOKEN).toBe("grant-token-that-must-not-be-persisted");
    expect(result?.bytes).not.toContain("grant-token-that-must-not-be-persisted");
  });

  it("preserves unrelated documents, refuses collisions, and restores the exact composite source", async () => {
    const f = fixture(); writeFileSync(f.settings, JSON.stringify({ model: "owner/model", customModels: [{ model: "other", displayName: "Other" }] }, null, 2) + "\n"); writeFileSync(f.mcp, JSON.stringify({ mcpServers: { existing: { type: "http", url: "https://example.test/mcp" } } }, null, 2) + "\n");
    const adapter = createDroidAdapter({ settingsPath: f.settings, mcpPath: f.mcp }); const before = await adapter.readSource(f.installation); const result = adapter.compileManagedFragment(f.installation, before, surface);
    expect(result).toBeDefined(); await adapter.applyManagedFragment(f.installation, result?.bytes, before);
    expect(JSON.parse(readFileSync(f.settings, "utf8")).model).toBe("owner/model"); expect(JSON.parse(readFileSync(f.mcp, "utf8")).mcpServers.existing.url).toBe("https://example.test/mcp");
    expect(adapter.holdsConnect(await adapter.readSource(f.installation), surface.modelOrigin)).toBe(true);
    expect(adapter.removeManagedFragment(f.installation, result?.bytes, { fileExistedBefore: true, sourceMatchesManaged: true, restoreBytes: before })).toMatchObject({ bytes: before });
    const collision = adapter.compileManagedFragment(f.installation, JSON.stringify({ settings: JSON.stringify({ customModels: [{ displayName: "Enclavis Connect", model: "owner", baseUrl: "https://other.test/v1", apiKey: "owner-key", provider: "generic-chat-completion-api" }] }), mcp: JSON.stringify({}) }), surface);
    expect(collision).toBeUndefined();
  });

  it("detects only the documented supported version line", async () => {
    const f = fixture(); const binary = join(f.root, "droid"); writeFileSync(binary, "#!/bin/sh\nprintf 'Droid 0.36.0\\n'\n"); chmodSync(binary, 0o755);
    const adapter = createDroidAdapter({ searchPath: f.root, settingsPath: f.settings, mcpPath: f.mcp });
    await expect(adapter.detect()).resolves.toMatchObject({ agentId: "droid", binaryPath: binary, binaryVersion: "0.36.0", supported: true });
    expect(existsSync(join(f.root, ".factory", "settings.json"))).toBe(false);
  });

  it("uses the documented FACTORY_HOME override when no explicit home is supplied", async () => {
    const f = fixture(); const binary = join(f.root, "droid"); writeFileSync(binary, "#!/bin/sh\nprintf 'Droid 0.36.0\\n'\n"); chmodSync(binary, 0o755); const previous = process.env.FACTORY_HOME; process.env.FACTORY_HOME = f.root;
    try {
      const adapter = createDroidAdapter({ searchPath: f.root });
      await expect(adapter.detect()).resolves.toMatchObject({ configPath: f.settings });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = previous;
    }
  });

  it("uses an isolated project MCP overlay and Droid's canonical tool identity for a tool canary", async () => {
    const f = fixture(); const binary = join(f.root, "droid"); writeFileSync(binary, "#!/bin/sh\nset -eu\ntest -f \"$PWD/.factory/mcp.json\"\ngrep -F enclavis-connect \"$PWD/.factory/mcp.json\" >/dev/null\ngrep -F '${ENCLAVIS_CONNECT_TOKEN}' \"$PWD/.factory/mcp.json\" >/dev/null\ntest -n \"$ENCLAVIS_CONNECT_TOKEN\"\nprintf '%s\\n' \"$*\" | grep -F 'named mcp__enclavis-connect__invoke' >/dev/null\nprintf '%s\\n' \"$*\" | grep -Fv 'named enclavis-connect__invoke' >/dev/null\n"); chmodSync(binary, 0o755);
    const adapter = createDroidAdapter({ settingsPath: f.settings, mcpPath: f.mcp });
    const report = await adapter.runCanary?.({ installation: { ...f.installation, binaryPath: binary }, surface: { ...surface, toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "test", connectionGeneration: 1, resourceKind: "tool", operationKey: "read" }, catalogueRevision: 1, input: {} } }, grantToken: "test-pass", budgetMs: 5_000 }, "tool");
    expect(report).toMatchObject({ ran: true });
  });
});
