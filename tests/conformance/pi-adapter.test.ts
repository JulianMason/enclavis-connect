import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPiAdapter } from "../../packages/connect/src/internal/agents/adapters/pi.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";

const installation = (path: string): AgentInstallationV1 => ({ agentId: "pi", displayName: "Pi", binaryPath: "/opt/homebrew/bin/pi", binaryVersion: "0.80.3", configPath: path, supported: true });
const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43121", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "small" };

describe("the Pi configuration Connect writes", () => {
  it("uses Pi's documented provider schema without persisting a pass", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-pi-"));
    try {
      const adapter = createPiAdapter({ agentDir: directory });
      const original = '{\n  "providers": {\n    "owner": { "baseUrl": "https://owner.invalid" }\n  }\n}\n';
      const compiled = adapter.compileManagedFragment(installation(join(directory, "models.json")), original, surface);
      expect(compiled?.bytes).toContain('"api": "openai-responses"');
      expect(compiled?.bytes).toContain('"apiKey": "$ENCLAVIS_CONNECT_TOKEN"');
      expect(compiled?.bytes).toContain('"authHeader": true');
      expect(compiled?.bytes).toContain('"owner"');
      expect(compiled?.bytes).not.toContain("sk-");
      expect(adapter.holdsConnect(compiled?.bytes, surface.modelOrigin)).toBe(true);
      const launched = adapter.launchArguments(installation(join(directory, "models.json")), compiled?.bytes, ["--print", "hello"]);
      expect(launched?.slice(0, 2)).toEqual(["--extension", expect.stringMatching(/pi-connect-extension\.mjs$/)]);
      expect(launched?.slice(2)).toEqual(["--model", "enclavis-connect/small", "--print", "hello"]);
      expect(adapter.launchArguments(installation(join(directory, "models.json")), compiled?.bytes, ["--model", "owner/model"])).toBeUndefined();
      const removed = adapter.removeManagedFragment(installation(join(directory, "models.json")), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true });
      expect(removed?.bytes).toBe(original);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("detects the real Pi version boundary and routes a tool-bearing plan through its shipped extension", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-pi-"));
    try {
      const binary = join(directory, "pi");
      writeFileSync(binary, '#!/bin/sh\n[ "$1" = "--version" ] && echo "0.80.3"\n');
      chmodSync(binary, 0o755);
      const adapter = createPiAdapter({ searchPath: directory, agentDir: directory });
      expect((await adapter.detect())?.supported).toBe(true);
      const compiled = adapter.compileManagedFragment(installation(join(directory, "models.json")), undefined, { ...surface, toolUrl: "http://127.0.0.1:43121/mcp" });
      expect(compiled?.redactedChanges).toContain("Connect's Pi launcher adds its shipped local tool extension; it speaks only to Connect's authenticated localhost MCP surface.");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
