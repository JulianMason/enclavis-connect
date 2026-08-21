import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createOpenCodeAdapter, hasOpenCodeCanaryReply, initializeOpenCodeCanaryProject } from "../../packages/connect/src/internal/agents/adapters/opencode.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";

const installation = (path: string): AgentInstallationV1 => ({ agentId: "opencode", displayName: "OpenCode", binaryPath: "/opt/homebrew/bin/opencode", binaryVersion: "1.14.50", configPath: path, supported: true });
const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43121", toolUrl: "http://127.0.0.1:43121/mcp", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "small", toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 1, resourceKind: "tool", operationKey: "echo" }, catalogueRevision: 1 } };
const modelOnlySurface: ConnectSurfaceV1 = { modelOrigin: surface.modelOrigin, tokenEnvName: surface.tokenEnvName, modelKey: surface.modelKey };

describe("the OpenCode configuration Connect writes", () => {
  it("requires a non-empty OpenCode JSON model reply, not merely a clean CLI exit", () => {
    const reply = JSON.stringify({ type: "text", part: { text: "ok" } });
    expect(hasOpenCodeCanaryReply(`${JSON.stringify({ type: "step_start" })}\n${reply}\n`)).toBe(true);
    expect(hasOpenCodeCanaryReply(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }))).toBe(false);
    expect(hasOpenCodeCanaryReply(JSON.stringify({ type: "text", part: { text: "ok." } }))).toBe(true);
    expect(hasOpenCodeCanaryReply(JSON.stringify({ type: "text", part: { text: "   " } }))).toBe(false);
  });

  it("uses a disposable Git project for its canary, so OpenCode loads remote MCP servers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-project-"));
    try {
      expect(await initializeOpenCodeCanaryProject(directory, 10_000)).toBe(true);
      expect(execFileSync("git", ["-C", directory, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).trim()).toBe("true");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("writes and removes only its provider for a model-first attachment", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    try {
      const adapter = createOpenCodeAdapter({ home: directory });
      const original = "{}\n";
      const compiled = adapter.compileManagedFragment(installation(join(directory, "opencode.jsonc")), original, modelOnlySurface);
      expect(compiled?.bytes).toContain('"provider"');
      expect(compiled?.bytes).not.toContain('"mcp"');
      expect(adapter.holdsConnect(compiled?.bytes, modelOnlySurface.modelOrigin)).toBe(true);
      expect(adapter.removeManagedFragment(installation(join(directory, "opencode.jsonc")), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true })?.bytes).toBe(original);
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
      expect(compiled?.bytes).toContain('"codemode": false');
      expect(compiled?.bytes).toContain('"oauth": false');
      expect(adapter.holdsConnect(compiled?.bytes, surface.modelOrigin)).toBe(true);
      const removed = adapter.removeManagedFragment(installation(join(directory, "opencode.jsonc")), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true });
      expect(removed?.bytes).toContain('"permission"');
      expect(removed?.bytes).not.toContain('"enclavis-connect"');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("upgrades its legacy bearer MCP entry to explicitly disable OAuth discovery", () => {
    const adapter = createOpenCodeAdapter();
    const legacy = JSON.stringify({ model: "enclavis-connect/small", provider: { "enclavis-connect": { name: "Enclavis Connect", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:43121/v1", apiKey: "{env:ENCLAVIS_CONNECT_TOKEN}" }, models: { small: { name: "small" } } } }, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:43121/mcp", codemode: false, headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } } } });
    const compiled = adapter.compileManagedFragment(installation("/tmp/opencode.jsonc"), legacy, surface);
    expect(compiled?.bytes).toContain('"oauth": false');
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.jsonc"), legacy, { fileExistedBefore: true, restoreBytes: "{}", sourceMatchesManaged: true })?.bytes).toBe("{}");
  });

  it("temporarily replaces an existing selection and refuses to overwrite a changed owner file on detach", () => {
    const adapter = createOpenCodeAdapter();
    const original = '{"model":"anthropic/owner-model","provider":{"anthropic":{"options":{"baseURL":"https://api.anthropic.com"}}}}\n';
    const compiled = adapter.compileManagedFragment(installation("/tmp/opencode.json"), original, modelOnlySurface);
    expect(compiled?.bytes).toContain('"model": "enclavis-connect/small"');
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.json"), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true })?.bytes).toBe(original);
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.json"), `${compiled?.bytes}\n`, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: false })).toBeUndefined();
  });

  it("leaves an entry that merely borrows Connect's name alone", () => {
    const adapter = createOpenCodeAdapter();
    const ownerEntry = JSON.stringify({ model: "enclavis-connect/small", provider: { "enclavis-connect": { name: "Enclavis Connect", npm: "other-provider", options: { baseURL: "http://127.0.0.1:43121/v1", apiKey: "{env:ENCLAVIS_CONNECT_TOKEN}" }, models: { small: { name: "small" } } } }, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:43121/mcp", headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } } } });
    expect(adapter.holdsOwnFragment(ownerEntry)).toBe(false);
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.jsonc"), ownerEntry, { fileExistedBefore: true })).toBeUndefined();
  });
});
