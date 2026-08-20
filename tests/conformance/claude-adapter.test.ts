import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedModelConnection, replaceCatalogueModels, settleStagedModelConnection } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { insertStagedToolConnection, replaceCatalogueTools, settleStagedToolConnection } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { credentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { createGrantRegister } from "../../packages/connect/src/internal/agents/grants.js";
import { createCanaryWitness } from "../../packages/connect/src/internal/agents/canary-witness.js";
import { startModelEndpoint } from "../../packages/connect/src/internal/agents/model-endpoint.js";
import { createHttpToolCallChannel } from "../../packages/connect/src/internal/upstream/mcp-client.js";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { createLocalAgentAccess } from "../../packages/connect/src/agent-access/local-owner.js";
import { createClaudeAdapter } from "../../packages/connect/src/internal/agents/adapters/claude.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import type { AgentPlanV1, ReadyAgentPlanV1 } from "../../packages/connect/src/contracts/types.js";

/**
 * The Claude Code adapter, against Claude Code's own files and its own binary.
 *
 * Two claims are measured here. The first is that the owner's settings survive:
 * Connect adds its own keys, refuses to write over a setting they made, and on
 * detach gives the file back exactly as it was found. The second is that what
 * Connect writes actually works, which no amount of reading a file can show.
 * That one runs the real binary, and it counts only what connectd itself saw
 * arrive.
 */
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

const ownerKey = "sk-owner-key-2b71ff";
const toolKey = "mcp-owner-key-8c04";
const helperCommand = `/bin/sh -c 'printf %s "$ENCLAVIS_CONNECT_TOKEN"'`;
const headerValue = "Bearer ${ENCLAVIS_CONNECT_TOKEN}";

const temporary = (name: string): string => {
  const directory = mkdtempSync(join(tmpdir(), name));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

/**
 * A stand-in binary that answers `--version` and keeps a tool server list.
 *
 * It writes `.claude.json` the way the real `claude mcp` commands do, so the
 * file tests can run in a second. Whether the real commands behave this way is
 * not assumed here: the real binary is run further down.
 */
const fakeClaude = (version: string): string => {
  const folder = temporary("connect-claude-bin-");
  const script = join(folder, "claude.mjs");
  writeFileSync(script, [
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const args = process.argv.slice(2);',
    `if (args[0] === "--version") { console.log("${version} (Claude Code)"); process.exit(0); }`,
    'const file = join(process.env.CLAUDE_CONFIG_DIR ?? "", ".claude.json");',
    'const held = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};',
    'const servers = held.mcpServers ?? {};',
    'if (args[0] !== "mcp") process.exit(1);',
    'if (args[1] === "remove") { if (servers[args[4]] === undefined) process.exit(1); delete servers[args[4]]; }',
    'else if (args[1] === "add") {',
    '  const name = args[6]; const url = args[7]; const header = args[9] ?? "";',
    '  if (servers[name] !== undefined) process.exit(1);',
    '  servers[name] = { type: "http", url, headers: { Authorization: header.slice(header.indexOf(": ") + 2) } };',
    '} else process.exit(1);',
    'writeFileSync(file, JSON.stringify({ ...held, mcpServers: servers }, null, 2));',
    'process.exit(0);',
  ].join("\n"));
  const binary = join(folder, "claude");
  writeFileSync(binary, `#!/bin/sh\nexec ${process.execPath} ${script} "$@"\n`);
  chmodSync(binary, 0o755);
  return folder;
};

const installed = async (version: string, home: string): Promise<{ readonly adapter: ReturnType<typeof createClaudeAdapter>; readonly installation: AgentInstallationV1 }> => {
  const adapter = createClaudeAdapter({ searchPath: fakeClaude(version), home });
  const installation = await adapter.detect();
  if (installation === undefined) throw new Error("the stand-in binary was not found");
  return { adapter, installation };
};

const surface: ConnectSurfaceV1 = {
  modelOrigin: "http://127.0.0.1:51234",
  toolUrl: "http://127.0.0.1:51234/mcp",
  tokenEnvName: "ENCLAVIS_CONNECT_TOKEN",
  modelKey: "small",
  toolKey: "echo",
};

/** What the adapter hands about, with the two files it reads pulled apart again. */
const halves = (bytes: string | undefined): { readonly settings: Record<string, unknown> | undefined; readonly tools: Record<string, unknown> | undefined } => {
  const held = JSON.parse(bytes ?? "{}") as { settings: string | null; tools: Record<string, unknown> | null };
  return { settings: held.settings === null ? undefined : JSON.parse(held.settings), tools: held.tools ?? undefined };
};

describe("the Claude Code settings Connect writes", () => {
  it("adds its own keys and leaves every setting the owner made", async () => {
    const home = temporary("connect-claude-home-");
    const own = `{\n  "theme": "dark",\n  "env": {\n    "MY_OWN": "keep me"\n  }\n}\n`;
    writeFileSync(join(home, "settings.json"), own, { mode: 0o600 });
    const { adapter, installation } = await installed("2.1.235", home);

    const fragment = adapter.compileManagedFragment(installation, await adapter.readSource(installation), surface);

    const written = halves(fragment?.bytes);
    expect(written.settings?.theme).toBe("dark");
    expect(written.settings?.apiKeyHelper).toBe(helperCommand);
    expect(written.settings?.env).toEqual({ MY_OWN: "keep me", ANTHROPIC_BASE_URL: surface.modelOrigin, ANTHROPIC_MODEL: "small", ENCLAVIS_CONNECT_ATTACHED: "1" });
    expect(written.tools).toEqual({ type: "http", url: surface.toolUrl, headers: { Authorization: headerValue } });
    // Nothing that could stand in for a credential, and no upstream address.
    expect(fragment?.bytes).not.toContain(ownerKey);
    expect(fragment?.bytes).not.toContain("api.anthropic.com");
    expect(fragment?.redactedChanges.join(" ")).not.toContain("dark");
  });

  it("will not write over a setting the owner already made", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    for (const own of [
      { apiKeyHelper: "/usr/local/bin/my-own-helper" },
      { env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" } },
      { env: { ANTHROPIC_MODEL: "claude-opus-4" } },
      { env: { ANTHROPIC_API_KEY: ownerKey } },
      { env: { ANTHROPIC_AUTH_TOKEN: ownerKey } },
    ]) {
      writeFileSync(join(home, "settings.json"), JSON.stringify(own, null, 2), { mode: 0o600 });
      expect(adapter.compileManagedFragment(installation, await adapter.readSource(installation), surface)).toBeUndefined();
    }
  });

  it("will not rewrite a settings file it cannot read whole", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    for (const own of ['{ // my own note\n  "theme": "dark"\n}\n', '{ "theme": "dark", }\n', '[]\n', '{ "env": "not an object" }\n']) {
      writeFileSync(join(home, "settings.json"), own, { mode: 0o600 });
      expect(adapter.compileManagedFragment(installation, await adapter.readSource(installation), surface)).toBeUndefined();
    }
  });

  it("keeps the owner's own spacing", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    writeFileSync(join(home, "settings.json"), `{\n    "theme": "dark"\n}\n`, { mode: 0o600 });
    const fragment = adapter.compileManagedFragment(installation, await adapter.readSource(installation), surface);
    expect(JSON.parse(fragment?.bytes ?? "{}").settings).toContain(`\n    "theme": "dark"`);
  });

  it("gives the settings file back exactly as it was found", async () => {
    const home = temporary("connect-claude-home-");
    const own = `{\n  "theme": "dark",\n  "env": {\n    "MY_OWN": "keep me"\n  }\n}\n`;
    writeFileSync(join(home, "settings.json"), own, { mode: 0o600 });
    const { adapter, installation } = await installed("2.1.235", home);
    const source = await adapter.readSource(installation);
    const fragment = adapter.compileManagedFragment(installation, source, surface);

    await adapter.applyManagedFragment(installation, fragment?.bytes, source);
    const attached = await adapter.readSource(installation);
    expect(adapter.holdsConnect(attached, surface.modelOrigin)).toBe(true);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers["enclavis-connect"].url).toBe(surface.toolUrl);

    const removal = adapter.removeManagedFragment(installation, attached, { fileExistedBefore: true });
    await adapter.applyManagedFragment(installation, removal?.bytes, attached);
    expect(readFileSync(join(home, "settings.json"), "utf8")).toBe(own);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers["enclavis-connect"]).toBeUndefined();
  });

  it("takes back its own tool server after a stop between the two writes", async () => {
    const home = temporary("connect-claude-home-");
    const own = `{\n  "theme": "dark"\n}\n`;
    writeFileSync(join(home, "settings.json"), own, { mode: 0o600 });
    const { adapter, installation } = await installed("2.1.235", home);
    const source = await adapter.readSource(installation);
    const fragment = adapter.compileManagedFragment(installation, source, surface);
    await adapter.applyManagedFragment(installation, fragment?.bytes, source);
    // Where a daemon stopped between putting the settings back and taking its
    // tool server out. The mark that says the settings are Connect's is gone,
    // and Connect's own server is still standing.
    writeFileSync(join(home, "settings.json"), own, { mode: 0o600 });
    const half = await adapter.readSource(installation);

    expect(adapter.holdsOwnFragment(half)).toBe(true);
    const removal = adapter.removeManagedFragment(installation, half, { fileExistedBefore: true });
    await adapter.applyManagedFragment(installation, removal?.bytes, half);

    expect(readFileSync(join(home, "settings.json"), "utf8")).toBe(own);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers["enclavis-connect"]).toBeUndefined();
  });

  it("says a file holds nothing of Connect's when neither of its two files is marked", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    const theirs = { type: "http", url: "http://127.0.0.1:9/theirs", headers: { Authorization: "Bearer a key of their own" } };
    writeFileSync(join(home, "settings.json"), `{\n  "theme": "dark"\n}\n`, { mode: 0o600 });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "enclavis-connect": theirs } }, null, 2), { mode: 0o600 });

    expect(adapter.holdsOwnFragment(await adapter.readSource(installation))).toBe(false);
  });

  it("still says Claude Code is pointed here when the mark was taken out by hand", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    const fragment = adapter.compileManagedFragment(installation, await adapter.readSource(installation), surface);
    await adapter.applyManagedFragment(installation, fragment?.bytes, await adapter.readSource(installation));
    // The owner deletes the one value that marks the settings as Connect's, and
    // the server Connect stood up, and leaves the rest.
    const settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
    delete settings.env.ENCLAVIS_CONNECT_ATTACHED;
    writeFileSync(join(home, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }, null, 2), { mode: 0o600 });
    const unmarked = await adapter.readSource(installation);

    // No mark, so Connect will not edit these files.
    expect(adapter.holdsOwnFragment(unmarked)).toBe(false);
    // The address Connect wrote is still there, so Claude Code still comes here.
    expect(adapter.holdsOwnBody(unmarked)).toBe(true);
  });

  it("will not take out keys it did not put there", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    // Every key Connect writes, and no marker to say Connect wrote them.
    const own = { apiKeyHelper: helperCommand, env: { ANTHROPIC_BASE_URL: surface.modelOrigin, ANTHROPIC_MODEL: "small" } };
    writeFileSync(join(home, "settings.json"), JSON.stringify(own, null, 2), { mode: 0o600 });
    expect(adapter.removeManagedFragment(installation, await adapter.readSource(installation), { fileExistedBefore: true })).toBeUndefined();
  });

  it("will not stand where a tool server of the owner's already stands", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    const theirs = { type: "http", url: "http://127.0.0.1:9/theirs", headers: { Authorization: "Bearer a key of their own" } };
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "enclavis-connect": theirs } }, null, 2), { mode: 0o600 });
    // The name is Connect's by habit, not by right. Attaching here would take
    // their server out to put Connect's in, and detaching would then give them
    // back neither.
    expect(adapter.compileManagedFragment(installation, await adapter.readSource(installation), surface)).toBeUndefined();
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers["enclavis-connect"]).toStrictEqual(theirs);
  });

  it("leaves a pass command the owner wrote after they attached", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    const fragment = adapter.compileManagedFragment(installation, undefined, surface);
    await adapter.applyManagedFragment(installation, fragment?.bytes, undefined);
    const path = join(home, "settings.json");
    const held = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...held, apiKeyHelper: "/usr/local/bin/their-helper" }, null, 2), { mode: 0o600 });

    const attached = await adapter.readSource(installation);
    const removal = adapter.removeManagedFragment(installation, attached, { fileExistedBefore: false });
    await adapter.applyManagedFragment(installation, removal?.bytes, attached);
    expect(JSON.parse(readFileSync(path, "utf8")).apiKeyHelper).toBe("/usr/local/bin/their-helper");
  });

  it("keeps the permissions the owner set on their own file", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    const path = join(home, "settings.json");
    writeFileSync(path, JSON.stringify({ model: "a model of theirs" }, null, 2), { mode: 0o600 });
    chmodSync(path, 0o644);
    const source = await adapter.readSource(installation);
    await adapter.applyManagedFragment(installation, adapter.compileManagedFragment(installation, source, surface)?.bytes, source);
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  it("takes the settings file away again when the owner had none", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    const fragment = adapter.compileManagedFragment(installation, undefined, surface);
    await adapter.applyManagedFragment(installation, fragment?.bytes, undefined);
    expect(existsSync(join(home, "settings.json"))).toBe(true);

    const attached = await adapter.readSource(installation);
    const removal = adapter.removeManagedFragment(installation, attached, { fileExistedBefore: false });
    await adapter.applyManagedFragment(installation, removal?.bytes, attached);
    expect(existsSync(join(home, "settings.json"))).toBe(false);
    expect(await adapter.readSource(installation)).toBeUndefined();
  });

  it("says an agent holds Connect only when both addresses are this daemon's", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    const attached = adapter.compileManagedFragment(installation, undefined, surface)?.bytes;
    expect(adapter.holdsConnect(attached, surface.modelOrigin)).toBe(true);
    expect(adapter.holdsConnect(attached, "http://127.0.0.1:9999")).toBe(false);
    expect(adapter.holdsConnect(undefined, surface.modelOrigin)).toBe(false);

    const meddled = (change: (source: { settings: Record<string, unknown>; tools: Record<string, unknown> }) => void): string => {
      const held = halves(attached);
      const source = { settings: held.settings ?? {}, tools: held.tools ?? {} };
      change(source);
      return JSON.stringify({ settings: JSON.stringify(source.settings), tools: source.tools });
    };
    // A tool server at another port would carry the pass to that port.
    expect(adapter.holdsConnect(meddled((source) => { source.tools.url = "http://127.0.0.1:9999/mcp"; }), surface.modelOrigin)).toBe(false);
    // A helper of somebody else's choosing decides what the pass is.
    expect(adapter.holdsConnect(meddled((source) => { source.settings.apiKeyHelper = "/usr/local/bin/theirs"; }), surface.modelOrigin)).toBe(false);
    // A credential of the owner's own would be the one that was sent.
    expect(adapter.holdsConnect(meddled((source) => { (source.settings.env as Record<string, unknown>).ANTHROPIC_API_KEY = ownerKey; }), surface.modelOrigin)).toBe(false);
    expect(adapter.holdsConnect(meddled((source) => { delete (source.settings.env as Record<string, unknown>).ENCLAVIS_CONNECT_ATTACHED; }), surface.modelOrigin)).toBe(false);
    expect(adapter.holdsConnect(meddled((source) => { (source.tools.headers as Record<string, unknown>).Authorization = `Bearer ${ownerKey}`; }), surface.modelOrigin)).toBe(false);
    expect(adapter.holdsConnect(JSON.stringify({ settings: JSON.stringify(halves(attached).settings), tools: null }), surface.modelOrigin)).toBe(false);
  });

  it("refuses to write over either file when it changed underneath", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    writeFileSync(join(home, "settings.json"), `{\n  "theme": "dark"\n}\n`, { mode: 0o600 });
    const source = await adapter.readSource(installation);
    const fragment = adapter.compileManagedFragment(installation, source, surface);

    writeFileSync(join(home, "settings.json"), `{\n  "theme": "light"\n}\n`, { mode: 0o600 });
    await expect(adapter.applyManagedFragment(installation, fragment?.bytes, source)).rejects.toThrow(/changed underneath/);
    expect(readFileSync(join(home, "settings.json"), "utf8")).toContain("light");

    // The settings file is back as it was, so only the tool server is out of step.
    writeFileSync(join(home, "settings.json"), `{\n  "theme": "dark"\n}\n`, { mode: 0o600 });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "enclavis-connect": { type: "http", url: "http://127.0.0.1:9999/mcp" } } }, null, 2));
    await expect(adapter.applyManagedFragment(installation, fragment?.bytes, source)).rejects.toThrow(/changed underneath/);
  });

  it("does not call it a conflict when Claude Code rewrites its own file", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.235", home);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { theirs: { type: "http", url: "http://127.0.0.1:9/theirs" } } }, null, 2));
    writeFileSync(join(home, "settings.json"), `{\n  "theme": "dark"\n}\n`, { mode: 0o600 });
    const before = await adapter.readSource(installation);

    // Claude Code adds a machine identifier and a server of the owner's own.
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      machineID: "e5c7d7223edad3f6", migrationVersion: 13,
      mcpServers: { theirs: { type: "http", url: "http://127.0.0.1:9/theirs" }, "another-of-theirs": { type: "http", url: "http://127.0.0.1:8/more" } },
    }, null, 2));
    expect(await adapter.readSource(installation)).toBe(before);

    // The owner's own servers are still there after Connect writes its own.
    const fragment = adapter.compileManagedFragment(installation, before, surface);
    await adapter.applyManagedFragment(installation, fragment?.bytes, before);
    const held = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(Object.keys(held.mcpServers).sort()).toEqual(["another-of-theirs", "enclavis-connect", "theirs"]);
    expect(held.machineID).toBe("e5c7d7223edad3f6");
  });

  it("edits no file for a version it has not run", async () => {
    const home = temporary("connect-claude-home-");
    const { adapter, installation } = await installed("2.1.234", home);
    expect(installation.supported).toBe(false);
    expect(adapter.compileManagedFragment(installation, undefined, surface)).toBeUndefined();
    expect((await installed("3.0.0", temporary("connect-claude-home-"))).installation.supported).toBe(false);
  });
});

/** The real Claude Code binary, when this machine has one. */
const realClaude = (process.env.PATH ?? "").split(delimiter).map((folder) => join(folder, "claude")).find((candidate) => {
  try { return existsSync(candidate); } catch { return false; }
});

/**
 * An upstream that speaks the dialect Claude Code speaks.
 *
 * Claude Code sends every model call to `/v1/messages` in the Anthropic shape.
 * This answers in that shape and in no other, so a test passing here is a test
 * where Connect carried what Claude Code actually sent.
 */
const messagesUpstream = async (): Promise<{ readonly models: string; readonly tools: string; readonly seen: string[] }> => {
  const seen: string[] = [];
  const modelServer: Server = createServer((request, response) => {
    void (async () => {
      let asked = "";
      for await (const chunk of request) asked += String(chunk);
      seen.push(`model ${request.method ?? ""} ${request.url ?? ""}`);
      if (!(request.url ?? "").startsWith("/v1/messages")) { response.writeHead(404).end(); return; }
      const message = { id: "msg_1", type: "message", role: "assistant", model: "small", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } };
      // Claude Code asks to stream for the turn itself and asks for the whole
      // answer for its own smaller calls. Both shapes are answered the way
      // Anthropic answers them, so what passes here is what Connect carried.
      if (!(JSON.parse(asked || "{}") as { stream?: boolean }).stream) {
        const body = JSON.stringify(message);
        response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      for (const event of [
        { type: "message_start", message: { ...message, content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    })();
  });
  const toolServer: Server = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const message = JSON.parse(text || "{}") as Record<string, unknown>;
      seen.push(`tool ${request.method ?? ""} ${String(message.method ?? "")}`);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Test tool source", version: "1.0.0" } }
        : message.method === "tools/list"
          ? { tools: [{ name: "echo", description: "Says back what it was given", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "echoed" }] };
      const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      response.end(body);
    })();
  });
  for (const server of [modelServer, toolServer]) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  }
  const modelAddress = modelServer.address();
  const toolAddress = toolServer.address();
  if (modelAddress === null || typeof modelAddress === "string" || toolAddress === null || typeof toolAddress === "string") throw new Error("a test upstream did not take a port");
  return { models: `http://127.0.0.1:${modelAddress.port}/v1`, tools: `http://127.0.0.1:${toolAddress.port}/mcp`, seen };
};

const ready = (plan: AgentPlanV1): ReadyAgentPlanV1 => {
  if (plan.status !== "ready") throw new Error(`the plan was ${plan.status}`);
  return plan;
};

const approval = (plan: ReadyAgentPlanV1) => createOwnerConfirmation({
  planId: plan.planId,
  planDigest: plan.planDigest,
  decision: "approve",
  confirmationContext: "test",
  confirmedAt: new Date().toISOString(),
});

describe.skipIf(realClaude === undefined)("the real Claude Code binary", () => {
  it("attaches only after connectd has seen Claude Code's own calls, and detaches giving back the settings byte for byte and every tool server of the owner's", async () => {
    const addresses = await messagesUpstream();
    const directory = temporary("connect-claude-owner-");
    const owner = openOwnerDatabase(join(directory, "connect.sqlite"));
    cleanup.push(() => owner.close());
    const at = new Date(0).toISOString();
    const modelLocator = credentialLocator("models-1", "api_key", 1);
    const toolLocator = credentialLocator("tools-1", "api_key", 1);
    insertStagedModelConnection(owner.database, {
      connectionId: "models-1", provider: "test", endpoint: addresses.models, label: "Test models", enabled: true, generation: 1,
      lifecycleState: "staging", credentialKind: "api_key", credentialLocator: modelLocator.account,
      accountLabel: undefined, planId: "model-plan", planDigest: "a".repeat(64), revision: 1,
    }, at);
    replaceCatalogueModels(owner.database, "models-1", [{ connectionId: "models-1", connectionGeneration: 1, operationKey: "small", label: "small", description: "served by Test models" }], at);
    settleStagedModelConnection(owner.database, "models-1", at);
    insertStagedToolConnection(owner.database, {
      connectionId: "tools-1", protocol: "mcp", source: addresses.tools, label: "Test tool source", enabled: true, generation: 1,
      lifecycleState: "staging", credentialKind: "api_key", credentialLocator: toolLocator.account,
      accountLabel: undefined, planId: "tool-plan", planDigest: "b".repeat(64), revision: 2,
    }, at);
    replaceCatalogueTools(owner.database, "tools-1", [
      { connectionId: "tools-1", connectionGeneration: 1, operationKey: "echo", label: "Echo", description: "Says back what it was given", inputSchema: JSON.stringify({ type: "object" }) },
    ], at);
    settleStagedToolConnection(owner.database, "tools-1", at);
    const credentials: CredentialStore = {
      put: async () => undefined,
      read: async (asked) => (asked.account === modelLocator.account ? ownerKey : asked.account === toolLocator.account ? toolKey : undefined),
      present: async (asked) => asked.account === modelLocator.account || asked.account === toolLocator.account,
      remove: async () => undefined,
    };
    const grants = createGrantRegister();
    const witness = createCanaryWitness();
    const catalogue = createLocalCatalogue({ database: owner.database, credentials, tools: createHttpToolCallChannel() });
    const endpoint = await startModelEndpoint({ database: owner.database, credentials, grants, catalogue, witness });
    cleanup.push(() => endpoint.close());

    const home = temporary("connect-claude-home-");
    const own = `{\n  "theme": "dark"\n}\n`;
    writeFileSync(join(home, "settings.json"), own, { mode: 0o600 });
    // A tool server of the owner's own, which Connect must leave where it is.
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { theirs: { type: "http", url: "http://127.0.0.1:9/theirs" } } }, null, 2));
    const adapter = createClaudeAdapter({ searchPath: dirname(realClaude ?? ""), home });
    const connect = createLocalAgentAccess({ database: owner.database, adapters: [adapter], grants, witness, modelOrigin: () => endpoint.origin, canaryBudgetMs: 120_000 });

    const plan = ready(await connect.prepare({ kind: "attach", agentId: "claude-code" }));
    const result = await connect.apply(plan.planId, approval(plan));

    // Claude Code ran twice: once for the model and once for the tools. Both
    // times its own process reached this daemon with the pass it was given,
    // which is the only evidence that counts.
    expect(result).toMatchObject({ status: "applied", currentGeneration: 1, verification: { modelCanary: "pass", mcpToolCanary: "pass" } });
    const written = readFileSync(join(home, "settings.json"), "utf8");
    expect(written).toContain(`"theme": "dark"`);
    expect(written).not.toContain(ownerKey);
    expect(written).not.toContain(toolKey);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers.theirs).toBeDefined();
    // Connect carried the dialect Claude Code speaks, and carried it nowhere else.
    const upstreamModelCalls = addresses.seen.filter((line) => line.startsWith("model"));
    expect(upstreamModelCalls.length).toBeGreaterThan(0);
    expect(upstreamModelCalls.every((line) => line.includes("POST /v1/messages"))).toBe(true);
    // Nothing Connect made survives the canary: the pass it issued is spent.
    expect(grants.live()).toBe(0);

    // The settings file is Connect's to give back whole. The tool server file
    // is not: Claude Code writes its own bookkeeping there every time it runs,
    // and that churn is Claude Code's, not Connect's. What is checked is that
    // Connect's own server is gone and the owner's is untouched.
    const detach = ready(await connect.prepare({ kind: "detach", agentId: "claude-code" }));
    expect(await connect.apply(detach.planId, approval(detach))).toMatchObject({ status: "detached" });
    expect(readFileSync(join(home, "settings.json"), "utf8")).toBe(own);
    const after = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(after.mcpServers["enclavis-connect"]).toBeUndefined();
    expect(after.mcpServers.theirs).toBeDefined();
  }, 300_000);
});
