import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { getAsset, isSea } from "node:sea";
import { connectTokenEnvName, givesConnectModel, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type ConnectLeftoversV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1, type SettingsClashV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, provedWindow, versionOf } from "./agent-binary.js";
import { jsonMemberLines } from "./json-lines.js";
import { addressOnThisMachine } from "./local-address.js";
import { openCodeImageModel, takesImages } from "../model-endpoint-cards.js";
import { readOwnedFile, replaceOwnedFile, shownPath, whereAndUndo } from "./owned-file.js";
import { packagedHelperCommand } from "../attachment-credentials.js";
import { openCodeHookSender, openCodeHookSource, openCodeSetupHookSource, ownToolsStep } from "../harness-hook-carriers.js";
import { controlSocketPath } from "../../control/control-client.js";
import { toolsRoot } from "../../../catalogue/tools-folder.js";
import { openCodeServiceFailure, stopOpenCodeService } from "./opencode-service.js";

const agentId = "opencode";
const displayName = "OpenCode";
const ownName = "enclavis-connect";
const schema = "https://opencode.ai/config.json";
const providerPackage = "@ai-sdk/openai-compatible";
export const provedFrom = [1, 14, 0] as const;
const helperCommand = packagedHelperCommand();
const attachmentCredentialLeaf = { schema: "AttachmentCredentialLeafV1" as const, mode: "auth_command" as const, command: helperCommand ?? "", args: ["credential-helper", "--agent", agentId] as const, refreshBehavior: "cached" as const, removal: "revoke_store_entry" as const };
const legacyApiKey = `{env:${connectTokenEnvName}}`;
const pluginRuntimeFile = "opencode-plugin-runtime.json";
const pluginRuntimeManifestFile = "opencode-plugin-runtime-manifest.json";
const pluginRuntimeVersion = "1.18.20";
const pluginRuntimeRootSha256 = "69515f014bcb3423b94b906f585c6b76d60ffec54856427949247b3c52c96773";

export interface OpenCodeAdapterOptions { readonly searchPath?: string; readonly acquiredSearchPath?: () => string | undefined; readonly home?: string; readonly configPath?: string }
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const parse = (source: string | undefined): Record<string, unknown> | undefined => { try { const value = source === undefined ? {} : JSON.parse(source) as unknown; return record(value) ? value : undefined; } catch { return undefined; } };
const pretty = (value: Record<string, unknown>, source: string | undefined): string => `${JSON.stringify(value, null, /\n([ \t]+)"/.exec(source ?? "")?.[1] ?? "  ")}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: unknown, origin: string): boolean => { try { return typeof value === "string" && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const canaryDiagnostic = (value: string, grantToken: string): string => value.trim().slice(-4_096)
  .replaceAll(grantToken, "[redacted]")
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:\b(?:api[_-]?key|token|authorization)\b)\s*(?::|=)\s*"?)[^\s"',}]+/gi, "$1[redacted]");
const failureDetail = (message: string, stderr: string, grantToken: string): string => {
  const diagnostic = canaryDiagnostic(stderr, grantToken);
  return diagnostic.length === 0 ? message : `${message}; stderr: ${diagnostic}`;
};
const canaryStage = (stdout: string): "spawned" | "initialized" => stdout.split("\n").some((line) => {
  try { return (JSON.parse(line) as { readonly type?: unknown }).type === "step_start"; } catch { return false; }
}) ? "initialized" : "spawned";
const diagnosticTail = (value: string, grantToken: string): string => {
  const diagnostic = canaryDiagnostic(value, grantToken);
  if (diagnostic.length === 0) return "";
  return diagnostic.split("\n").slice(-8).map((line) => {
    try {
      const type = (JSON.parse(line) as { readonly type?: unknown }).type;
      return typeof type === "string" && /^[a-z_]{1,64}$/i.test(type) ? `event:${type}` : "[redacted]";
    } catch { return "[redacted]"; }
  }).join("\n").slice(-1_024);
};
const timeoutDetail = (stdout: string, stderr: string, grantToken: string, elapsedMs: number, code: number | null, signal: NodeJS.Signals | null): string => JSON.stringify({ schema: "OpenCodeCanaryTimeoutV1", stage: canaryStage(stdout), elapsedMs, exitCode: code, signal, stdoutTail: diagnosticTail(stdout, grantToken), stderrTail: diagnosticTail(stderr, grantToken) });
const cleanupReserveMs = (budgetMs: number): number => Math.min(1_000, Math.max(25, Math.floor(budgetMs / 10)));
const pluginRuntimeSources = (): { readonly bytes: string; readonly manifest: string } | undefined => {
  if (isSea()) return { bytes: getAsset(pluginRuntimeFile, "utf8"), manifest: getAsset(pluginRuntimeManifestFile, "utf8") };
  const directory = process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR;
  return directory === undefined ? undefined : { bytes: readFileSync(join(directory, pluginRuntimeFile), "utf8"), manifest: readFileSync(join(directory, pluginRuntimeManifestFile), "utf8") };
};
/* The packaged app carries the runtime sealed inside it. A daemon run from
   source has none unless it is pointed at the files the package step writes. */
const pluginRuntimeMissing = (): string => isSea()
  ? "the OpenCode plugin runtime sealed into this Connect app did not pass its checks; install Connect again"
  : process.env.ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR === undefined
    ? "this Connect daemon runs from source and carries no OpenCode plugin runtime; set ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR to the artifacts folder that scripts/package-daemon.mjs writes, then start the daemon again"
    : "ENCLAVIS_CONNECT_OPENCODE_PLUGIN_RUNTIME_DIR does not hold an OpenCode plugin runtime this build accepts; point it at the artifacts folder that scripts/package-daemon.mjs writes for this source";
export const materializeOpenCodePluginRuntime = (directory: string): boolean => {
  try {
    const source = pluginRuntimeSources();
    if (source === undefined) return false;
    const manifest = JSON.parse(source.manifest) as { readonly schema?: unknown; readonly fileName?: unknown; readonly sha256?: unknown; readonly version?: unknown };
    if (manifest.schema !== "OpenCodePluginRuntimeManifestV1" || manifest.fileName !== pluginRuntimeFile || manifest.version !== pluginRuntimeVersion || typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256) || createHash("sha256").update(source.bytes).digest("hex") !== manifest.sha256) return false;
    const payload = JSON.parse(source.bytes) as { readonly schema?: unknown; readonly version?: unknown; readonly files?: unknown };
    if (payload.schema !== "OpenCodePluginRuntimeV1" || payload.version !== pluginRuntimeVersion || !record(payload.files)) return false;
    const files = payload.files;
    if (!["package.json", "package-lock.json", "node_modules/@opencode-ai/plugin/package.json", "node_modules/@opencode-ai/plugin/node_modules/@ai-sdk/provider/package.json", "node_modules/@opencode-ai/plugin/node_modules/@opencode-ai/sdk/package.json", "node_modules/@opencode-ai/plugin/node_modules/effect/package.json", "node_modules/@opencode-ai/plugin/node_modules/zod/package.json"].every((path) => typeof files[path] === "string")) return false;
    const rootDigest = createHash("sha256").update(JSON.stringify(Object.entries(files).filter(([path]) => path.startsWith("node_modules/")).sort(([left], [right]) => left.localeCompare(right)).map(([path, encoded]) => [path, typeof encoded === "string" ? createHash("sha256").update(Buffer.from(encoded, "base64")).digest("hex") : null]))).digest("hex");
    if (rootDigest !== pluginRuntimeRootSha256) return false;
    const root = resolve(directory);
    if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) return false;
    for (const [path, encoded] of Object.entries(files)) {
      if (path.split("/").some((part) => part === "." || part === "..") || !/^(?:package(?:-lock)?\.json|node_modules\/(?:@?[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+(?:\/node_modules\/(?:@?[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+)*(?:\/(?:package\.json|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.js))?)$/.test(path) || typeof encoded !== "string") return false;
      const destination = resolve(root, path);
      if (!destination.startsWith(`${root}${sep}`)) return false;
      const parent = dirname(destination);
      let current = root;
      for (const part of relative(root, parent).split(sep).filter(Boolean)) { current = join(current, part); if (existsSync(current) && (!lstatSync(current).isDirectory() || lstatSync(current).isSymbolicLink())) return false; }
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (!lstatSync(parent).isDirectory() || lstatSync(parent).isSymbolicLink() || existsSync(destination)) return false;
      writeFileSync(destination, Buffer.from(encoded, "base64"), { mode: 0o600, flag: "wx" });
    }
    return true;
  } catch { return false; }
};

interface OpenCodeSourceV1 { readonly config?: string; readonly plugin?: string }
const sourceBytes = (source: OpenCodeSourceV1): string | undefined => source.config === undefined && source.plugin === undefined ? undefined : JSON.stringify({ config: source.config ?? null, plugin: source.plugin ?? null });
const sourceFrom = (source: string | undefined): OpenCodeSourceV1 | undefined => {
  if (source === undefined) return { config: undefined, plugin: undefined };
  try {
    const value = JSON.parse(source) as unknown;
    if (!record(value)) return undefined;
    if ((typeof value.config === "string" || value.config === null) && (typeof value.plugin === "string" || value.plugin === null)) {
      return { config: typeof value.config === "string" ? value.config : undefined, plugin: typeof value.plugin === "string" ? value.plugin : undefined };
    }
    return { config: source, plugin: undefined };
  } catch { return undefined; }
};
const pluginPathFor = (installation: AgentInstallationV1): string => join(dirname(installation.configPath), "plugins", "enclavis-connect.js");
/**
 * A plugin file in the shape every Connect build wrote: the mark (older builds
 * had none), one line that defines the plugin, and the end of the file. The
 * body changed between builds, so only the shape can be checked, and a shape
 * is not proof the file is Connect's. A file in it comes out only with a copy
 * kept; a file out of it stops the attach. OpenCode loads only `.js` and `.ts`
 * plugins, so the `.mjs` an early build wrote is never loaded and is left.
 */
const connectPluginShape = /^(?:\/\/ ENCLAVIS_CONNECT_PLUGIN_V1\n)?export const EnclavisConnect = async \((?:context)?\) => \(\{ config: async \(config\) => \{[^\n]* \} \}\);\n$/;
/** The shape this build writes: one line for each part both OpenCode 1.x and 2.x load. */
const connectPluginShapeV2 = /^\/\/ ENCLAVIS_CONNECT_PLUGIN_V2\n(?:const (?:credential|models|hook|server|setup) = async [^\n]*;\n){5}export default \{ id: "enclavis-connect", server, setup \};\n$/;
const ownPlugin = (bytes: string | undefined): boolean => bytes !== undefined && (connectPluginShape.test(bytes) || connectPluginShapeV2.test(bytes));
const providerModel = (value: unknown): { readonly baseURL: string; readonly modelKeys: readonly string[]; readonly legacy: boolean } | undefined => {
  if (!record(value) || !exactKeys(value, ["name", "npm", "options", "models"]) || value.name !== "Enclavis Connect" || value.npm !== providerPackage || !record(value.options) || !record(value.models) || typeof value.options.baseURL !== "string") return undefined;
  const legacy = exactKeys(value.options, ["baseURL", "apiKey"]) && value.options.apiKey === legacyApiKey;
  if (!(legacy || exactKeys(value.options, ["baseURL"]))) return undefined;
  const models = value.models;
  const names = Object.keys(models).sort();
  if (names.length < 1 || !names.every((name) => record(models[name]) && (exactKeys(models[name], ["name"]) || exactKeys(models[name], ["name", "attachment", "modalities"])) && models[name].name === name)) return undefined;
  return { baseURL: value.options.baseURL, modelKeys: names, legacy };
};
const modelKeysOf = (surface: ConnectSurfaceV1): readonly string[] => [...new Set(surface.modelKeys ?? [surface.modelKey])].sort();
const providerShape = (value: unknown, surface: ConnectSurfaceV1): boolean => {
  const model = providerModel(value);
  return model !== undefined && model.baseURL === `${surface.modelOrigin}/v1` && model.modelKeys.join("\n") === modelKeysOf(surface).join("\n");
};
const mcpShape = (value: unknown, surface: ConnectSurfaceV1): boolean => record(value) && exactKeys(value, ["type", "url", "oauth", "codemode"]) && value.type === "remote" && value.url === surface.toolUrl && value.oauth === false && value.codemode === false;

/**
 * The signature Connect can still establish without the live surface that
 * made it.  Detach is deliberately stricter than recognizing a friendly
 * name: an owner may use that name for an unrelated provider, and should never
 * lose it merely because they asked Connect to remove its own configuration.
 */
const ownedProviderShape = (value: unknown): readonly string[] | undefined => {
  const model = providerModel(value);
  return model !== undefined && addressOnThisMachine(model.baseURL) && model.baseURL.endsWith("/v1") ? model.modelKeys : undefined;
};
// OpenCode 2.x wraps a tool server in its own code mode unless `codemode` is false, and Connect's server is code already. OpenCode 1.x reads no such key.
const ownedMcpShape = (value: unknown): boolean => (record(value) && exactKeys(value, ["type", "url", "oauth"]) && value.type === "remote" && typeof value.url === "string" && addressOnThisMachine(value.url) && value.oauth === false) || record(value) && value.type === "remote" && typeof value.url === "string" && addressOnThisMachine(value.url) && value.codemode === false && (exactKeys(value, ["type", "url", "codemode"]) || (exactKeys(value, ["type", "url", "codemode", "oauth"]) && value.oauth === false) || ((exactKeys(value, ["type", "url", "codemode", "headers"]) || exactKeys(value, ["type", "url", "codemode", "oauth", "headers"])) && record(value.headers) && exactKeys(value.headers, ["Authorization"]) && value.headers.Authorization === `Bearer ${legacyApiKey}`));
/** Connect's own tool server as earlier builds wrote it, before `codemode`. Only this shape moves on at start; an owner's edit is left alone. */
const earlierMcpShape = (value: unknown): value is Record<string, unknown> => record(value) && exactKeys(value, ["type", "url", "oauth"]) && ownedMcpShape(value);

/**
 * The owner's setting, by its dotted name, that stops Connect writing the
 * config. A provider or tool server under Connect's name stops it only when it
 * is not Connect's own: the shape Connect writes now, or one it wrote before.
 */
const ownerClash = (held: Record<string, unknown>, surface?: ConnectSurfaceV1): string | undefined => {
  if (held.provider !== undefined && !record(held.provider)) return "provider";
  if (held.mcp !== undefined && !record(held.mcp)) return "mcp";
  if (held.model !== undefined && typeof held.model !== "string") return "model";
  const provider = record(held.provider) ? held.provider[ownName] : undefined;
  if (provider !== undefined && ownedProviderShape(provider) === undefined && (surface === undefined || !providerShape(provider, surface))) return `provider.${ownName}`;
  const server = record(held.mcp) ? held.mcp[ownName] : undefined;
  if (server !== undefined && !ownedMcpShape(server) && (surface === undefined || !mcpShape(server, surface))) return `mcp.${ownName}`;
  return undefined;
};

const pluginBytes = (surface: ConnectSurfaceV1): string | undefined => {
  const leaf = surface.credentialLeaf;
  if (leaf?.command === undefined || leaf.args === undefined) return undefined;
  const command = JSON.stringify(leaf.command);
  const args = JSON.stringify(leaf.args);
  // OpenCode reads its model list from config only, so the plugin replaces the
  // list written at attach with the models on in Connect now, each time
  // OpenCode starts. The pass goes only to the Connect address written here;
  // if the list cannot be read, the written one stays. The address and tool
  // server are set here again, so a project config read after the owner's
  // cannot point the pass anywhere else. The OpenCode CLI runs plugins under
  // Bun and its desktop app under Node, so the plugin uses only what both have.
  // OpenCode 1.x runs the plugin's server and 2.x its setup. 1.18 also runs setup in a part of 2.x it
  // carries, with no location, so setup ends there and server does the work.
  const own = JSON.stringify(ownName);
  const models = JSON.stringify(`${surface.modelOrigin}/v1/models`);
  const base = JSON.stringify(`${surface.modelOrigin}/v1`);
  const tools = JSON.stringify(surface.toolUrl ?? null);
  // The tools folder Connect writes for each harness is outside any project, so OpenCode is let read it.
  const folder = JSON.stringify(join(toolsRoot(), "**"));
  const image = JSON.stringify(openCodeImageModel);
  return [
    "// ENCLAVIS_CONNECT_PLUGIN_V2",
    `const credential = async (fresh = false, waitMs = 20000) => { if (!fresh && credential.key !== undefined) return credential.key; const { spawn } = await import("node:child_process"); for (let delay = 250, waited = 0; ; waited += delay, delay = Math.min(delay * 2, 4000)) { let output = "", code; try { code = await new Promise((resolve, reject) => { const child = spawn(${command}, ${args}, { stdio: ["ignore", "pipe", "ignore"] }); child.stdout.on("data", (chunk) => { output += chunk; }); child.once("error", reject); child.once("close", resolve); }); } catch { code = "spawn_failed"; } const key = output.trim(); if (code === 0 && /^[A-Za-z0-9_-]{43}$/.test(key)) return credential.key = key; if (waited >= waitMs) throw new Error(\`Enclavis Connect credential unavailable: \${code === "spawn_failed" ? code : code === 0 ? "stdout_empty_or_invalid" : "exit_nonzero"}\`); await new Promise((resolve) => setTimeout(resolve, delay)); } };`,
    `const models = async (key) => { try { const listed = await fetch(${models}, { headers: { Authorization: \`Bearer \${key}\` }, signal: AbortSignal.timeout(5000) }); return listed.ok ? ((await listed.json()).data ?? []).filter((model) => typeof model?.id === "string") : []; } catch { return []; } };`,
    openCodeHookSender(command),
    `const server = async (context) => ({ config: async (config) => { const key = await credential(false, 0).catch(() => undefined); const provider = config.provider?.[${own}]; if (provider) { provider.options = { ...provider.options, baseURL: ${base}, ...(key === undefined ? {} : { apiKey: key }) }; const cards = await models(key); if (cards.length > 0) provider.models = Object.fromEntries(cards.map((model) => [model.id, { name: model.id, ...(model.input_modalities?.includes?.("image") ? ${image} : {}) }])); } const server = config.mcp?.[${own}]; if (server && ${tools} !== null) { Object.assign(server, { type: "remote", url: ${tools}, ...(key === undefined ? {} : { headers: { Authorization: \`Bearer \${key}\` } }) }); const asked = config.permission?.external_directory; if (typeof config.permission !== "string") config.permission = { ...config.permission, external_directory: { ...(typeof asked === "string" ? { "*": asked } : asked), [${folder}]: "allow" } }; } }${openCodeHookSource()} });`,
    `const setup = async (ctx) => { if (ctx.location === undefined) return; let cards = await credential(false, 0).then(models, () => undefined); await ctx.model.transform((editor) => { if (editor.provider.get(${own}) === undefined || !cards?.length) return; const live = new Set(cards.map((card) => card.id)); for (const card of cards) editor.update(${own}, card.id, (model) => { model.name = card.id; model.enabled = true; model.capabilities = { ...model.capabilities, input: card.input_modalities?.includes?.("image") ? ["text", "image"] : ["text"] }; }); for (const model of editor.list(${own})) if (!live.has(model.id)) editor.update(${own}, model.id, (draft) => { draft.enabled = false; }); }); await ctx.session.hook("model.request", async (event) => { event.baseURL = ${base}; const key = await credential().catch(() => undefined); if (key !== undefined) event.headers.authorization = \`Bearer \${key}\`; }, { providerID: ${own} }); await ctx.session.hook("http.response", async (event) => { if (event.response.status !== 401) return; const key = await credential(true, 0).catch(() => undefined); if (key === undefined) return; const request = event.request.clone(); const headers = new Headers(request.headers); headers.set("authorization", \`Bearer \${key}\`); event.response = await fetch(request.url, { method: request.method, headers, body: request.body === null ? undefined : await request.arrayBuffer(), signal: request.signal }); }, { providerID: ${own} }); if (${tools} !== null) await ctx.mcp.transform((editor) => { if (editor.get(${own}) !== undefined) editor.update(${own}, (draft) => { Object.assign(draft, { type: "remote", url: ${tools} }, credential.key === undefined ? {} : { headers: { Authorization: \`Bearer \${credential.key}\` } }); }); }); if (cards === undefined) credential(false, 600000).then(async (key) => { cards = await models(key); await ctx.model.reload(); if (${tools} !== null) await ctx.mcp.reload(); }).catch(() => undefined);${openCodeSetupHookSource()} };`,
    `export default { id: ${own}, server, setup };`,
    "",
  ].join("\n");
};
const helperLeaf = (generation: number) => ({ ...attachmentCredentialLeaf, args: [...attachmentCredentialLeaf.args, "--generation", String(generation), "--socket", controlSocketPath()] });
/** The Connect address in Connect's lines: its provider's, or with no provider, its tool server's. */
const connectOriginIn = (held: Record<string, unknown>): string | undefined => {
  const provider = record(held.provider) ? held.provider[ownName] : undefined;
  const server = record(held.mcp) ? held.mcp[ownName] : undefined;
  const address = provider === undefined ? (ownedMcpShape(server) ? (server as { url: string }).url : undefined) : providerModel(provider)?.baseURL;
  const end = provider === undefined ? "/mcp" : "/v1";
  return address?.endsWith(end) === true ? address.slice(0, -end.length) : undefined;
};
/** The plugin this build writes beside these config lines for this generation. */
const writtenPlugin = (held: Record<string, unknown>, generation: number): string | undefined => {
  const origin = connectOriginIn(held);
  const server = record(held.mcp) ? held.mcp[ownName] : undefined;
  if (origin === undefined) return undefined;
  return pluginBytes({ modelOrigin: origin, tokenEnvName: connectTokenEnvName, modelKey: "", ...(record(server) && typeof server.url === "string" ? { toolUrl: server.url } : {}), credentialLeaf: helperLeaf(generation) });
};
/**
 * Every plugin this build writes beside these model lines for this generation. Taking Connect's tool server out by
 * hand leaves the plugin Connect wrote beside it, which still names that server, so the plugin is Connect's either way.
 */
const writtenPlugins = (held: Record<string, unknown>, generation: number): readonly string[] => {
  const origin = connectOriginIn(held);
  if (origin === undefined) return [];
  const surface = { modelOrigin: origin, tokenEnvName: connectTokenEnvName, modelKey: "", credentialLeaf: helperLeaf(generation) };
  return [writtenPlugin(held, generation), pluginBytes(surface), pluginBytes({ ...surface, toolUrl: `${surface.modelOrigin}/mcp` })].filter((bytes): bytes is string => bytes !== undefined);
};

/**
 * OpenCode's JSON mode reports the completed assistant text as a `text` event.
 * An exit code only says its CLI stopped; it does not prove the selected model
 * answered through Connect. The endpoint witness proves the selected route;
 * requiring one exact prose spelling on top of that makes a healthy local
 * model look broken when it replies with harmless punctuation or casing.
 */
export const hasOpenCodeCanaryReply = (stdout: string): boolean => stdout
  .split("\n")
  .some((line) => {
    try {
      const event = JSON.parse(line) as { type?: unknown; part?: { text?: unknown } };
      return event.type === "text" && typeof event.part?.text === "string" && event.part.text.trim().length > 0;
    } catch { return false; }
  });

/** OpenCode discovers remote MCP servers only when it is running in a project. */
export const initializeOpenCodeCanaryProject = async (directory: string, budgetMs: number): Promise<boolean> => await new Promise((resolve) => {
  let settled = false;
  const finish = (value: boolean): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
  const child = spawn("git", ["init", "--quiet", directory], { stdio: "ignore" });
  const timer = setTimeout(() => { child.kill("SIGKILL"); finish(false); }, Math.min(10_000, budgetMs));
  timer.unref();
  child.on("error", () => finish(false));
  child.on("close", (code) => finish(code === 0));
});

export const openCodeCanaryConfig = (surface: ConnectSurfaceV1): string => JSON.stringify({
  $schema: schema,
  // With no Connect model, OpenCode answers on its own default model. ponytail: the check runs in an empty home, so that
  // is OpenCode's free default, not a model the owner signed in to; carry the owner's model line in if that falls short.
  ...(!givesConnectModel(true, surface) ? {} : {
    model: `${ownName}/${surface.modelKey}`,
    provider: {
      [ownName]: {
        name: "Enclavis Connect",
        npm: providerPackage,
        options: { baseURL: `${surface.modelOrigin}/v1` },
        models: { [surface.modelKey]: { name: surface.modelKey } },
      },
    },
  }),
  ...(surface.toolUrl === undefined ? {} : {
    mcp: {
      [ownName]: {
        type: "remote",
        url: surface.toolUrl,
        oauth: false,
        codemode: false,
      },
    },
  }),
});

export const createOpenCodeAdapter = (options: OpenCodeAdapterOptions = {}): AgentAdapter => {
  const searchPath = (): string => [options.acquiredSearchPath?.(), options.searchPath ?? process.env.PATH].filter((value): value is string => value !== undefined).join(":");
  const home = options.home ?? join(homedir(), ".config", "opencode");
  const configuredPath = options.configPath ?? process.env.OPENCODE_CONFIG;
  const configPath = configuredPath ?? (readOwnedFile(join(home, "opencode.jsonc")) !== undefined ? join(home, "opencode.jsonc") : readOwnedFile(join(home, "opencode.json")) !== undefined ? join(home, "opencode.json") : join(home, "opencode.jsonc"));
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("opencode", searchPath()); if (!binaryPath) return undefined;
    const version = (await ask(binaryPath, ["--version"], 10_000, probeEnvironment())) ?? "";
    const parsed = versionOf(version);
    return { agentId, displayName, binaryPath, binaryVersion: parsed?.join(".") ?? "unknown", configPath, supported: parsed !== undefined && atLeast(parsed, provedFrom), provedRange: provedWindow(provedFrom) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => sourceBytes({ config: readOwnedFile(installation.configPath), plugin: readOwnedFile(pluginPathFor(installation)) });
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const prior = sourceFrom(source); const held = parse(prior?.config); const plugin = pluginBytes(surface);
    if (!prior || !held || plugin === undefined) return undefined;
    const providers = held.provider === undefined ? {} : record(held.provider) ? held.provider : undefined;
    const mcp = held.mcp === undefined ? {} : record(held.mcp) ? held.mcp : undefined;
    const provider = providers?.[ownName];
    const mcpServer = mcp?.[ownName];
    const providerIsCurrent = providerShape(provider, surface);
    const providerIsOwned = ownedProviderShape(provider) !== undefined;
    const mcpIsCurrent = mcpShape(mcpServer, surface);
    const mcpIsOwned = ownedMcpShape(mcpServer);
    if (!providers || !mcp || ownerClash(held, surface) !== undefined) return undefined;
    // This small, intentionally fixed tool surface is the agent-facing
    // catalogue API, served as one remote tool server.
    const nextMcp = surface.toolUrl === undefined
      ? (mcpIsOwned ? Object.fromEntries(Object.entries(mcp).filter(([key]) => key !== ownName)) : mcp)
      : { ...mcp, [ownName]: { type: "remote", url: surface.toolUrl, oauth: false, codemode: false } };
    // OpenCode can use a provider without naming one of its models, so the
    // owner's own `model` line is left as they wrote it. Every model on in
    // Connect is listed, and the owner picks one in OpenCode itself.
    const withModel = givesConnectModel(true, surface);
    const { [ownName]: _provider, ...ownerProviders } = providers;
    const next: Record<string, unknown> = { ...held, ...(held.$schema === undefined ? { $schema: schema } : {}), provider: withModel ? { ...providers, [ownName]: { name: "Enclavis Connect", npm: providerPackage, options: { baseURL: `${surface.modelOrigin}/v1` }, models: Object.fromEntries(modelKeysOf(surface).map((key) => [key, { name: key, ...(takesImages(key) ? openCodeImageModel : {}) }])) } } : providerIsOwned ? ownerProviders : providers };
    if (!withModel && Object.keys(next.provider as object).length === 0) delete next.provider;
    if (Object.keys(nextMcp).length === 0) { if (mcpIsOwned) delete next.mcp; }
    else next.mcp = nextMcp;
    return { bytes: sourceBytes({ config: pretty(next, prior.config), plugin })!, redactedChanges: [...(withModel ? ["Adds Connect as a model provider with every model you have on in Connect. Pick one with /models. OpenCode checks Connect each time it starts, so models you turn on or off later follow."] : ["Adds no model. Connect has none yet, so OpenCode keeps using its own models."]), ...(held.model === undefined ? [] : ["Your own model line stays as it is."]), ...(providerIsOwned && !providerIsCurrent ? [withModel ? "Replaces Connect's older model provider lines." : "Takes out Connect's older model provider lines."] : []), ...(surface.toolUrl === undefined ? ["Adds no tools. You can add them later.", ...(mcpIsOwned ? ["Takes out Connect's older tool server, because this attachment uses models only."] : [])] : ["Adds Connect's tools as a tool server named enclavis-connect.", "Lets OpenCode read the folder where Connect keeps your tools as files.", ...(mcpIsOwned && !mcpIsCurrent ? ["Replaces Connect's older tool server lines."] : [])]), "Adds a small plugin that gets OpenCode's pass from Connect. The pass is never saved to a file.", ownToolsStep, whereAndUndo(displayName, installation.configPath, pluginPathFor(installation)), `If the Harness Orchestration Pane is on this Mac, Herdr also writes its OpenCode files in ${shownPath(dirname(installation.configPath))} so OpenCode opens in the pane: plugins/herdr-agent-state.js, herdr-tui-session.js, herdr-opencode/tui.js and tui.jsonc. Herdr manages these files, so detaching leaves them.`] };
  };
  const settingsClash = (installation: AgentInstallationV1, source: string | undefined): SettingsClashV1 | undefined => {
    const prior = sourceFrom(source);
    if (prior === undefined) return undefined;
    const held = parse(prior.config);
    if (held === undefined) return { file: installation.configPath };
    const key = ownerClash(held);
    return key === undefined ? undefined : { file: installation.configPath, key };
  };
  const removeManagedFragment = (installation: AgentInstallationV1, source: string | undefined, options_: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const prior = sourceFrom(source); const held = parse(prior?.config); if (!prior || !held || (held.provider !== undefined && !record(held.provider))) return undefined;
    const provider = record(held.provider) ? held.provider[ownName] : undefined;
    const ownsMcp = record(held.mcp) && held.mcp[ownName] !== undefined && ownedMcpShape(held.mcp[ownName]);
    if ((provider === undefined ? !ownsMcp : ownedProviderShape(provider) === undefined) || (record(held.mcp) && held.mcp[ownName] !== undefined && !ownsMcp)) return undefined;
    // The plugin goes only when it is byte for byte the one this attachment wrote. A plugin the owner changed stays, and its pass already ends with the attachment.
    const written = options_.generation === undefined ? [] : writtenPlugins(held, options_.generation);
    const keptPlugin = prior.plugin !== undefined && !written.includes(prior.plugin) ? prior.plugin : undefined;
    const pluginChanges = keptPlugin === undefined ? ["Takes out Connect's models and tools from OpenCode, and the small plugin that got OpenCode its pass."] : ["Takes out Connect's models and tools from OpenCode.", `Keeps the plugin at ${shownPath(pluginPathFor(installation))}, because it changed after Connect wrote it. Connect gives it no pass after this.`];
    if (options_.sourceMatchesManaged === true) return { bytes: options_.restoreBytes, redactedChanges: ["Takes out Connect's models and tools from OpenCode, and the small plugin that got OpenCode its pass.", "Puts back your OpenCode settings exactly as they were before Connect attached it."] };
    // A `model` naming Connect's provider is either one an older Connect set
    // in place of the owner's, or one the owner picked since. Restoring an old
    // choice would discard an edit, and deleting it would lose a choice, so the
    // file is left alone and the lifecycle surfaces the conflict.
    if (typeof held.model === "string" && held.model.startsWith(`${ownName}/`)) return undefined;
    // Otherwise only Connect's own entries go, and every edit of theirs stays.
    const { [ownName]: _provider, ...providers } = record(held.provider) ? held.provider : {};
    const next: Record<string, unknown> = { ...held, provider: providers };
    if (Object.keys(providers).length === 0) delete next.provider;
    if (ownsMcp && record(held.mcp)) { const { [ownName]: _server, ...servers } = held.mcp; if (Object.keys(servers).length === 0) delete next.mcp; else next.mcp = servers; }
    return { bytes: sourceBytes({ config: pretty(next, prior.config), plugin: keptPlugin }), redactedChanges: [...pluginChanges, "Your own settings stay as they are."] };
  };
  const leftovers = (installation: AgentInstallationV1, source: string | undefined): ConnectLeftoversV1 | undefined => {
    const prior = sourceFrom(source); const held = parse(prior?.config);
    if (!prior?.config || !held) return undefined;
    const text = prior.config;
    const provider = record(held.provider) ? held.provider[ownName] : undefined;
    const server = record(held.mcp) ? held.mcp[ownName] : undefined;
    const model = typeof held.model === "string" && held.model.startsWith(`${ownName}/`) ? held.model : undefined;
    const pieces = [
      ...(provider === undefined ? [] : [{ path: ["provider", ownName], what: "the enclavis-connect model provider", exact: ownedProviderShape(provider) !== undefined }]),
      ...(server === undefined ? [] : [{ path: ["mcp", ownName], what: "the enclavis-connect tool server", exact: ownedMcpShape(server) }]),
      ...(model === undefined ? [] : [{ path: ["model"], what: `the model line naming ${model}`, exact: true }]),
    ];
    const found = [
      ...pieces.flatMap((piece) => { const lines = jsonMemberLines(text, piece.path); return lines === undefined ? [] : [{ what: piece.what, file: installation.configPath, ...lines, exact: piece.exact }]; }),
      // The plugin goes with the config lines, and the attach keeps a copy of
      // it. A file out of Connect's shape stops the attach.
      ...(prior.plugin === undefined ? [] : [{ what: "the Connect plugin", file: pluginPathFor(installation), from: 1, to: Math.max(1, prior.plugin.split("\n").length - (prior.plugin.endsWith("\n") ? 1 : 0)), exact: ownPlugin(prior.plugin) }]),
    ];
    const next: Record<string, unknown> = { ...held };
    if (model !== undefined) delete next.model;
    for (const [table, entry] of [["provider", provider], ["mcp", server]] as const) {
      if (entry === undefined || !record(held[table])) continue;
      const { [ownName]: _ours, ...rest } = held[table];
      if (Object.keys(rest).length === 0) delete next[table]; else next[table] = rest;
    }
    return { found, bytes: sourceBytes({ config: pretty(next, text), plugin: undefined }), ...(model === undefined ? {} : { model: "With that model line gone, OpenCode starts on its own default model. Pick a Connect model with /models or --model." }) };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => { const held = parse(sourceFrom(source)?.config); return held !== undefined && (record(held.provider) && ownedProviderShape(held.provider[ownName]) !== undefined || connectOriginIn(held) !== undefined); };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  // Given a generation, the plugin must be the one this build writes for it, and no tool server may be in an earlier build's shape, so those move on at start.
  const holdsConnect = (source: string | undefined, modelOrigin: string, generation?: number): boolean => { const prior = sourceFrom(source); const held = parse(prior?.config); const provider = held !== undefined && record(held.provider) ? held.provider[ownName] : undefined; if (!held || !(provider === undefined ? connectOriginIn(held) !== undefined : record(provider) && record(provider.options) && originAt(provider.options.baseURL, modelOrigin))) return false; const server = record(held.mcp) ? held.mcp[ownName] : undefined; return (server === undefined || (record(server) && originAt(server.url, modelOrigin) && server.type === "remote")) && (generation === undefined || prior?.plugin === writtenPlugin(held, generation) && !earlierMcpShape(server)); };
  /**
   * An earlier build's plugin and tool server, in the bytes this attachment recorded, made the
   * ones this build writes. Earlier plugins fetched the pass with Bun alone, and
   * OpenCode's desktop app runs plugins under Node, where they always failed.
   */
  const migrateLegacyHelper = (source: string | undefined, generation: number): string | undefined => {
    const prior = sourceFrom(source); const held = parse(prior?.config);
    const plugin = held === undefined ? undefined : writtenPlugin(held, generation);
    const mcp = held !== undefined && record(held.mcp) ? held.mcp : undefined;
    const server = mcp?.[ownName];
    const wrapped = held !== undefined && mcp !== undefined && earlierMcpShape(server);
    if (plugin === undefined || (prior?.plugin !== undefined && !ownPlugin(prior.plugin)) || (prior?.plugin === plugin && !wrapped)) return undefined;
    return sourceBytes({ config: wrapped ? pretty({ ...held, mcp: { ...mcp, [ownName]: { ...server, codemode: false } } }, prior?.config) : prior?.config, plugin });
  };
  /**
   * Connect's provider and tool server in a shape it writes, for this daemon,
   * beside a plugin in Connect's shape that runs this attachment's helper, or
   * no plugin under the older provider that read the pass from the
   * environment. Every other key is the owner's to edit.
   */
  const ownsManagedLines = (source: string | undefined, modelOrigin: string, generation: number): boolean => {
    const prior = sourceFrom(source); const held = parse(prior?.config);
    if (!held || !holdsConnect(source, modelOrigin)) return false;
    const provider = record(held.provider) ? held.provider[ownName] : undefined;
    const server = record(held.mcp) ? held.mcp[ownName] : undefined;
    const leaf = helperLeaf(generation);
    return (provider === undefined || ownedProviderShape(provider) !== undefined) && (server === undefined || ownedMcpShape(server)) && (prior?.plugin === undefined
      ? providerModel(provider)?.legacy === true
      : ownPlugin(prior.plugin) && prior.plugin.includes(JSON.stringify(leaf.command)) && prior.plugin.includes(JSON.stringify(leaf.args)));
  };
  const launchArguments = (_installation: AgentInstallationV1, _source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    // A model is the owner's to pick, and Connect serves only the ones it has.
    // These flags could redirect a credential-bearing process.
    if (supplied.some((value) => value === "--provider" || value.startsWith("--provider=") || value === "--config" || value.startsWith("--config=") || value === "--config-dir" || value.startsWith("--config-dir="))) return undefined;
    return supplied;
  };
  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => {
    const before = sourceFrom(expected); const after = sourceFrom(bytes);
    if (!before || !after) throw new Error("invalid managed OpenCode source");
    const configPath = installation.configPath; const pluginPath = pluginPathFor(installation);
    if (readOwnedFile(configPath) !== before.config || readOwnedFile(pluginPath) !== before.plugin) throw new Error("the OpenCode source changed underneath this write");
    replaceOwnedFile(configPath, after.config, before.config);
    try { replaceOwnedFile(pluginPath, after.plugin, before.plugin); }
    catch (error) { try { replaceOwnedFile(configPath, before.config, after.config); } catch { /* retain the original failure */ } throw error; }
  };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    const startedAt = process.hrtime.bigint();
    const deadlineMs = Math.max(1, request.budgetMs - cleanupReserveMs(request.budgetMs));
    const elapsedMs = (): number => Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    const agentHome = join(directory, "home");
    mkdirSync(agentHome, { mode: 0o700 });
    try {
      if (!await initializeOpenCodeCanaryProject(directory, deadlineMs)) return { ran: false, stop: "setup_failed", detail: "the temporary OpenCode project could not be prepared" };
      const canaryPlugin = pluginBytes(request.surface);
      if (canaryPlugin === undefined) return { ran: false, stop: "setup_failed", detail: "the OpenCode credential plugin could not be prepared" };
      const configHome = join(agentHome, ".config", "opencode");
      mkdirSync(join(configHome, "plugins"), { recursive: true, mode: 0o700 });
      if (!materializeOpenCodePluginRuntime(configHome)) return { ran: false, stop: "runtime_missing", detail: pluginRuntimeMissing() };
      writeFileSync(join(configHome, "plugins", "enclavis-connect.js"), canaryPlugin, { mode: 0o600 });
      return await new Promise((resolve) => {
        let done = false;
        let stdout = "";
        let stderr = "";
        const finish = (value: CanaryReportV1): void => {
          if (!done) { done = true; clearTimeout(timer); resolve(value); }
        };
        const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
          ? `Use the attached Enclavis Connect MCP tool named ${ownName}_invoke now with these exact JSON arguments: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe the call or answer normally. After it returns, reply with the single word ok.`
          : "Reply with the single word ok.";
        // OpenCode 2.x runs a prompt in a shared background service unless told to run it alone, and prints its logs only then.
        const alone = (versionOf(request.installation.binaryVersion)?.[0] ?? 1) >= 2 ? ["--standalone"] : [];
        const child = spawn(request.installation.binaryPath, ["run", ...alone, "--print-logs", "--format", "json", ...(givesConnectModel(true, request.surface) ? ["--model", `${ownName}/${request.surface.modelKey}`] : []), prompt], {
          cwd: directory,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: agentHome,
            TMPDIR: tmpdir(),
            XDG_CONFIG_HOME: join(agentHome, ".config"),
            XDG_DATA_HOME: join(agentHome, ".local", "share"),
            XDG_STATE_HOME: join(agentHome, ".local", "state"),
            XDG_CACHE_HOME: join(agentHome, ".cache"),
            OPENCODE_TEST_HOME: agentHome,
            OPENCODE_DISABLE_PROJECT_CONFIG: "true",
            OPENCODE_CONFIG_CONTENT: openCodeCanaryConfig(request.surface),
          },
        });
        child.once("spawn", () => request.started?.());
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, Math.max(1, deadlineMs - elapsedMs()));
        timer.unref();
        child.stdout.on("data", (chunk: Buffer) => {
          // The canary prompt has a tiny bounded answer. A broken agent must
          // not turn validation into an unbounded transcript collector.
          if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          // Keep diagnostics useful without retaining an unbounded process log.
          if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8").slice(0, 64 * 1024 - stderr.length);
        });
        child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: failureDetail("the harness would not start", stderr, request.grantToken) }));
        child.on("close", (code, signal) => {
          if (timedOut) return finish({ ran: false, detail: timeoutDetail(stdout, stderr, request.grantToken, elapsedMs(), code, signal) });
          if (code !== 0) return finish({ ran: false, detail: failureDetail(`the harness exited with code ${String(code ?? -1)}`, stderr, request.grantToken) });
          return finish(hasOpenCodeCanaryReply(stdout)
            ? { ran: true, detail: "the harness returned a model reply" }
            : { ran: false, detail: failureDetail("the harness exited without a model reply", stderr, request.grantToken) });
        });
      });
    } finally { void rm(directory, { recursive: true, force: true }).catch(() => undefined); }
  };
  const sourceFiles = (installation: AgentInstallationV1, source: string | undefined) => {
    const files = sourceFrom(source);
    return [{ path: installation.configPath, text: files?.config }, { path: pluginPathFor(installation), text: files?.plugin }];
  };
  return { agentId, displayName, attachmentCredentialLeaf, capabilities: { model: true, tools: true, toolsWithoutModel: true }, pane: { opens: true, kind: "opencode", configEnvironment: { file: "OPENCODE_CONFIG", folder: "OPENCODE_CONFIG_DIR" }, integration: "opencode", resume: { sessionSource: "herdr:opencode", argument: "--session" } }, detect, readSource, sourceFiles, compileManagedFragment, settingsClash, removeManagedFragment, leftovers, holdsOwnFragment, holdsOwnBody, applyManagedFragment, holdsConnect, migrateLegacyHelper, ownsManagedLines, launchArguments, runCanary, stopBackgroundServer: stopOpenCodeService, harnessFailure: openCodeServiceFailure };
};
