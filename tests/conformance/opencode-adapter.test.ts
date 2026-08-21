import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createOpenCodeAdapter } from "../../packages/connect/src/internal/agents/adapters/opencode.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";

const installation = (path: string): AgentInstallationV1 => ({ agentId: "opencode", displayName: "OpenCode", binaryPath: "/opt/homebrew/bin/opencode", binaryVersion: "1.14.50", configPath: path, supported: true });
const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43121", toolUrl: "http://127.0.0.1:43121/mcp", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "small", toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 1, resourceKind: "tool", operationKey: "echo" }, catalogueRevision: 1 } };
const modelOnlySurface: ConnectSurfaceV1 = { modelOrigin: surface.modelOrigin, tokenEnvName: surface.tokenEnvName, modelKey: surface.modelKey };

describe("the OpenCode configuration Connect writes", () => {
  it("writes and removes only its provider for a model-first attachment", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    try {
      const adapter = createOpenCodeAdapter({ home: directory });
      const compiled = adapter.compileManagedFragment(installation(join(directory, "opencode.jsonc")), "{}\n", modelOnlySurface);
      expect(compiled?.bytes).toContain('"providers"');
      expect(compiled?.bytes).not.toContain('"mcp"');
      expect(adapter.holdsConnect(compiled?.bytes, modelOnlySurface.modelOrigin)).toBe(true);
      expect(adapter.removeManagedFragment(installation(join(directory, "opencode.jsonc")), compiled?.bytes, { fileExistedBefore: true })?.bytes).not.toContain('"enclavis-connect"');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("adds only its provider and MCP server, then removes that exact managed shape", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    try {
      const adapter = createOpenCodeAdapter({ home: directory });
      const original = '{\n  "permission": { "bash": "ask" }\n}\n';
      const compiled = adapter.compileManagedFragment(installation(join(directory, "opencode.jsonc")), original, surface);
      expect(compiled?.bytes).toContain('"enclavis-connect"');
      expect(compiled?.bytes).toContain('"baseURL": "http://127.0.0.1:43121/v1"');
      expect(compiled?.bytes).toContain('"Authorization": "Bearer {env:ENCLAVIS_CONNECT_TOKEN}"');
      expect(adapter.holdsConnect(compiled?.bytes, surface.modelOrigin)).toBe(true);
      const removed = adapter.removeManagedFragment(installation(join(directory, "opencode.jsonc")), compiled?.bytes, { fileExistedBefore: true });
      expect(removed?.bytes).toContain('"permission"');
      expect(removed?.bytes).not.toContain('"enclavis-connect"');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("leaves an entry that merely borrows Connect's name alone", () => {
    const adapter = createOpenCodeAdapter();
    const ownerEntry = JSON.stringify({ model: "enclavis-connect/small", providers: { "enclavis-connect": { name: "Enclavis Connect", package: "other-provider", settings: { baseURL: "http://127.0.0.1:43121/v1" }, models: { small: { modelID: "small" } }, env: ["ENCLAVIS_CONNECT_TOKEN"] } }, mcp: { servers: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:43121/mcp", headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" }, codemode: false } } } });
    expect(adapter.holdsOwnFragment(ownerEntry)).toBe(false);
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.jsonc"), ownerEntry, { fileExistedBefore: true })).toBeUndefined();
  });
});
