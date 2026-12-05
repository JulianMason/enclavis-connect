import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { createHermesAdapter } from "../../packages/connect/src/internal/agents/adapters/hermes.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const surface: ConnectSurfaceV1 = {
  modelOrigin: "http://127.0.0.1:43121",
  toolUrl: "http://127.0.0.1:43121/mcp",
  tokenEnvName: "ENCLAVIS_CONNECT_TOKEN",
  modelKey: "small",
};
const roots: string[] = [];
const fixture = (): { readonly root: string; readonly installation: AgentInstallationV1 } => {
  const root = mkdtempSync(join(tmpdir(), "enclavis-connect-hermes-"));
  roots.push(root);
  return {
    root,
    installation: { agentId: "hermes", displayName: "Hermes", binaryPath: join(root, "hermes"), binaryVersion: "0.11.0", configPath: join(root, "config.yaml"), supported: true },
  };
};

afterEach(() => { while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true }); });

describe("Hermes adapter", () => {
  it("adds only a named local model provider and remote MCP server", () => {
    const { installation } = fixture();
    const adapter = createHermesAdapter();
    const compiled = adapter.compileManagedFragment(installation, "agent:\n  max_turns: 4\n", surface);

    expect(compiled?.bytes).toContain("enclavis-connect:");
    expect(compiled?.bytes).toContain("base_url: http://127.0.0.1:43121/v1");
    expect(compiled?.bytes).toContain("key_env: ENCLAVIS_CONNECT_TOKEN");
    expect(compiled?.bytes).toContain("Authorization: Bearer ${ENCLAVIS_CONNECT_TOKEN}");
    expect(adapter.holdsConnect(compiled?.bytes, surface.modelOrigin)).toBe(true);
    expect(adapter.launchArguments?.(installation, compiled?.bytes, ["--tui"])).toEqual(["--provider", "enclavis-connect", "--model", "small", "--tui"]);
    expect(adapter.launchArguments?.(installation, compiled?.bytes, ["--model", "owner/model"])).toBeUndefined();
  });

  it("restores untouched bytes and removes only its own settings after drift", () => {
    const { installation } = fixture();
    const adapter = createHermesAdapter();
    const before = "agent:\n  max_turns: 4\n";
    const compiled = adapter.compileManagedFragment(installation, before, surface);
    expect(compiled).toBeDefined();

    expect(adapter.removeManagedFragment(installation, compiled?.bytes, { sourceMatchesManaged: true, restoreBytes: before, fileExistedBefore: true })?.bytes).toBe(before);
    const drifted = `${compiled?.bytes}display:\n  compact: true\n`;
    const removed = adapter.removeManagedFragment(installation, drifted, { sourceMatchesManaged: false, fileExistedBefore: true });
    expect(removed?.bytes).toContain("compact: true");
    expect(removed?.bytes).not.toContain("enclavis-connect");
  });

  it.skipIf(process.platform === "win32")("detects the installed supported binary without trusting its name (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const { root } = fixture();
    const binary = join(root, "hermes");
    writeFakeBinary(binary, "#!/bin/sh\nprintf 'Hermes Agent v0.11.0\\n'\n");
    const adapter = createHermesAdapter({ searchPath: root, home: root });
    await expect(adapter.detect()).resolves.toMatchObject({ agentId: "hermes", binaryPath: binary, binaryVersion: "0.11.0", configPath: join(root, "config.yaml"), supported: true });
  });
});
