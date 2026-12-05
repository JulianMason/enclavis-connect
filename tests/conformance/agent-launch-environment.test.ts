import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onPath } from "../../packages/connect/src/internal/agents/adapters/agent-binary.ts";
import { describe, expect, it } from "vitest";
import { createOpenCodeAdapter } from "../../packages/connect/src/internal/agents/adapters/opencode.js";
import { prepareAgentLaunchEnvironment } from "../../packages/connect/src/internal/agents/launch-environment.js";
import type { AgentInstallationV1, AgentLaunchEnvironmentRequestV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";

const installation = (configPath = "/tmp/opencode.json"): AgentInstallationV1 => ({ agentId: "opencode", displayName: "OpenCode", binaryPath: "/usr/bin/opencode", binaryVersion: "1.0.0", configPath, supported: true });
const surface = { modelOrigin: "http://127.0.0.1:43123", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "kimi-for-test" } as const;

describe("ephemeral agent launch environment", () => {
  it("carries a provider-specific temporary grant without putting it in config bytes", () => {
    const adapter = createOpenCodeAdapter();
    const source = JSON.stringify({ provider: { "enclavis-connect": { models: { [surface.modelKey]: { name: surface.modelKey } } } } });
    const grantToken = "grant-token-that-must-not-be-persisted";
    expect(source).not.toContain(grantToken);

    // This is the narrow provider-specific operation a future Kimi adapter
    // supplies: it reads the selected model from its managed source and maps
    // Connect's one-shot grant to Kimi's documented temporary env names.
    const kimiLike = {
      ...adapter,
      launchEnvironment: ({ source: launchSource, modelOrigin, grantToken: token }: AgentLaunchEnvironmentRequestV1) => {
        const model = Object.keys((JSON.parse(launchSource ?? "{}").provider?.["enclavis-connect"]?.models) ?? {})[0];
        return model === undefined ? undefined : { KIMI_MODEL_API_KEY: token, KIMI_MODEL_BASE_URL: modelOrigin, KIMI_MODEL_NAME: model };
      },
    };
    const environment = prepareAgentLaunchEnvironment({ adapter: kimiLike, request: { installation: installation(), source, modelOrigin: surface.modelOrigin, grantToken }, inherited: { OWNER_ENV: "kept" } });
    expect(environment).toMatchObject({ OWNER_ENV: "kept", KIMI_MODEL_API_KEY: grantToken, KIMI_MODEL_BASE_URL: surface.modelOrigin, KIMI_MODEL_NAME: surface.modelKey, ENCLAVIS_CONNECT_TOKEN: grantToken });
    expect(source).not.toContain(grantToken);
  });

  it("keeps existing adapters on the Connect-token environment and refuses boundary overrides", () => {
    const adapter = createOpenCodeAdapter();
    const request: AgentLaunchEnvironmentRequestV1 = { installation: installation(), source: undefined, modelOrigin: surface.modelOrigin, grantToken: "grant-token" };
    expect(prepareAgentLaunchEnvironment({ adapter, request, inherited: { OWNER_ENV: "kept" } })).toMatchObject({ OWNER_ENV: "kept", ENCLAVIS_CONNECT_MODEL_ORIGIN: surface.modelOrigin, ENCLAVIS_CONNECT_TOKEN: request.grantToken });
    const unsafe = { ...adapter, launchEnvironment: () => ({ ENCLAVIS_CONNECT_TOKEN: "different" }) };
    expect(prepareAgentLaunchEnvironment({ adapter: unsafe, request, inherited: {} })).toBeUndefined();
  });
});

describe("test agent binary isolation", () => {
  it("searches only the supplied disposable directory", () => {
    const root = mkdtempSync(join(tmpdir(), "connect-agent-path-"));
    // Connect on Windows runs only .exe agents, so the fixture carries that name there.
    const binary = join(root, process.platform === "win32" ? "fixture-agent.exe" : "fixture-agent");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    chmodSync(binary, 0o700);
    try {
      expect(onPath("fixture-agent", root, true)).toBe(binary);
      expect(onPath("codex", root, true)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

