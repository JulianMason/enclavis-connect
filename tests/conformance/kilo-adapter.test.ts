import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { createKiloAdapter } from "../../packages/connect/src/internal/agents/adapters/kilo.js";
import { prepareAgentLaunchEnvironment } from "../../packages/connect/src/internal/agents/launch-environment.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43129", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "model-for-test", toolUrl: "http://127.0.0.1:43129/mcp", toolKey: "invoke" };
const roots: string[] = [];
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "enclavis-connect-kilo-test-")); roots.push(root);
  const binary = join(root, "kilo"); writeFakeBinary(binary, "#!/bin/sh\nprintf '7.4.23\\n'\n");
  const installation = { agentId: "kilo-code", displayName: "Kilo Code", binaryPath: binary, binaryVersion: "7.4.23", configPath: join(root, "kilo.json"), supported: true } satisfies AgentInstallationV1;
  return { root, installation };
};
afterEach(() => { while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true }); });

describe("Kilo Code adapter", () => {
  it("uses Kilo's documented provider and MCP JSON with a process-scoped grant", () => {
    const { installation } = fixture(); const adapter = createKiloAdapter();
    const compiled = adapter.compileManagedFragment(installation, JSON.stringify({ permission: { "*": "ask" } }), surface);
    expect(compiled?.bytes).not.toContain('"model": "enclavis-connect/model-for-test"');
    expect(compiled?.bytes).toContain('"apiKey": "{env:ENCLAVIS_CONNECT_TOKEN}"');
    expect(compiled?.bytes).toContain('"Authorization": "Bearer {env:ENCLAVIS_CONNECT_TOKEN}"');
    expect(compiled?.bytes).not.toContain("grant-token");
    const environment = prepareAgentLaunchEnvironment({ adapter, request: { installation, source: compiled?.bytes, modelOrigin: surface.modelOrigin, grantToken: "grant-token-that-must-not-be-persisted" }, inherited: { OWNER_ENV: "kept" } });
    expect(environment).toMatchObject({ OWNER_ENV: "kept", KILO_CONFIG_CONTENT: compiled?.bytes, ENCLAVIS_CONNECT_TOKEN: "grant-token-that-must-not-be-persisted" });
    expect(environment?.KILO_CONFIG_CONTENT).not.toContain("grant-token-that-must-not-be-persisted");
  });

  it("refuses provider and MCP name collisions", () => {
    const { installation } = fixture(); const adapter = createKiloAdapter();
    expect(adapter.compileManagedFragment(installation, JSON.stringify({ provider: { "enclavis-connect": { name: "owner" } } }), surface)).toBeUndefined();
    expect(adapter.compileManagedFragment(installation, JSON.stringify({ mcp: { "enclavis-connect": { type: "remote", url: "https://owner.example/mcp" } } }), surface)).toBeUndefined();
  });

  it("launches the documented JSON run command and blocks model overrides", () => {
    const { installation } = fixture(); const adapter = createKiloAdapter();
    const compiled = adapter.compileManagedFragment(installation, undefined, surface);
    expect(adapter.launchArguments?.(installation, compiled?.bytes, ["--dir", "/tmp/project"])).toEqual(["run", "--format", "json", "--model", "enclavis-connect/model-for-test", "--dir", "/tmp/project"]);
    expect(adapter.launchArguments?.(installation, compiled?.bytes, ["--model", "owner/model"])).toBeUndefined();
  });

  it("restores the exact owner bytes on detach", () => {
    const { installation } = fixture(); const adapter = createKiloAdapter(); const before = JSON.stringify({ permission: { "*": "ask" } });
    const compiled = adapter.compileManagedFragment(installation, before, surface);
    expect(adapter.removeManagedFragment(installation, compiled?.bytes, { fileExistedBefore: true, sourceMatchesManaged: true, restoreBytes: before })).toMatchObject({ bytes: before });
  });

  it.skipIf(process.platform === "win32")("detects the current documented Kilo 7.x binary (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const { root, installation } = fixture();
    const adapter = createKiloAdapter({ searchPath: root, home: root });
    await expect(adapter.detect()).resolves.toMatchObject({ agentId: "kilo-code", binaryPath: installation.binaryPath, binaryVersion: "7.4.23", supported: true });
  });
});
