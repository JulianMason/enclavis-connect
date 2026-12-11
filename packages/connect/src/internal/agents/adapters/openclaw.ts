import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import JSON5 from "json5";
import { paneRefusedForEnvironmentPass, connectModelKeys, connectTokenEnvName, namedModel, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, provedWindow, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { modelInputs } from "../model-endpoint-cards.js";
import { readOwnedFile, replaceOwnedFile, whereAndUndo } from "./owned-file.js";

const agentId = "openclaw";
const displayName = "OpenClaw";
const ownName = "enclavis-connect";
const provedFrom = [2026, 7, 0] as const;
const provedBelow = [2027, 0, 0] as const;
const apiKeyValue = `\${${connectTokenEnvName}}`;
const bearer = `Bearer \${${connectTokenEnvName}}`;

export interface OpenClawAdapterOptions { readonly searchPath?: string; readonly stateDir?: string; readonly configPath?: string }

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
interface JsonObject { [key: string]: JsonValue }
const isJsonObject = (value: JsonValue | undefined): value is JsonObject => value !== undefined && value !== null && !Array.isArray(value) && Object.prototype.toString.call(value) === "[object Object]";
const isJsonString = (value: JsonValue | undefined): value is string => value !== undefined && Object.prototype.toString.call(value) === "[object String]";
const parse = (source: string | undefined): JsonObject | undefined => {
  try {
    // SAFETY: JSON5.parse is the config-file boundary; the object guard below rejects every non-object root.
    const value = source === undefined || source.trim().length === 0 ? {} : JSON5.parse(source) as JsonValue;
    return isJsonObject(value) ? value : undefined;
  }
  catch { return undefined; }
};
const pretty = (value: JsonObject, source: string | undefined): string => `${JSON.stringify(value, null, 2)}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: JsonValue | undefined, origin: string): boolean => { try { return value !== undefined && isJsonString(value) && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const map = (value: JsonValue | undefined): JsonObject | undefined => value === undefined ? {} : isJsonObject(value) ? value : undefined;

/** Every self-named model in the provider, the one Connect starts on first. */
const modelIds = (value: JsonObject): readonly string[] | undefined => {
  if (!Array.isArray(value.models) || value.models.length < 1) return undefined;
  const ids = value.models.map((model) => isJsonObject(model) && isJsonString(model.id) && model.name === model.id ? model.id : undefined);
  return ids.every((id): id is string => id !== undefined) ? ids : undefined;
};
const providerConfigMatches = (value: JsonValue | undefined, surface: ConnectSurfaceV1): boolean => {
  if (!isJsonObject(value) || value.baseUrl !== `${surface.modelOrigin}/v1` || value.apiKey !== apiKeyValue || value.api !== "openai-completions") return false;
  return modelIds(value)?.join("\n") === connectModelKeys(surface).join("\n");
};
const ownedProviderModel = (value: JsonValue | undefined): readonly string[] | undefined => {
  if (!isJsonObject(value) || !isJsonString(value.baseUrl) || !addressOnThisMachine(value.baseUrl) || !value.baseUrl.endsWith("/v1") || value.apiKey !== apiKeyValue || value.api !== "openai-completions") return undefined;
  return modelIds(value);
};
const mcpConfigMatches = (value: JsonValue | undefined, surface: ConnectSurfaceV1): boolean => {
  if (!isJsonObject(value) || value.url !== surface.toolUrl || (value.transport !== undefined && value.transport !== "streamable-http") || !isJsonObject(value.headers)) return false;
  return value.headers.Authorization === bearer;
};
const ownedMcpConfig = (value: JsonValue | undefined): boolean => {
  if (!isJsonObject(value) || !isJsonString(value.url) || !addressOnThisMachine(value.url) || (value.transport !== undefined && value.transport !== "streamable-http") || !isJsonObject(value.headers)) return false;
  return value.headers.Authorization === bearer;
};

/**
 * OpenClaw's documented custom-provider and outbound MCP seams both live in
 * openclaw.json.  The selected model is deliberately supplied on Connect's
 * command line: a copied config cannot make an ordinary OpenClaw launch carry
 * a short-lived pass, and a conflicting user --model is refused before one is
 * handed to the process.
 */
export const createOpenClawAdapter = (options: OpenClawAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const stateDir = options.stateDir ?? process.env.OPENCLAW_STATE_DIR ?? join(homedir(), ".openclaw");
  const configPath = options.configPath ?? process.env.OPENCLAW_CONFIG_PATH ?? join(stateDir, "openclaw.json");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("openclaw", searchPath); if (!binaryPath) return undefined;
    const version = (await ask(binaryPath, ["--version"], 10_000, probeEnvironment())) ?? "";
    const parsed = versionOf(version);
    return { agentId, displayName, binaryPath, binaryVersion: parsed?.join(".") ?? "unknown", configPath, supported: parsed !== undefined && atLeast(parsed, provedFrom) && !atLeast(parsed, provedBelow), provedRange: provedWindow(provedFrom, provedBelow) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const held = parse(source); if (!held) return undefined;
    const models = map(held.models); const providers = models === undefined ? undefined : map(models.providers);
    const mcp = map(held.mcp); const servers = mcp === undefined ? undefined : map(mcp.servers);
    if (!models || !providers || !mcp || !servers || (providers[ownName] !== undefined && !providerConfigMatches(providers[ownName], surface)) || (servers[ownName] !== undefined && (surface.toolUrl === undefined || !mcpConfigMatches(servers[ownName], surface)))) return undefined;
    const next: JsonObject = {
      ...held,
      models: { ...models, mode: models.mode ?? "merge", providers: { ...providers, [ownName]: { baseUrl: `${surface.modelOrigin}/v1`, apiKey: apiKeyValue, api: "openai-completions", models: connectModelKeys(surface).map((key) => ({ id: key, name: key, input: modelInputs(key) })) } } },
    };
    if (surface.toolUrl !== undefined) next.mcp = { ...mcp, servers: { ...servers, [ownName]: { transport: "streamable-http", url: surface.toolUrl, headers: { Authorization: bearer } } } };
    return { bytes: pretty(next, source), redactedChanges: ["Adds Connect as a model provider with every model you have on in Connect. Pick one with /model.", "Your own model setting stays as it is.", ...(surface.toolUrl === undefined ? ["Adds no tools. You can add them later."] : ["Adds Connect's tools as a tool server named enclavis-connect."]), "No key or password is written to the file. OpenClaw gets a short lived pass when Connect starts it.", whereAndUndo(displayName, installation.configPath)] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options_: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held) return undefined;
    const models = map(held.models); const providers = models === undefined ? undefined : map(models.providers);
    const mcp = map(held.mcp); const servers = mcp === undefined ? undefined : map(mcp.servers);
    const provider = providers?.[ownName]; const server = servers?.[ownName];
    if (ownedProviderModel(provider) === undefined || (server !== undefined && !ownedMcpConfig(server))) return undefined;
    if (options_.sourceMatchesManaged === true) return { bytes: options_.restoreBytes, redactedChanges: ["Takes out Connect's models and tools from OpenClaw.", "Puts back your OpenClaw settings exactly as they were before Connect attached it."] };
    const nextProviders = { ...providers }; delete nextProviders[ownName];
    const nextServers = { ...servers }; delete nextServers[ownName];
    const next: JsonObject = { ...held, models: { ...models, providers: nextProviders } };
    if (server !== undefined) next.mcp = { ...mcp, servers: nextServers };
    return { bytes: pretty(next, source), redactedChanges: ["Takes out Connect's models and tools from OpenClaw.", "Your own settings stay as they are."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => {
    const held = parse(source); const models = held === undefined ? undefined : map(held.models); const providers = models === undefined ? undefined : map(models.providers); const mcp = held === undefined ? undefined : map(held.mcp); const servers = mcp === undefined ? undefined : map(mcp.servers);
    return ownedProviderModel(providers?.[ownName]) !== undefined || ownedMcpConfig(servers?.[ownName]);
  };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    const held = parse(source); const models = held === undefined ? undefined : map(held.models); const providers = models === undefined ? undefined : map(models.providers); const mcp = held === undefined ? undefined : map(held.mcp); const servers = mcp === undefined ? undefined : map(mcp.servers);
    const provider = providers?.[ownName]; const server = servers?.[ownName];
    return ownedProviderModel(provider) !== undefined && isJsonObject(provider) && originAt(provider.baseUrl, modelOrigin) && (server === undefined || (ownedMcpConfig(server) && isJsonObject(server) && originAt(server.url, modelOrigin)));
  };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    // The process holds a Connect pass, so a model named here has to be one of Connect's.
    const held = parse(source); const models = held === undefined ? undefined : map(held.models); const providers = models === undefined ? undefined : map(models.providers);
    const listed = ownedProviderModel(providers?.[ownName])?.map((key) => `${ownName}/${key}`);
    const named = namedModel(supplied, ["--model", "-m"]);
    if (listed === undefined || named === null || (named !== undefined && !listed.includes(named))) return undefined;
    const agents = held === undefined ? undefined : map(held.agents); const defaults = agents === undefined ? undefined : map(agents.defaults);
    const own = defaults?.model; const primary = typeof own === "string" ? own : isJsonObject(own) ? own.primary : undefined;
    return named === undefined ? [...supplied, "--model", typeof primary === "string" && listed.includes(primary) ? primary : listed[0]] : supplied;
  };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => await new Promise((resolve) => {
    let done = false; let stdout = "";
    const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
      ? `Use the attached OpenClaw MCP tool named ${ownName}__invoke now with this exact JSON: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe the call. Reply with the single word ok after it returns.`
      : "Reply with the single word ok.";
    // OpenClaw intentionally requires a session target even for `--local`.
    // This named, bounded canary session lives in the disposable state dir and
    // lets the adapter prove the actual provider route without touching a
    // user's ordinary conversation history.
    const child = spawn(request.installation.binaryPath, ["agent", "--local", "--json", "--session-key", "agent:main:enclavis-connect-canary", "--message", prompt, "--model", `${ownName}/${request.surface.modelKey}`], { cwd: tmpdir(), stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), OPENCLAW_STATE_DIR: dirname(request.installation.configPath), OPENCLAW_CONFIG_PATH: request.installation.configPath, [connectTokenEnvName]: request.grantToken } });
    child.once("spawn", () => request.started?.());
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the harness did not finish in the time allowed" }); }, request.budgetMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length); });
    child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: "the harness would not start" }));
    child.on("close", (code) => finish(code === 0 && stdout.trim().length > 0 ? { ran: true, detail: "the harness returned a model reply" } : { ran: false, detail: `the harness exited without a model reply (code ${String(code ?? -1)})` }));
  });
  return { agentId, displayName, opensKeychain: true, pane: paneRefusedForEnvironmentPass(agentId), detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, launchArguments, runCanary };
};
