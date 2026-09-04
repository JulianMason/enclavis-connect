import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createOpenCodeAdapter, hasOpenCodeCanaryReply, initializeOpenCodeCanaryProject, materializeOpenCodePluginRuntime, openCodeCanaryConfig } from "../../packages/connect/src/internal/agents/adapters/opencode.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";

const installation = (path: string): AgentInstallationV1 => ({ agentId: "opencode", displayName: "OpenCode", binaryPath: "/opt/homebrew/bin/opencode", binaryVersion: "1.14.50", configPath: path, supported: true });
const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43121", toolUrl: "http://127.0.0.1:43121/mcp", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "small", toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 1, resourceKind: "tool", operationKey: "echo" }, catalogueRevision: 1 } };
const modelOnlySurface: ConnectSurfaceV1 = { modelOrigin: surface.modelOrigin, tokenEnvName: surface.tokenEnvName, modelKey: surface.modelKey };

describe("the OpenCode configuration Connect writes", () => {
  it("requires a non-empty OpenCode JSON model reply, not merely a clean CLI exit", () => {
    const reply = JSON.stringify({ type: "text", part: { text: "ok" } });
    expect(hasOpenCodeCanaryReply(`${JSON.stringify({ type: "step_start" })}\n${reply}\n`)).toBe(true);
    expect(hasOpenCodeCanaryReply(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }))).toBe(false);
    expect(hasOpenCodeCanaryReply(JSON.stringify({ type: "text", part: { text: "ok." } }))).toBe(true);
    expect(hasOpenCodeCanaryReply(JSON.stringify({ type: "text", part: { text: "   " } }))).toBe(false);
  });

  it("uses a disposable Git project for its canary, so OpenCode loads remote MCP servers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-project-"));
    try {
      expect(await initializeOpenCodeCanaryProject(directory, 10_000)).toBe(true);
      expect(execFileSync("git", ["-C", directory, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).trim()).toBe("true");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("materializes a sealed local plugin runtime before OpenCode starts", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-runtime-"));
    const previous = process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR;
    try {
      const payload = JSON.stringify({ schema: "OpenCodePluginRuntimeV1", version: "1.18.20", files: {
        "package.json": Buffer.from('{"dependencies":{"@opencode-ai/plugin":"1.18.20"}}').toString("base64"),
        "package-lock.json": Buffer.from('{"packages":{"":{"dependencies":{"@opencode-ai/plugin":"1.18.20"}}}}').toString("base64"),
        "node_modules/@opencode-ai/plugin/package.json": Buffer.from('{"name":"@opencode-ai/plugin","version":"1.18.20"}').toString("base64"),
        "node_modules/zod/package.json": Buffer.from('{"name":"zod","version":"4.1.8"}').toString("base64"),
        "node_modules/zod/index.js": Buffer.from("export {}; ").toString("base64"),
      } });
      mkdirSync(join(directory, "assets"));
      writeFileSync(join(directory, "assets", "opencode-plugin-runtime.json"), payload);
      writeFileSync(join(directory, "assets", "opencode-plugin-runtime-manifest.json"), JSON.stringify({ schema: "OpenCodePluginRuntimeManifestV1", fileName: "opencode-plugin-runtime.json", version: "1.18.20", sha256: createHash("sha256").update(payload).digest("hex") }));
      process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR = join(directory, "assets");
      expect(materializeOpenCodePluginRuntime(join(directory, "home"))).toBe(true);
      expect(readFileSync(join(directory, "home", "package-lock.json"), "utf8")).toContain("@opencode-ai/plugin");
      expect(readFileSync(join(directory, "home", "node_modules", "@opencode-ai", "plugin", "package.json"), "utf8")).toContain("1.18.20");
      expect(readFileSync(join(directory, "home", "node_modules", "zod", "index.js"), "utf8")).toContain("export");
      const escaped = JSON.stringify({ schema: "OpenCodePluginRuntimeV1", version: "1.18.20", files: { ...JSON.parse(payload).files, "node_modules/zod/dist/../../escape.js": Buffer.from("no").toString("base64") } });
      writeFileSync(join(directory, "assets", "opencode-plugin-runtime.json"), escaped);
      writeFileSync(join(directory, "assets", "opencode-plugin-runtime-manifest.json"), JSON.stringify({ schema: "OpenCodePluginRuntimeManifestV1", fileName: "opencode-plugin-runtime.json", version: "1.18.20", sha256: createHash("sha256").update(escaped).digest("hex") }));
      expect(materializeOpenCodePluginRuntime(join(directory, "escaped"))).toBe(false);
      writeFileSync(join(directory, "assets", "opencode-plugin-runtime-manifest.json"), JSON.stringify({ schema: "OpenCodePluginRuntimeManifestV1", fileName: "opencode-plugin-runtime.json", version: "1.18.20", sha256: "0".repeat(64) }));
      expect(materializeOpenCodePluginRuntime(join(directory, "rejected"))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR;
      else process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("returns a redacted timeout report after its child has exited", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-timeout-"));
    const token = "t".repeat(43);
    try {
      const binary = join(directory, "hang.cjs");
      writeFileSync(binary, `#!${process.execPath}\nconst { writeFileSync } = require("node:fs"); const { dirname, join } = require("node:path"); writeFileSync(join(dirname(process.argv[1]), "pid"), String(process.pid)); process.stdout.write(JSON.stringify({ type: "step_start", part: { text: "private body ${token}" } }) + "\\n"); process.stderr.write("/private/path private body ${token}\\n"); setInterval(() => {}, 1000);\n`, { mode: 0o700 });
      const adapter = createOpenCodeAdapter();
      const startedAt = Date.now();
      const result = await adapter.runCanary!({ installation: { ...installation(join(directory, "opencode.jsonc")), binaryPath: binary }, surface: { ...modelOnlySurface, credentialLeaf: { schema: "AttachmentCredentialLeafV1", mode: "auth_command", command: process.execPath, args: ["-e", ""], refreshBehavior: "per_request", removal: "revoke_store_entry" } }, grantToken: token, budgetMs: 500 }, "model");
      const detail = JSON.parse(result.detail) as { readonly schema: string; readonly stage: string; readonly elapsedMs: number; readonly exitCode: number | null; readonly signal: string | null; readonly stdoutTail: string; readonly stderrTail: string };
      expect(result.ran).toBe(false);
      expect(Date.now() - startedAt).toBeLessThan(500);
      expect(detail).toMatchObject({ schema: "OpenCodeCanaryTimeoutV1", stage: "initialized", exitCode: null, signal: "SIGKILL", stdoutTail: "event:step_start", stderrTail: "[redacted]" });
      expect(JSON.stringify(detail)).not.toContain(token);
      expect(JSON.stringify(detail)).not.toContain("private body");
      expect(JSON.stringify(detail)).not.toContain("/private/path");
      const pid = Number(readFileSync(join(directory, "pid"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("isolates its canary from the user's global OpenCode configuration", () => {
    const config = JSON.parse(openCodeCanaryConfig(surface)) as Record<string, unknown>;
    expect(config.model).toBe("enclavis-connect/small");
    expect(config.provider).toHaveProperty("enclavis-connect");
    expect(config.mcp).toHaveProperty("enclavis-connect");
    expect(JSON.stringify(config)).not.toContain("mcp.playwright");
  });

  it("awaits the helper before applying a valid attachment credential", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-plugin-"));
    try {
      const helper = join(directory, "helper.mjs");
      const plugin = join(directory, "plugin.js");
      const adapter = createOpenCodeAdapter();
      const compiled = adapter.compileManagedFragment(installation(join(directory, "opencode.jsonc")), "{}", { ...surface, credentialLeaf: { schema: "AttachmentCredentialLeafV1", mode: "auth_command", command: process.execPath, args: [helper], refreshBehavior: "per_request", removal: "revoke_store_entry" } });
      const source = JSON.parse(compiled!.bytes) as { plugin: string };
      writeFileSync(plugin, source.plugin);
      const run = (body: string): Record<string, unknown> => {
        writeFileSync(helper, body);
        const runner = join(directory, "run.mjs");
        writeFileSync(runner, `const plugin = await import(${JSON.stringify(plugin)}); const config = { provider: { "enclavis-connect": { options: { baseURL: "http://127.0.0.1/v1" } } }, mcp: { "enclavis-connect": {} } }; try { await (await plugin.EnclavisConnect()).config(config); console.log(JSON.stringify(config)); } catch (error) { console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error), config })); }`);
        return JSON.parse(execFileSync("bun", [runner], { encoding: "utf8" }));
      };
      const key = "a".repeat(43);
      expect(run(`process.stdout.write(${JSON.stringify(key)})`)).toMatchObject({ provider: { "enclavis-connect": { options: { apiKey: key } } }, mcp: { "enclavis-connect": { headers: { Authorization: `Bearer ${key}` } } } });
      expect(run("process.exit(1)")).toMatchObject({ error: "Enclavis Connect credential unavailable: exit_nonzero", config: { provider: { "enclavis-connect": { options: { baseURL: "http://127.0.0.1/v1" } } } } });
      expect(run("")).toMatchObject({ error: "Enclavis Connect credential unavailable: stdout_empty_or_invalid" });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("allows native arguments but rejects provider, model, and config overrides", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    try {
      const adapter = createOpenCodeAdapter({ home: directory });
      const managed = openCodeCanaryConfig(surface);
      expect(adapter.holdsConnect(managed, surface.modelOrigin)).toBe(true);
      expect(adapter.launchArguments?.(installation(join(directory, "opencode.jsonc")), managed, [])).toEqual([]);
      expect(adapter.launchArguments?.(installation(join(directory, "opencode.jsonc")), managed, ["--print-logs"])).toEqual(["--print-logs"]);
      for (const args of [["-m", "other/model"], ["-m=other/model"], ["--model=other/model"], ["--provider", "other"], ["--config", "/tmp/other.json"], ["--config-dir", "/tmp/other"], ["--config-dir=/tmp/other"]]) {
        expect(adapter.launchArguments?.(installation(join(directory, "opencode.jsonc")), managed, args)).toBeUndefined();
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("writes and removes only its provider for a model-first attachment", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    try {
      const adapter = createOpenCodeAdapter({ home: directory });
      const original = "{}\n";
      const compiled = adapter.compileManagedFragment(installation(join(directory, "opencode.jsonc")), original, modelOnlySurface);
      expect(compiled?.bytes).toContain('"provider"');
      expect(compiled?.bytes).not.toContain('"mcp"');
      expect(adapter.holdsConnect(compiled?.bytes, modelOnlySurface.modelOrigin)).toBe(true);
      expect(adapter.removeManagedFragment(installation(join(directory, "opencode.jsonc")), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true })?.bytes).toBe(original);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("adds only its provider and MCP server, then removes that exact managed shape", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    try {
      const adapter = createOpenCodeAdapter({ home: directory });
      const original = '{\n  "permission": { "bash": "ask" }\n}\n';
      const compiled = adapter.compileManagedFragment(installation(join(directory, "opencode.jsonc")), original, surface);
      expect(compiled?.bytes).toContain('"enclavis-connect"');
      expect(compiled?.bytes).toContain('"baseURL": "http://127.0.0.1:43121/v1"');
      expect(compiled?.bytes).toContain('"Authorization": "Bearer {env:ENCLAVIS_CONNECT_TOKEN}"');
      expect(compiled?.bytes).toContain('"codemode": false');
      expect(compiled?.bytes).toContain('"oauth": false');
      expect(adapter.holdsConnect(compiled?.bytes, surface.modelOrigin)).toBe(true);
      const removed = adapter.removeManagedFragment(installation(join(directory, "opencode.jsonc")), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true });
      expect(removed?.bytes).toContain('"permission"');
      expect(removed?.bytes).not.toContain('"enclavis-connect"');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("upgrades its legacy bearer MCP entry to explicitly disable OAuth discovery", () => {
    const adapter = createOpenCodeAdapter();
    const legacy = JSON.stringify({ model: "enclavis-connect/small", provider: { "enclavis-connect": { name: "Enclavis Connect", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:43121/v1", apiKey: "{env:ENCLAVIS_CONNECT_TOKEN}" }, models: { small: { name: "small" } } } }, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:43121/mcp", codemode: false, headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } } } });
    const compiled = adapter.compileManagedFragment(installation("/tmp/opencode.jsonc"), legacy, surface);
    expect(compiled?.bytes).toContain('"oauth": false');
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.jsonc"), legacy, { fileExistedBefore: true, restoreBytes: "{}", sourceMatchesManaged: true })?.bytes).toBe("{}");
  });

  it("replaces stale Connect-owned provider and MCP fragments while preserving other entries", () => {
    const adapter = createOpenCodeAdapter();
    const stale = JSON.stringify({
      model: "enclavis-connect/old-model",
      provider: {
        "enclavis-connect": { name: "Enclavis Connect", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:41111/v1", apiKey: "{env:ENCLAVIS_CONNECT_TOKEN}" }, models: { "old-model": { name: "old-model" } } },
        other: { name: "Keep me" },
      },
      mcp: {
        "enclavis-connect": { type: "remote", url: "http://127.0.0.1:41111/mcp", codemode: false, headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } },
        other: { type: "remote", url: "https://example.test/mcp" },
      },
    });
    const compiled = adapter.compileManagedFragment(installation("/tmp/opencode.json"), stale, surface);
    expect(compiled?.bytes).toContain('"baseURL": "http://127.0.0.1:43121/v1"');
    expect(compiled?.bytes).toContain('"url": "http://127.0.0.1:43121/mcp"');
    expect(compiled?.bytes).toContain('"Keep me"');
    expect(compiled?.bytes).toContain('"https://example.test/mcp"');
    expect(compiled?.redactedChanges).toContain("Replaces Connect's stale model provider fragment.");
    expect(compiled?.redactedChanges).toContain("Replaces Connect's stale MCP fragment.");
  });

  it("removes only owned MCP state for model-only attachments and rejects foreign same-name MCP", () => {
    const adapter = createOpenCodeAdapter();
    const stale = JSON.stringify({ provider: {}, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:41111/mcp", codemode: false, headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } }, other: { type: "remote", url: "https://example.test/mcp" } } });
    const compiled = adapter.compileManagedFragment(installation("/tmp/opencode.json"), stale, modelOnlySurface);
    expect(compiled?.bytes).not.toContain('"mcp": {\n    "enclavis-connect"');
    expect(compiled?.bytes).toContain('"https://example.test/mcp"');
    const soleOwned = JSON.stringify({ provider: {}, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:41111/mcp", codemode: false, headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } } } });
    const soleOwnedCompiled = adapter.compileManagedFragment(installation("/tmp/opencode.json"), soleOwned, modelOnlySurface);
    expect(soleOwnedCompiled?.bytes === undefined ? undefined : JSON.parse(soleOwnedCompiled.bytes).mcp).toBeUndefined();
    const emptyMcp = adapter.compileManagedFragment(installation("/tmp/opencode.json"), JSON.stringify({ mcp: {} }), modelOnlySurface);
    expect(emptyMcp?.bytes === undefined ? undefined : JSON.parse(emptyMcp.bytes).mcp).toEqual({});
    const foreign = JSON.stringify({ provider: {}, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:41111/mcp", codemode: false, headers: { Authorization: "Bearer foreign-token" } } } });
    expect(adapter.compileManagedFragment(installation("/tmp/opencode.json"), foreign, modelOnlySurface)).toBeUndefined();
  });

  it("refuses Connect-shaped fragments carrying user fields that would be dropped", () => {
    const adapter = createOpenCodeAdapter();
    const providerField = JSON.stringify({ provider: { "enclavis-connect": { name: "Enclavis Connect", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:41111/v1", apiKey: "{env:ENCLAVIS_CONNECT_TOKEN}", timeout: 1000 }, models: { old: { name: "old", reasoning: true } } } } });
    expect(adapter.compileManagedFragment(installation("/tmp/opencode.json"), providerField, surface)).toBeUndefined();
    const mcpField = JSON.stringify({ mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:41111/mcp", codemode: false, headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}", "X-User": "keep" } } } });
    expect(adapter.compileManagedFragment(installation("/tmp/opencode.json"), mcpField, surface)).toBeUndefined();
  });

  it("refuses a provider that resembles Connect but is not Connect-owned", () => {
    const adapter = createOpenCodeAdapter();
    const foreign = JSON.stringify({ provider: { "enclavis-connect": { name: "Enclavis Connect", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:41111/v1", apiKey: "foreign-token" }, models: { old: { name: "old" } } } } });
    expect(adapter.compileManagedFragment(installation("/tmp/opencode.json"), foreign, surface)).toBeUndefined();
  });

  it("temporarily replaces an existing selection and refuses to overwrite a changed owner file on detach", () => {
    const adapter = createOpenCodeAdapter();
    const original = '{"model":"anthropic/owner-model","provider":{"anthropic":{"options":{"baseURL":"https://api.anthropic.com"}}}}\n';
    const compiled = adapter.compileManagedFragment(installation("/tmp/opencode.json"), original, modelOnlySurface);
    expect(compiled?.bytes).toContain('"model": "enclavis-connect/small"');
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.json"), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true })?.bytes).toBe(original);
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.json"), `${compiled?.bytes}\n`, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: false })).toBeUndefined();
  });

  it("leaves an entry that merely borrows Connect's name alone", () => {
    const adapter = createOpenCodeAdapter();
    const ownerEntry = JSON.stringify({ model: "enclavis-connect/small", provider: { "enclavis-connect": { name: "Enclavis Connect", npm: "other-provider", options: { baseURL: "http://127.0.0.1:43121/v1", apiKey: "{env:ENCLAVIS_CONNECT_TOKEN}" }, models: { small: { name: "small" } } } }, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:43121/mcp", headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } } } });
    expect(adapter.holdsOwnFragment(ownerEntry)).toBe(false);
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.jsonc"), ownerEntry, { fileExistedBefore: true })).toBeUndefined();
  });
});
