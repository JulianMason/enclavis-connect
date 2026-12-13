import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { createOpenCodeAdapter, hasOpenCodeCanaryReply, initializeOpenCodeCanaryProject, materializeOpenCodePluginRuntime, openCodeCanaryConfig } from "../../packages/connect/src/internal/agents/adapters/opencode.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { controlSocketPath } from "../../packages/connect/src/internal/control/control-client.js";
import { windowsProcessOf } from "../../packages/connect/src/internal/lifecycle/windows-host.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const installation = (path: string): AgentInstallationV1 => ({ agentId: "opencode", displayName: "OpenCode", binaryPath: "/opt/homebrew/bin/opencode", binaryVersion: "1.14.50", configPath: path, supported: true });
const credentialLeaf: ConnectSurfaceV1["credentialLeaf"] = { schema: "AttachmentCredentialLeafV1", mode: "auth_command", command: process.execPath, args: ["credential-helper", "--agent", "opencode"], refreshBehavior: "cached", removal: "revoke_store_entry" };
const surface: ConnectSurfaceV1 = { credentialLeaf, modelOrigin: "http://127.0.0.1:43121", toolUrl: "http://127.0.0.1:43121/mcp", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "small", toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 1, resourceKind: "tool", operationKey: "echo" }, catalogueRevision: 1 } };
const modelOnlySurface: ConnectSurfaceV1 = { credentialLeaf, modelOrigin: surface.modelOrigin, tokenEnvName: surface.tokenEnvName, modelKey: surface.modelKey };
interface RuntimePackage { readonly version: string; readonly dependencies: Record<string, string> }
const sealedPluginRuntime = (directory: string): string => {
  const files: Record<string, string> = {};
  const packages: Record<string, RuntimePackage> = {};
  const sources = (from: string, prefix = ""): [string, string][] => readdirSync(from, { withFileTypes: true }).flatMap((entry): [string, string][] => {
    const path = posix.join(prefix, entry.name);
    if (entry.isDirectory()) return sources(join(from, entry.name), path);
    return entry.isFile() && (path === "package.json" || path.endsWith(".js")) ? [[path, readFileSync(join(from, entry.name)).toString("base64")]] : [];
  });
  const resolvePackage = (name: string, from: string): string => {
    for (let current = from; ; current = dirname(current)) {
      if (existsSync(join(current, "node_modules", name))) return realpathSync(join(current, "node_modules", name));
      if (current === dirname(current)) throw new Error(`cannot resolve ${name}`);
    }
  };
  const include = (from: string, target: string): void => {
    const manifest: { readonly version: string; readonly dependencies?: Record<string, string> } = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
    packages[target] = { version: manifest.version, dependencies: manifest.dependencies ?? {} };
    for (const [path, bytes] of sources(from)) files[posix.join(target, path)] = bytes;
    for (const name of Object.keys(manifest.dependencies ?? {}).sort()) include(resolvePackage(name, from), posix.join(target, "node_modules", name));
  };
  include(realpathSync(join(process.cwd(), "node_modules", "@opencode-ai", "plugin")), "node_modules/@opencode-ai/plugin");
  const payload = JSON.stringify({ schema: "OpenCodePluginRuntimeV1", version: "1.18.20", files: {
    "package.json": Buffer.from(JSON.stringify({ name: "enclavis-connect-opencode-canary", private: true, dependencies: { "@opencode-ai/plugin": "1.18.20" } })).toString("base64"),
    "package-lock.json": Buffer.from(JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { "@opencode-ai/plugin": "1.18.20" } }, ...packages } })).toString("base64"),
    ...files,
  } });
  mkdirSync(directory);
  writeFileSync(join(directory, "opencode-plugin-runtime.json"), payload);
  writeFileSync(join(directory, "opencode-plugin-runtime-manifest.json"), JSON.stringify({ schema: "OpenCodePluginRuntimeManifestV1", fileName: "opencode-plugin-runtime.json", version: "1.18.20", sha256: createHash("sha256").update(payload).digest("hex") }));
  return directory;
};
const sourceOf = (bytes: string | undefined): { readonly config: string; readonly plugin: string } => JSON.parse(bytes ?? "{}");
const configOf = (bytes: string | undefined): string => sourceOf(bytes).config;
const pluginOf = (bytes: string | undefined): string => sourceOf(bytes).plugin;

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

  it("rejects a runtime whose dependency tree is not the sealed one", () => {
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
      expect(materializeOpenCodePluginRuntime(join(directory, "home"))).toBe(false);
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
    const previous = process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR;
    try {
      process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR = sealedPluginRuntime(join(directory, "runtime"));
      const script = join(directory, "hang.cjs");
      writeFileSync(script, `const { writeFileSync } = require("node:fs"); const { dirname, join } = require("node:path"); writeFileSync(join(dirname(process.argv[1]), "pid"), String(process.pid)); process.stdout.write(JSON.stringify({ type: "step_start", part: { text: "private body ${token}" } }) + "\\n"); process.stderr.write("/private/path private body ${token}\\n"); setInterval(() => {}, 1000);\n`);
      const binary = writeFakeBinary(join(directory, "hang"), `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`);
      const adapter = createOpenCodeAdapter();
      // The budget also pays for the sealed 888 file plugin runtime the canary
      // writes first, which takes over a second when the whole suite runs.
      // Windows runners write those files many times slower.
      const budgetMs = process.platform === "win32" ? 30_000 : 5_000;
      const startedAt = Date.now();
      const result = await adapter.runCanary!({ installation: { ...installation(join(directory, "opencode.jsonc")), binaryPath: binary }, surface: { ...modelOnlySurface, credentialLeaf: { schema: "AttachmentCredentialLeafV1", mode: "auth_command", command: process.execPath, args: ["-e", ""], refreshBehavior: "per_request", removal: "revoke_store_entry" } }, grantToken: token, budgetMs }, "model");
      const detail = JSON.parse(result.detail) as { readonly schema: string; readonly stage: string; readonly elapsedMs: number; readonly exitCode: number | null; readonly signal: string | null; readonly stdoutTail: string; readonly stderrTail: string };
      expect(result.ran).toBe(false);
      expect(Date.now() - startedAt).toBeLessThan(budgetMs);
      expect(detail).toMatchObject({ schema: "OpenCodeCanaryTimeoutV1", stage: "initialized", exitCode: null, signal: "SIGKILL", stdoutTail: "event:step_start", stderrTail: "[redacted]" });
      expect(JSON.stringify(detail)).not.toContain(token);
      expect(JSON.stringify(detail)).not.toContain("private body");
      expect(JSON.stringify(detail)).not.toContain("/private/path");
      const pid = Number(readFileSync(join(directory, "pid"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (previous === undefined) delete process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR;
      else process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("isolates its canary from the user's global OpenCode configuration", () => {
    const config = JSON.parse(openCodeCanaryConfig(surface)) as Record<string, unknown>;
    expect(config.model).toBe("enclavis-connect/small");
    expect(config.provider).toHaveProperty("enclavis-connect");
    expect(config.mcp).toHaveProperty("enclavis-connect");
    expect(JSON.stringify(config)).not.toContain("mcp.playwright");
  });

  it.skipIf(process.platform === "win32")("awaits the helper before applying a valid attachment credential under Bun (the CLI) and Node (the desktop app); the Windows runner has no Bun", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-plugin-"));
    try {
      const helper = join(directory, "helper.mjs");
      const plugin = join(directory, "plugin.js");
      const adapter = createOpenCodeAdapter();
      const compiled = adapter.compileManagedFragment(installation(join(directory, "opencode.jsonc")), "{}", { ...surface, credentialLeaf: { schema: "AttachmentCredentialLeafV1", mode: "auth_command", command: process.execPath, args: [helper], refreshBehavior: "per_request", removal: "revoke_store_entry" } });
      const source = JSON.parse(compiled!.bytes) as { plugin: string };
      writeFileSync(plugin, source.plugin);
      for (const runtime of ["bun", process.execPath]) {
        const run = (body: string): Record<string, unknown> => {
          writeFileSync(helper, body);
          const runner = join(directory, "run.mjs");
          writeFileSync(runner, `const plugin = await import(${JSON.stringify(plugin)}); const config = { provider: { "enclavis-connect": { options: { baseURL: "http://127.0.0.1/v1" } } }, mcp: { "enclavis-connect": {} } }; try { await (await plugin.default.server({})).config(config); console.log(JSON.stringify(config)); } catch (error) { console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error), config })); }`);
          return JSON.parse(execFileSync(runtime, [runner], { encoding: "utf8" }));
        };
        const key = "a".repeat(43);
        expect(run(`process.stdout.write(${JSON.stringify(key)})`)).toMatchObject({ provider: { "enclavis-connect": { options: { apiKey: key } } }, mcp: { "enclavis-connect": { headers: { Authorization: `Bearer ${key}` } } } });
        expect(run("process.exit(1)")).toMatchObject({ error: "Enclavis Connect credential unavailable: exit_nonzero", config: { provider: { "enclavis-connect": { options: { baseURL: "http://127.0.0.1/v1" } } } } });
        expect(run("")).toMatchObject({ error: "Enclavis Connect credential unavailable: stdout_empty_or_invalid" });
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("allows native arguments and a model choice but rejects provider and config overrides", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    try {
      const adapter = createOpenCodeAdapter({ home: directory });
      const managed = openCodeCanaryConfig(surface);
      expect(adapter.holdsConnect(managed, surface.modelOrigin)).toBe(true);
      expect(adapter.launchArguments?.(installation(join(directory, "opencode.jsonc")), managed, [])).toEqual([]);
      expect(adapter.launchArguments?.(installation(join(directory, "opencode.jsonc")), managed, ["--print-logs"])).toEqual(["--print-logs"]);
      for (const args of [["-m", "enclavis-connect/other"], ["--model=enclavis-connect/other"]]) expect(adapter.launchArguments?.(installation(join(directory, "opencode.jsonc")), managed, args)).toEqual(args);
      for (const args of [["--provider", "other"], ["--config", "/tmp/other.json"], ["--config-dir", "/tmp/other"], ["--config-dir=/tmp/other"]]) {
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
      expect(configOf(compiled?.bytes)).toContain('"provider"');
      expect(configOf(compiled?.bytes)).not.toContain('"mcp"');
      expect(pluginOf(compiled?.bytes)).toContain(JSON.stringify(process.execPath));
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
      const config = configOf(compiled?.bytes);
      expect(config).toContain('"permission"');
      expect(config).toContain('"enclavis-connect"');
      expect(config).toContain('"baseURL": "http://127.0.0.1:43121/v1"');
      expect(JSON.parse(config).mcp["enclavis-connect"]).toEqual({ type: "remote", url: surface.toolUrl, oauth: false, codemode: false });
      expect(config).toContain('"oauth": false');
      expect(config).not.toContain("Authorization");
      expect(config).not.toContain("apiKey");
      expect(config).not.toContain(surface.tokenEnvName);
      expect(pluginOf(compiled?.bytes)).toContain("headers: { Authorization:");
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
    expect(configOf(compiled?.bytes)).toContain('"oauth": false');
    expect(configOf(compiled?.bytes)).not.toContain("Authorization");
    expect(configOf(compiled?.bytes)).not.toContain("apiKey");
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
    expect(configOf(compiled?.bytes)).toContain('"baseURL": "http://127.0.0.1:43121/v1"');
    expect(configOf(compiled?.bytes)).toContain('"url": "http://127.0.0.1:43121/mcp"');
    expect(configOf(compiled?.bytes)).toContain('"Keep me"');
    expect(configOf(compiled?.bytes)).toContain('"https://example.test/mcp"');
    expect(compiled?.redactedChanges).toContain("Replaces Connect's older model provider lines.");
    expect(compiled?.redactedChanges).toContain("Replaces Connect's older tool server lines.");
  });

  it("removes only owned MCP state for model-only attachments and rejects foreign same-name MCP", () => {
    const adapter = createOpenCodeAdapter();
    const stale = JSON.stringify({ provider: {}, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:41111/mcp", codemode: false, headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } }, other: { type: "remote", url: "https://example.test/mcp" } } });
    const compiled = adapter.compileManagedFragment(installation("/tmp/opencode.json"), stale, modelOnlySurface);
    expect(JSON.parse(configOf(compiled?.bytes)).mcp).toEqual({ other: { type: "remote", url: "https://example.test/mcp" } });
    const soleOwned = JSON.stringify({ provider: {}, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:41111/mcp", codemode: false, headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } } } });
    const soleOwnedCompiled = adapter.compileManagedFragment(installation("/tmp/opencode.json"), soleOwned, modelOnlySurface);
    expect(JSON.parse(configOf(soleOwnedCompiled?.bytes))).not.toHaveProperty("mcp");
    const emptyMcp = adapter.compileManagedFragment(installation("/tmp/opencode.json"), JSON.stringify({ mcp: {} }), modelOnlySurface);
    expect(JSON.parse(configOf(emptyMcp?.bytes)).mcp).toEqual({});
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

  it("keeps an existing selection and takes out only its own entries from a changed owner file on detach", () => {
    const adapter = createOpenCodeAdapter();
    const original = '{"model":"anthropic/owner-model","provider":{"anthropic":{"options":{"baseURL":"https://api.anthropic.com"}}}}\n';
    const compiled = adapter.compileManagedFragment(installation("/tmp/opencode.json"), original, modelOnlySurface);
    expect(configOf(compiled?.bytes)).toContain('"model": "anthropic/owner-model"');
    expect(configOf(compiled?.bytes)).not.toContain('"model": "enclavis-connect/');
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.json"), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true })?.bytes).toBe(original);
    const changed = configOf(adapter.removeManagedFragment(installation("/tmp/opencode.json"), `${compiled?.bytes}\n`, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: false })?.bytes);
    expect(changed).toContain('"model": "anthropic/owner-model"');
    expect(changed).not.toContain("enclavis-connect");
  });

  it("moves an earlier tool server on to codemode false beside the owner's own edits, and leaves an owner's edit to the server alone", () => {
    const adapter = createOpenCodeAdapter();
    const held = JSON.parse(configOf(adapter.compileManagedFragment(installation("/tmp/opencode.json"), undefined, surface)?.bytes));
    const plugin = pluginOf(adapter.migrateLegacyHelper?.(JSON.stringify({ config: `${JSON.stringify(held, null, 2)}\n`, plugin: null }), 1));
    const earlier = { ...held, permission: { bash: "ask" }, mcp: { "enclavis-connect": { type: "remote", url: surface.toolUrl, oauth: false } } };
    const edited = JSON.stringify({ config: `${JSON.stringify(earlier, null, 2)}\n`, plugin });
    expect(adapter.holdsConnect(edited, surface.modelOrigin, 1)).toBe(false);
    const migrated = adapter.migrateLegacyHelper?.(edited, 1);
    expect(JSON.parse(configOf(migrated))).toEqual({ ...earlier, mcp: { "enclavis-connect": { type: "remote", url: surface.toolUrl, oauth: false, codemode: false } } });
    expect(pluginOf(migrated)).toBe(plugin);
    expect(adapter.holdsConnect(migrated, surface.modelOrigin, 1)).toBe(true);
    expect(adapter.migrateLegacyHelper?.(migrated, 1)).toBeUndefined();
    const foreign = JSON.stringify({ config: `${JSON.stringify({ ...earlier, mcp: { "enclavis-connect": { type: "remote", url: "https://example.test/mcp", oauth: false } } }, null, 2)}\n`, plugin });
    expect(configOf(adapter.migrateLegacyHelper?.(foreign, 1))).toBe(configOf(foreign));
    for (const owned of [{ type: "remote", url: surface.toolUrl, oauth: false, codemode: true }, { type: "remote", url: surface.toolUrl, oauth: false, timeout: 9000 }]) {
      const handEdited = JSON.stringify({ config: `${JSON.stringify({ ...earlier, mcp: { "enclavis-connect": owned } }, null, 2)}\n`, plugin });
      expect(adapter.holdsConnect(handEdited, surface.modelOrigin, 1)).toBe(true);
      expect(adapter.migrateLegacyHelper?.(handEdited, 1)).toBeUndefined();
    }
  });

  it("moves an earlier plugin on beside the owner's own edits, and leaves changed Connect lines for Repair", () => {
    const adapter = createOpenCodeAdapter();
    const origin = modelOnlySurface.modelOrigin;
    const leaf = adapter.attachmentCredentialLeaf!;
    const call = (command: string): string => `[${JSON.stringify(command)}, ...${JSON.stringify([...leaf.args!, "--generation", "1", "--socket", controlSocketPath()])}]`;
    const bunPlugin = (command: string): string => `// ENCLAVIS_CONNECT_PLUGIN_V1\nexport const EnclavisConnect = async () => ({ config: async (config) => { const result = Bun.spawn(${call(command)}, { stdout: "pipe", stderr: "ignore" }); } });\n`;
    const held = JSON.parse(configOf(adapter.compileManagedFragment(installation("/tmp/opencode.json"), undefined, modelOnlySurface)?.bytes));
    const source = (config: Record<string, unknown>, plugin = bunPlugin(leaf.command)): string => JSON.stringify({ config: `${JSON.stringify(config, null, 2)}\n`, plugin });
    const edited = source({ ...held, permission: { bash: "ask" } });
    expect(adapter.holdsConnect(edited, origin, 1)).toBe(false);
    expect(adapter.ownsManagedLines?.(edited, origin, 1)).toBe(true);
    const migrated = adapter.migrateLegacyHelper?.(edited, 1);
    expect(configOf(migrated)).toBe(configOf(edited));
    expect(pluginOf(migrated)).toContain('import("node:child_process")');
    expect(adapter.holdsConnect(migrated, origin, 1)).toBe(true);
    const provider = held.provider["enclavis-connect"];
    expect(adapter.ownsManagedLines?.(source({ ...held, provider: { "enclavis-connect": { ...provider, options: { ...provider.options, headers: { "X-Owner": "1" } } } } }), origin, 1)).toBe(false);
    expect(adapter.ownsManagedLines?.(source({ ...held, provider: { "enclavis-connect": { ...provider, options: { baseURL: "http://127.0.0.1:9/v1" } } } }), origin, 1)).toBe(false);
    expect(adapter.ownsManagedLines?.(source(held, bunPlugin("/usr/bin/false")), origin, 1)).toBe(false);
    expect(adapter.ownsManagedLines?.(source(held, "export default {}\n"), origin, 1)).toBe(false);
    expect(adapter.ownsManagedLines?.(edited, origin, 2)).toBe(false);
  });

  it("leaves an entry that merely borrows Connect's name alone", () => {
    const adapter = createOpenCodeAdapter();
    const ownerEntry = JSON.stringify({ model: "enclavis-connect/small", provider: { "enclavis-connect": { name: "Enclavis Connect", npm: "other-provider", options: { baseURL: "http://127.0.0.1:43121/v1", apiKey: "{env:ENCLAVIS_CONNECT_TOKEN}" }, models: { small: { name: "small" } } } }, mcp: { "enclavis-connect": { type: "remote", url: "http://127.0.0.1:43121/mcp", headers: { Authorization: "Bearer {env:ENCLAVIS_CONNECT_TOKEN}" } } } });
    expect(adapter.holdsOwnFragment(ownerEntry)).toBe(false);
    expect(adapter.removeManagedFragment(installation("/tmp/opencode.jsonc"), ownerEntry, { fileExistedBefore: true })).toBeUndefined();
  });
});

describe("the OpenCode server a crashed Connect left behind, on Windows", () => {
  it("reads the start time and command line Windows PowerShell prints, and nothing for a process that is gone", () => {
    // Windows PowerShell 5.1 prints the hashtable keys in any order and escapes quotes, backslashes and the apostrophe.
    const printed = String.raw`{"args":"\"C:\\Users\\ada\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe\" serve --hostname 127.0.0.1 --port 0 --label \u0027x\u0027","started":"2026-12-11T23:49:21.1234567Z"}`;
    expect(windowsProcessOf(printed)).toEqual({ started: "2026-12-11T23:49:21.1234567Z", args: String.raw`"C:\Users\ada\AppData\Roaming\npm\node_modules\opencode-ai\bin\opencode.exe" serve --hostname 127.0.0.1 --port 0 --label 'x'` });
    expect(windowsProcessOf("")).toBeUndefined();
    expect(windowsProcessOf(`{"started":"2026-12-11T23:49:21.1234567Z","args":""}`)).toBeUndefined();
  });
});
