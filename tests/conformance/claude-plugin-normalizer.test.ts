import { describe, expect, it } from "vitest";
import { normalizeClaudePlugin, type ClaudePluginImportV1 } from "../../packages/connect/src/packages/claude-plugin-normalizer.js";

const file = { path: "SKILL.md", sha256: "a".repeat(64), size: 12 };
const plugin = (overrides: Partial<ClaudePluginImportV1> = {}): ClaudePluginImportV1 => ({ packageId: "claude.example", label: "Example Claude plugin", license: "MIT", sourceRoot: "/tmp/claude-plugin", sourceLocator: "file:///tmp/claude-plugin", skill: { name: "example", description: "Portable skill", files: [file] }, mcpServers: [{ id: "docs", source: "https://mcp.example.test/mcp" }], extensions: [{ id: "commands", agentId: "claude-code", agentVersion: "2.1.235", files: [{ path: "commands.json", sha256: "b".repeat(64), size: 2 }] }], unsupported: [], ...overrides });

describe("Claude-style plugin decomposition", () => {
  it("normalizes the portable Skill and inert MCP recipe into one Package", () => {
    const result = normalizeClaudePlugin(plugin({ extensions: [] }));
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("expected decomposed Package");
    expect(result.manifest.contributions.map((entry) => entry.kind)).toEqual(["skill", "connection_recipe"]);
    expect(result.manifest.contributions[1]).toMatchObject({ source: "https://mcp.example.test/mcp", protocol: "mcp" });
    expect(JSON.stringify(result.manifest)).not.toContain("token");
  });

  it("rejects hooks, daemons, and UI visibly without importing or running them", () => {
    const result = normalizeClaudePlugin(plugin({ extensions: [], unsupported: [{ kind: "hook", id: "postinstall" }, { kind: "daemon", id: "watcher" }, { kind: "ui", id: "panel" }] }));
    expect(result).toEqual({ status: "rejected", unsupported: [{ kind: "hook", id: "postinstall" }, { kind: "daemon", id: "watcher" }, { kind: "ui", id: "panel" }] });
  });

  it("rejects an extension outside the certified Claude leaf", () => {
    const result = normalizeClaudePlugin(plugin({ extensions: [{ id: "commands", agentId: "claude-code", agentVersion: "3.0.0", files: [] }] }));
    expect(result).toEqual({ status: "rejected", unsupported: [{ kind: "extension", id: "commands" }] });
  });
});
