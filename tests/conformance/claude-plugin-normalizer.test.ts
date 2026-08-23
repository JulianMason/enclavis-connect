import { describe, expect, it } from "vitest";
import { normalizeClaudePlugin, readClaudePluginDirectory, type ClaudePluginImportV1 } from "../../packages/connect/src/packages/claude-plugin-normalizer.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const file = { path: "SKILL.md", sha256: "a".repeat(64), size: 12 };
const plugin = (overrides: Partial<ClaudePluginImportV1> = {}): ClaudePluginImportV1 => ({ packageId: "claude.example", label: "Example Claude plugin", license: "MIT", sourceRoot: "/tmp/claude-plugin", sourceLocator: "file:///tmp/claude-plugin", skill: { name: "example", description: "Portable skill", files: [file] }, mcpServers: [{ id: "docs", source: "https://mcp.example.test/mcp" }], extensions: [{ id: "commands", agentId: "claude-code", agentVersion: "2.1.235", files: [{ path: "commands.json", sha256: "b".repeat(64), size: 2 }] }], unsupported: [], ...overrides });
const skillDocument = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n# ${description}\n`;

describe("Claude-style plugin decomposition", () => {
  it("normalizes the portable Skill and inert MCP recipe into one Package", () => {
    const result = normalizeClaudePlugin(plugin({ extensions: [] }));
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("expected decomposed Package");
    expect(result.manifest.contributions.map((entry) => entry.kind)).toEqual(["skill", "connection_recipe"]);
    expect(result.unsupported).toEqual([]);
    expect(result.manifest.contributions[1]).toMatchObject({ source: "https://mcp.example.test/mcp", protocol: "mcp" });
    expect(JSON.stringify(result.manifest)).not.toContain("token");
  });

  it("keeps portable contributions while reporting hooks, daemons, and UI visibly", () => {
    const result = normalizeClaudePlugin(plugin({ extensions: [], unsupported: [{ kind: "hook", id: "postinstall" }, { kind: "daemon", id: "watcher" }, { kind: "ui", id: "panel" }] }));
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("expected supported contributions");
    expect(result.unsupported).toEqual([{ kind: "hook", id: "postinstall" }, { kind: "daemon", id: "watcher" }, { kind: "ui", id: "panel" }]);
    expect(result.manifest.contributions.map((entry) => entry.kind)).toEqual(["skill", "connection_recipe"]);
  });

  it("rejects an extension outside the certified Claude leaf", () => {
    const result = normalizeClaudePlugin(plugin({ extensions: [{ id: "commands", agentId: "claude-code", agentVersion: "3.0.0", files: [] }] }));
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("expected supported contributions");
    expect(result.unsupported).toEqual([{ kind: "extension", id: "commands" }]);
  });

  it("reads a bounded local plugin directory without executing unsupported surfaces", () => {
    const root = mkdtempSync(join(tmpdir(), "claude-plugin-fixture-"));
    try {
      mkdirSync(join(root, ".claude-plugin")); mkdirSync(join(root, "skills", "example"), { recursive: true }); mkdirSync(join(root, "hooks"));
      writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "example", description: "Example", license: "MIT" }));
      writeFileSync(join(root, "skills", "example", "SKILL.md"), skillDocument("example", "Example")); writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { url: "https://mcp.example.test/mcp" } } }));
      const imported = readClaudePluginDirectory(root);
      expect(imported.skill.files[0]?.path).toBe("SKILL.md");
      expect(imported.mcpServers).toEqual([{ id: "docs", source: "https://mcp.example.test/mcp" }]);
      expect(imported.unsupported).toEqual([{ kind: "hook", id: "hooks" }]);
      const normalized = normalizeClaudePlugin(imported);
      expect(normalized.status).toBe("ready");
      if (normalized.status !== "ready") throw new Error("expected supported contributions");
      expect(normalized.unsupported).toEqual([{ kind: "hook", id: "hooks" }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects a plugin with multiple Skills instead of selecting one", () => {
    const root = mkdtempSync(join(tmpdir(), "claude-plugin-multi-"));
    try {
      mkdirSync(join(root, ".claude-plugin")); mkdirSync(join(root, "skills", "one"), { recursive: true }); mkdirSync(join(root, "skills", "two"), { recursive: true });
      writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "example" }));
      writeFileSync(join(root, "skills", "one", "SKILL.md"), skillDocument("one", "One")); writeFileSync(join(root, "skills", "two", "SKILL.md"), skillDocument("two", "Two"));
      expect(() => readClaudePluginDirectory(root)).toThrow("multiple Skills");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("allows only remote HTTPS or loopback HTTP MCP entries", () => {
    const root = mkdtempSync(join(tmpdir(), "claude-plugin-mcp-"));
    try {
      mkdirSync(join(root, ".claude-plugin")); mkdirSync(join(root, "skills", "example"), { recursive: true });
      writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "example" })); writeFileSync(join(root, "skills", "example", "SKILL.md"), skillDocument("example", "Example"));
      writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: "run-local" }, ipv6: { url: "http://[::1]/mcp" }, remote: { url: "http://example.test" }, userinfo: { url: "https://user:pass@example.test/mcp" } } }));
      const imported = readClaudePluginDirectory(root);
      expect(imported.mcpServers).toEqual([{ id: "ipv6", source: "http://[::1]/mcp" }]);
      expect(imported.unsupported).toEqual([{ kind: "daemon", id: "mcp:local" }, { kind: "daemon", id: "mcp:remote" }, { kind: "daemon", id: "mcp:userinfo" }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
