import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKimiAdapter } from "../../packages/connect/src/internal/agents/adapters/kimi.js";
import { prepareAgentLaunchEnvironment } from "../../packages/connect/src/internal/agents/launch-environment.js";
import type { AgentInstallationV1, AgentLaunchEnvironmentRequestV1, CanaryRequestV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43123", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "kimi-for-test", toolUrl: "http://127.0.0.1:43123/mcp", toolKey: "invoke" };
const installation = (configPath = "/tmp/kimi/mcp.json"): AgentInstallationV1 => ({ agentId: "kimi-code", displayName: "Kimi Code", binaryPath: "/usr/bin/kimi", binaryVersion: "0.34.0", configPath, supported: true });
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("Kimi Code adapter", () => {
  it("uses the documented MCP JSON and keeps model credentials launch-only", () => {
    const adapter = createKimiAdapter();
    const source = JSON.stringify({ mcpServers: { existing: { url: "https://example.test/mcp" } } });
    const fragment = adapter.compileManagedFragment(installation(), source, surface);
    expect(fragment).toBeDefined();
    expect(fragment?.bytes).toContain('"bearerTokenEnvVar": "ENCLAVIS_CONNECT_TOKEN"');
    expect(fragment?.bytes).toContain('"x-enclavis-connect": "kimi-for-test"');
    expect(fragment?.bytes).not.toContain("grant-token");
    const request: AgentLaunchEnvironmentRequestV1 = { installation: installation(), source: fragment?.bytes, modelOrigin: surface.modelOrigin, grantToken: "grant-token-that-must-not-be-persisted" };
    const environment = prepareAgentLaunchEnvironment({ adapter, request, inherited: { OWNER_ENV: "kept" } });
    expect(environment).toMatchObject({ OWNER_ENV: "kept", KIMI_MODEL_NAME: surface.modelKey, KIMI_MODEL_API_KEY: request.grantToken, KIMI_MODEL_PROVIDER_TYPE: "openai", KIMI_MODEL_BASE_URL: `${surface.modelOrigin}/v1`, KIMI_MODEL_CAPABILITIES: "always_thinking,tool_use", ENCLAVIS_CONNECT_TOKEN: request.grantToken });
    expect(fragment?.bytes).not.toContain(request.grantToken);
  });

  it("refuses collisions and restores the exact pre-attachment JSON", () => {
    const adapter = createKimiAdapter();
    const collision = JSON.stringify({ mcpServers: { ["enclavis-connect"]: { url: "https://owner.example/mcp" } } });
    expect(adapter.compileManagedFragment(installation(), collision, surface)).toBeUndefined();
    const fragment = adapter.compileManagedFragment(installation(), undefined, surface);
    expect(fragment).toBeDefined();
    expect(adapter.removeManagedFragment(installation(), fragment?.bytes, { fileExistedBefore: false, restoreBytes: undefined, sourceMatchesManaged: true })).toEqual({ bytes: undefined, redactedChanges: ["Takes out Connect's model and tools from Kimi Code.", "Puts back your Kimi Code tool settings exactly as they were before Connect attached it."] });
    expect(adapter.launchArguments?.(installation(), fragment?.bytes, [])).toEqual([]);
    expect(adapter.launchArguments?.(installation(), fragment?.bytes, ["--model", "owner-model"])).toBeUndefined();
  });

  it("uses /v1 for the documented KIMI_MODEL_BASE_URL contract", () => {
    const adapter = createKimiAdapter();
    const fragment = adapter.compileManagedFragment(installation(), undefined, { ...surface, toolUrl: undefined });
    expect(fragment).toBeDefined();
    const environment = prepareAgentLaunchEnvironment({ adapter, request: { installation: installation(), source: fragment?.bytes, modelOrigin: surface.modelOrigin, grantToken: "grant" }, inherited: {} });
    expect(environment?.KIMI_MODEL_BASE_URL).toBe(`${surface.modelOrigin}/v1`);
  });

  it.skipIf(process.platform === "win32")("hands its MCP bearer pass to the real canary child only (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-kimi-adapter-")); roots.push(root);
    const binary = join(root, "kimi");
    writeFakeBinary(binary, '#!/bin/sh\n[ "$ENCLAVIS_CONNECT_TOKEN" = "canary-pass" ] || exit 1\nprintf ok\n');
    const adapter = createKimiAdapter({ home: root });
    const request: CanaryRequestV1 = { installation: { ...installation(join(root, "mcp.json")), binaryPath: binary }, surface, grantToken: "canary-pass", budgetMs: 5_000 };
    await expect(adapter.runCanary(request, "model")).resolves.toMatchObject({ ran: true });
  });

  it.skipIf(process.platform === "win32")("detects the current Kimi Code 0.34.x line (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-kimi-adapter-")); roots.push(root);
    const binary = join(root, "kimi"); writeFakeBinary(binary, "#!/bin/sh\nprintf '0.34.0\\n'\n");
    const adapter = createKimiAdapter({ searchPath: root, home: root });
    await expect(adapter.detect()).resolves.toMatchObject({ agentId: "kimi-code", binaryPath: binary, binaryVersion: "0.34.0", supported: true, configPath: join(root, "mcp.json") });
  });
});
