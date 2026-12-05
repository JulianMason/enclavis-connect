import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenClawAdapter } from "../../packages/connect/src/internal/agents/adapters/openclaw.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43121", toolUrl: "http://127.0.0.1:43121/mcp", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "small" };
const roots: string[] = [];
const fixture = (): { readonly root: string; readonly installation: AgentInstallationV1 } => {
  const root = mkdtempSync(join(tmpdir(), "enclavis-connect-openclaw-"));
  roots.push(root);
  return { root, installation: { agentId: "openclaw", displayName: "OpenClaw", binaryPath: join(root, "openclaw"), binaryVersion: "2026.7.1", configPath: join(root, "openclaw.json"), supported: true } };
};
afterEach(() => { while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true }); });

describe("OpenClaw adapter", () => {
  it("adds only the named local OpenAI provider and HTTP MCP server", () => {
    const { installation } = fixture();
    const adapter = createOpenClawAdapter();
    const compiled = adapter.compileManagedFragment(installation, "// owner comment\n{ models: { mode: 'merge' } }\n", surface);
    expect(compiled?.bytes).toContain('"enclavis-connect"');
    expect(compiled?.bytes).toContain('"baseUrl": "http://127.0.0.1:43121/v1"');
    expect(compiled?.bytes).toContain('"apiKey": "${ENCLAVIS_CONNECT_TOKEN}"');
    expect(compiled?.bytes).toContain('"transport": "streamable-http"');
    expect(compiled?.bytes).toContain('"Authorization": "Bearer ${ENCLAVIS_CONNECT_TOKEN}"');
    expect(adapter.holdsConnect(compiled?.bytes, surface.modelOrigin)).toBe(true);
    expect(adapter.launchArguments?.(installation, compiled?.bytes, ["agent", "--local"])).toEqual(["agent", "--local", "--model", "enclavis-connect/small"]);
    expect(adapter.launchArguments?.(installation, compiled?.bytes, ["agent", "--model", "other/model"])).toBeUndefined();
  });

  it("restores untouched bytes and removes only its own settings after drift", () => {
    const { installation } = fixture();
    const adapter = createOpenClawAdapter();
    const before = "{\n  // owner setting\n  channels: { slack: { enabled: false } }\n}\n";
    const compiled = adapter.compileManagedFragment(installation, before, surface);
    expect(compiled).toBeDefined();
    expect(adapter.removeManagedFragment(installation, compiled?.bytes, { sourceMatchesManaged: true, restoreBytes: before, fileExistedBefore: true })?.bytes).toBe(before);
    const removed = adapter.removeManagedFragment(installation, `${compiled?.bytes}\n`, { sourceMatchesManaged: false, fileExistedBefore: true });
    expect(removed?.bytes).toContain('"channels"');
    expect(removed?.bytes).not.toContain('"enclavis-connect"');
  });

  it.skipIf(process.platform === "win32")("detects the verified OpenClaw release without trusting its name (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const { root } = fixture();
    const binary = join(root, "openclaw");
    writeFakeBinary(binary, "#!/bin/sh\nprintf 'OpenClaw 2026.7.1-2\\n'\n");
    const adapter = createOpenClawAdapter({ searchPath: root, stateDir: root });
    await expect(adapter.detect()).resolves.toMatchObject({ agentId: "openclaw", binaryPath: binary, binaryVersion: "2026.7.1", configPath: join(root, "openclaw.json"), supported: true });
  });
});
