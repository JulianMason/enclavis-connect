import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import JSON5 from "json5";
import { connectTokenEnvName, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile } from "./owned-file.js";

const agentId = "openclaw";
const displayName = "OpenClaw";
const ownName = "enclavis-connect";
const provedFrom = [2026, 7, 0] as const;
const provedBelow = [2027, 0, 0] as const;
const apiKeyValue = `\${${connectTokenEnvName}}`;
const bearer = `Bearer \${${connectTokenEnvName}}`;

export interface OpenClawAdapterOptions { readonly searchPath?: string; readonly stateDir?: string; readonly configPath?: string }

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const parse = (source: string | undefined): Record<string, unknown> | undefined => {
  try { const value = source === undefined || source.trim().length === 0 ? {} : JSON5.parse(source) as unknown; return record(value) ? value : undefined; }
  catch { return undefined; }
};
const pretty = (value: Record<string, unknown>, source: string | undefined): string => `${JSON.stringify(value, null, 2)}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: unknown, origin: string): boolean => { try { return typeof value === "string" && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const map = (value: unknown): Record<string, unknown> | undefined => value === undefined ? {} : record(value) ? value : undefined;

const providerShape = (value: unknown, surface: ConnectSurfaceV1): boolean => record(value)
  && value.baseUrl === `${surface.modelOrigin}/v1`
  && value.apiKey === apiKeyValue
  && value.api === "openai-completions"
  && Array.isArray(value.models)
  && value.models.length === 1
  && record(value.models[0])
  && value.models[0].id === surface.modelKey
  && value.models[0].name === surface.modelKey;
const ownedProviderShape = (value: unknown): string | undefined => record(value)
  && typeof value.baseUrl === "string"
  && addressOnThisMachine(value.baseUrl)
  && value.baseUrl.endsWith("/v1")
  && value.apiKey === apiKeyValue
  && value.api === "openai-completions"
  && Array.isArray(value.models)
  && value.models.length === 1
  && record(value.models[0])
  && typeof value.models[0].id === "string"
  && value.models[0].name === value.models[0].id
  ? value.models[0].id : undefined;
const mcpShape = (value: unknown, surface: ConnectSurfaceV1): boolean => record(value)
  && value.url === surface.toolUrl
  && (value.transport === undefined || value.transport === "streamable-http")
  && record(value.headers)
  && value.headers.Authorization === bearer;
const ownedMcpShape = (value: unknown): boolean => record(value)
  && typeof value.url === "string"
  && addressOnThisMachine(value.url)
  && (value.transport === undefined || value.transport === "streamable-http")
  && record(value.headers)
  && value.headers.Authorization === bearer;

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
    return { agentId, displayName, binaryPath, binaryVersion: parsed?.join(".") ?? "unknown", configPath, supported: parsed !== undefined && atLeast(parsed, provedFrom) && !atLeast(parsed, provedBelow) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const held = parse(source); if (!held) return undefined;
    const models = map(held.models); const providers = models === undefined ? undefined : map(models.providers);
    const mcp = map(held.mcp); const servers = mcp === undefined ? undefined : map(mcp.servers);
    if (!models || !providers || !mcp || !servers || (providers[ownName] !== undefined && !providerShape(providers[ownName], surface)) || (servers[ownName] !== undefined && (surface.toolUrl === undefined || !mcpShape(servers[ownName], surface)))) return undefined;
    const next: Record<string, unknown> = {
      ...held,
      models: { ...models, mode: models.mode ?? "merge", providers: { ...providers, [ownName]: { baseUrl: `${surface.modelOrigin}/v1`, apiKey: apiKeyValue, api: "openai-completions", models: [{ id: surface.modelKey, name: surface.modelKey }] } } },
      ...(surface.toolUrl === undefined ? {} : { mcp: { ...mcp, servers: { ...servers, [ownName]: { transport: "streamable-http", url: surface.toolUrl, headers: { Authorization: bearer } } } } }),
    };
    return { bytes: pretty(next, source), redactedChanges: ["Adds OpenClaw's Enclavis Connect OpenAI-compatible model provider.", ...(surface.toolUrl === undefined ? ["Leaves tools unconfigured until you explicitly add them."] : ["Adds one authenticated local streamable HTTP MCP server called enclavis-connect."]), "Holds no upstream key; OpenClaw resolves a short-lived Connect pass from the launch environment."] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options_: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held) return undefined;
    const models = map(held.models); const providers = models === undefined ? undefined : map(models.providers);
    const mcp = map(held.mcp); const servers = mcp === undefined ? undefined : map(mcp.servers);
    const provider = providers?.[ownName]; const server = servers?.[ownName];
    if (ownedProviderShape(provider) === undefined || (server !== undefined && !ownedMcpShape(server))) return undefined;
    if (options_.sourceMatchesManaged === true) return { bytes: options_.restoreBytes, redactedChanges: ["Restores your exact OpenClaw configuration from before Connect attached it."] };
    const nextProviders = { ...providers }; delete nextProviders[ownName];
    const nextServers = { ...servers }; delete nextServers[ownName];
    const next: Record<string, unknown> = { ...held, models: { ...models, providers: nextProviders }, ...(server === undefined ? {} : { mcp: { ...mcp, servers: nextServers } }) };
    return { bytes: pretty(next, source), redactedChanges: ["Takes out Connect's OpenClaw model provider and MCP server."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => {
    const held = parse(source); const models = held === undefined ? undefined : map(held.models); const providers = models === undefined ? undefined : map(models.providers); const mcp = held === undefined ? undefined : map(held.mcp); const servers = mcp === undefined ? undefined : map(mcp.servers);
    return ownedProviderShape(providers?.[ownName]) !== undefined || ownedMcpShape(servers?.[ownName]);
  };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    const held = parse(source); const models = held === undefined ? undefined : map(held.models); const providers = models === undefined ? undefined : map(models.providers); const mcp = held === undefined ? undefined : map(held.mcp); const servers = mcp === undefined ? undefined : map(mcp.servers);
    const provider = providers?.[ownName]; const server = servers?.[ownName];
    return ownedProviderShape(provider) !== undefined && record(provider) && originAt(provider.baseUrl, modelOrigin) && (server === undefined || (ownedMcpShape(server) && record(server) && originAt(server.url, modelOrigin)));
  };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    if (supplied.some((value) => value === "--model" || value.startsWith("--model=") || value === "-m")) return undefined;
    const held = parse(source); const models = held === undefined ? undefined : map(held.models); const providers = models === undefined ? undefined : map(models.providers); const model = ownedProviderShape(providers?.[ownName]);
    return model === undefined ? undefined : [...supplied, "--model", `${ownName}/${model}`];
  };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => await new Promise((resolve) => {
    let done = false; let stdout = "";
    const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
      ? `Use the attached OpenClaw MCP tool named ${ownName}__invoke now with this exact JSON: ${JSON.stringify({ address: request.surface.toolInvocation.address, catalogueRevision: request.surface.toolInvocation.catalogueRevision, input: request.surface.toolInvocation.input ?? {} })}. Do not merely describe the call. Reply with the single word ok after it returns.`
      : "Reply with the single word ok.";
    // OpenClaw intentionally requires a session target even for `--local`.
    // This named, bounded canary session lives in the disposable state dir and
    // lets the adapter prove the actual provider route without touching a
    // user's ordinary conversation history.
    const child = spawn(request.installation.binaryPath, ["agent", "--local", "--json", "--session-key", "agent:main:enclavis-connect-canary", "--message", prompt, "--model", `${ownName}/${request.surface.modelKey}`], { cwd: tmpdir(), stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), OPENCLAW_STATE_DIR: dirname(request.installation.configPath), OPENCLAW_CONFIG_PATH: request.installation.configPath, [connectTokenEnvName]: request.grantToken } });
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the agent did not finish in the time allowed" }); }, request.budgetMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length); });
    child.on("error", () => finish({ ran: false, detail: "the agent would not start" }));
    child.on("close", (code) => finish(code === 0 && stdout.trim().length > 0 ? { ran: true, detail: "the agent returned a model reply" } : { ran: false, detail: `the agent exited without a model reply (code ${String(code ?? -1)})` }));
  });
  return { agentId, displayName, detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, launchArguments, runCanary };
};
