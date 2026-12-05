import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGrokAdapter } from "../../packages/connect/src/internal/agents/adapters/grok.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const surface: ConnectSurfaceV1 = {
  modelOrigin: "http://127.0.0.1:43123",
  tokenEnvName: "ENCLAVIS_CONNECT_TOKEN",
  modelKey: "grok-build-0.1",
  toolUrl: "http://127.0.0.1:43123/v1/mcp",
  toolKey: "invoke",
};

const installation = (configPath: string): AgentInstallationV1 => ({
  agentId: "grok-build",
  displayName: "Grok Build",
  binaryPath: "/usr/local/bin/grok",
  binaryVersion: "1.0.5",
  configPath,
  supported: true,
});

describe("Grok Build adapter", () => {
  it("writes the official custom-model and MCP tables without storing a key", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-grok-adapter-")); roots.push(root);
    const adapter = createGrokAdapter({ home: root });
    const result = adapter.compileManagedFragment(installation(join(root, "config.toml")), "# owner setting\n[ui]\ntheme = \"auto\"\n", surface);
    expect(result).toBeDefined();
    expect(result?.bytes).toContain("[model.enclavis-connect]");
    expect(result?.bytes).toContain('model = "grok-build-0.1"');
    expect(result?.bytes).toContain('base_url = "http://127.0.0.1:43123/v1"');
    expect(result?.bytes).toContain('env_key = "ENCLAVIS_CONNECT_TOKEN"');
    expect(result?.bytes).toContain('api_backend = "chat_completions"');
    expect(result?.bytes).toContain("[mcp_servers.enclavis-connect]");
    expect(result?.bytes).toContain('Bearer ${ENCLAVIS_CONNECT_TOKEN}');
    expect(result?.bytes).not.toContain("xai-");
    expect(adapter.holdsConnect(result?.bytes, surface.modelOrigin)).toBe(true);
    expect(adapter.launchArguments?.(installation(join(root, "config.toml")), result?.bytes, ["--no-alt-screen"])).toStrictEqual(["--no-alt-screen", "-m", "enclavis-connect"]);
  });

  it("restores the exact owner source and refuses an unmanaged collision", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-grok-adapter-")); roots.push(root);
    const adapter = createGrokAdapter({ home: root });
    const path = join(root, "config.toml");
    const owner = "[ui]\ntheme = \"auto\"\n";
    const result = adapter.compileManagedFragment(installation(path), owner, surface);
    expect(result).toBeDefined();
    expect(adapter.removeManagedFragment(installation(path), result?.bytes, { fileExistedBefore: true, sourceMatchesManaged: true, restoreBytes: owner })).toMatchObject({ bytes: owner });
    expect(adapter.compileManagedFragment(installation(path), `[model.enclavis-connect]\nmodel = "owner-model"\n`, surface)).toBeUndefined();
  });

  it("preserves Grok's known marketplace default when it is written during a canary", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-grok-adapter-")); roots.push(root);
    const adapter = createGrokAdapter({ home: root });
    const path = join(root, "config.toml");
    const owner = "[ui]\ntheme = \"auto\"\n";
    const managed = adapter.compileManagedFragment(installation(path), owner, surface)?.bytes;
    const adjusted = managed?.replace("# <<< enclavis-connect: end of managed lines <<<", "[marketplace]\ndefault_skills_installs_purged = true\n# <<< enclavis-connect: end of managed lines <<<");
    expect(adapter.acceptCanaryRewrite?.(managed, adjusted, owner)).toEqual({ restore: owner });
    expect(adapter.removeManagedFragment(installation(path), adjusted, { fileExistedBefore: true, sourceMatchesManaged: false, restoreBytes: owner })).toMatchObject({ bytes: `${owner}[marketplace]\ndefault_skills_installs_purged = true\n` });
  });

  it.skipIf(process.platform === "win32")("accepts the current Grok Build 1.x line and refuses pre-release builds (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-grok-adapter-")); roots.push(root);
    const binary = join(root, "grok");
    writeFakeBinary(binary, '#!/bin/sh\ncase "$1" in version) printf "grok 1.0.5\\n" ;; *) printf "grok 0.1.0\\n" ;; esac\n');
    const adapter = createGrokAdapter({ searchPath: root, home: root });
    await expect(adapter.detect()).resolves.toMatchObject({ agentId: "grok-build", binaryPath: binary, binaryVersion: "1.0.5", supported: true, configPath: join(root, "config.toml") });
  });
});
