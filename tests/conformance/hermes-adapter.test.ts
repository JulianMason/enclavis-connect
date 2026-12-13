import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createHermesAdapter } from "../../packages/connect/src/internal/agents/adapters/hermes.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";
import { shellArg } from "../../packages/connect/src/internal/agents/attachment-credentials.js";

// Read the file with the YAML parser Connect itself ships, as Hermes would read it.
const { load } = createRequire(new URL("../../packages/connect/package.json", import.meta.url))("js-yaml") as { load: (source: string) => unknown };

/**
 * Hermes asks Connect's installed sidecar for each pass and reaches Connect's
 * tools through that sidecar's MCP bridge, so the adapter writes nothing until
 * that sidecar exists. This stands one up under a throwaway runtime root.
 */
const sidecar = vi.hoisted(() => {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const os = process.getBuiltinModule("node:os");
  const prior = { data: process.env.ENCLAVIS_CONNECT_DATA_DIR, sidecar: process.env.ENCLAVIS_CONNECT_SIDECAR, socket: process.env.ENCLAVIS_CONNECT_SOCKET };
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "connect-hermes-data-"));
  const versioned = path.join(data, "runtime", "0.0.0-test", "connectd-macos-arm64");
  fs.mkdirSync(path.dirname(versioned), { recursive: true });
  fs.writeFileSync(versioned, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  const link = path.join(data, "runtime", "connectd");
  fs.symlinkSync(versioned, link);
  process.env.ENCLAVIS_CONNECT_DATA_DIR = data;
  process.env.ENCLAVIS_CONNECT_SIDECAR = link;
  process.env.ENCLAVIS_CONNECT_SOCKET = path.join(data, "connectd.sock");
  return { data, link, socket: process.env.ENCLAVIS_CONNECT_SOCKET, prior };
});
afterAll(() => {
  if (sidecar.prior.data === undefined) delete process.env.ENCLAVIS_CONNECT_DATA_DIR; else process.env.ENCLAVIS_CONNECT_DATA_DIR = sidecar.prior.data;
  if (sidecar.prior.sidecar === undefined) delete process.env.ENCLAVIS_CONNECT_SIDECAR; else process.env.ENCLAVIS_CONNECT_SIDECAR = sidecar.prior.sidecar;
  if (sidecar.prior.socket === undefined) delete process.env.ENCLAVIS_CONNECT_SOCKET; else process.env.ENCLAVIS_CONNECT_SOCKET = sidecar.prior.socket;
  rmSync(sidecar.data, { recursive: true, force: true });
});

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
    installation: { agentId: "hermes", displayName: "Hermes", binaryPath: join(root, "hermes"), binaryVersion: "1.0.2", configPath: join(root, "config.yaml"), supported: true },
  };
};

afterEach(() => { while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true }); });

describe("Hermes adapter", () => {
  it("adds only a named local model provider and Connect's own MCP bridge", () => {
    const { installation } = fixture();
    const adapter = createHermesAdapter();
    const compiled = adapter.compileManagedFragment(installation, "agent:\n  max_turns: 4\n", surface);

    // The model pass comes from key_cmd and the tools through the sidecar's
    // stdio bridge, so the file names no key, token variable or header.
    expect(load(compiled?.bytes ?? "")).toEqual({
      agent: { max_turns: 4 },
      providers: { "enclavis-connect": { name: "Enclavis Connect", base_url: "http://127.0.0.1:43121/v1", key_cmd: `${shellArg(sidecar.link)} owner token hermes --socket ${shellArg(sidecar.socket)} --json`, api_mode: "chat_completions", model: "small" } },
      mcp_servers: { "enclavis-connect": { command: sidecar.link, args: ["owner", "mcp", "hermes", "--socket", sidecar.socket] } },
    });
    expect(compiled?.bytes).not.toMatch(/key_env|Authorization|Bearer|ENCLAVIS_CONNECT_TOKEN/);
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

  it("detects the installed supported binary without trusting its name", async () => {
    const { root } = fixture();
    const binary = writeFakeBinary(join(root, "hermes"), "#!/bin/sh\nprintf 'Hermes Agent v1.0.2\\n'\n");
    const adapter = createHermesAdapter({ searchPath: root, home: root });
    await expect(adapter.detect()).resolves.toMatchObject({ agentId: "hermes", binaryPath: binary, binaryVersion: "1.0.2", configPath: join(root, "config.yaml"), supported: true });
    // Connect proves Hermes from 1.0, so it does not attach 0.x, and attaches every later version.
    for (const [version, supported] of [["0.11.0", false], ["1.1.0", true]] as const) {
      const { root: other } = fixture();
      writeFakeBinary(join(other, "hermes"), `#!/bin/sh\nprintf 'Hermes Agent v${version}\\n'\n`);
      await expect(createHermesAdapter({ searchPath: other, home: other }).detect()).resolves.toMatchObject({ binaryVersion: version, supported });
    }
  });
});
