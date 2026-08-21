import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { connectTokenEnvName, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile } from "./owned-file.js";

const agentId = "opencode";
const displayName = "OpenCode";
const ownName = "enclavis-connect";
const schema = "https://opencode.ai/config.json";
const headerValue = `Bearer {env:${connectTokenEnvName}}`;
const providerPackage = "@opencode-ai/ai/providers/openai-compatible/responses";
const provedFrom = [1, 14, 0] as const;
const provedBelow = [2, 0, 0] as const;

export interface OpenCodeAdapterOptions { readonly searchPath?: string; readonly home?: string }
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const parse = (source: string | undefined): Record<string, unknown> | undefined => { try { const value = source === undefined ? {} : JSON.parse(source) as unknown; return record(value) ? value : undefined; } catch { return undefined; } };
const pretty = (value: Record<string, unknown>, source: string | undefined): string => `${JSON.stringify(value, null, /\n([ \t]+)"/.exec(source ?? "")?.[1] ?? "  ")}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: unknown, origin: string): boolean => { try { return typeof value === "string" && new URL(value).origin === new URL(origin).origin; } catch { return false; } };

const providerShape = (value: unknown, surface: ConnectSurfaceV1): boolean => {
  if (!record(value) || value.name !== "Enclavis Connect" || value.package !== providerPackage || !Array.isArray(value.env) || value.env.length !== 1 || value.env[0] !== connectTokenEnvName || !record(value.settings) || value.settings.baseURL !== `${surface.modelOrigin}/v1` || !record(value.models)) return false;
  const model = value.models[surface.modelKey];
  return Object.keys(value.models).length === 1 && record(model) && model.modelID === surface.modelKey;
};
const mcpShape = (value: unknown, surface: ConnectSurfaceV1): boolean => record(value) && value.type === "remote" && value.url === surface.toolUrl && value.codemode === false && record(value.headers) && value.headers.Authorization === headerValue;

/**
 * The signature Connect can still establish without the live surface that
 * made it.  Detach is deliberately stricter than recognizing a friendly
 * name: an owner may use that name for an unrelated provider, and should never
 * lose it merely because they asked Connect to remove its own configuration.
 */
const ownedProviderShape = (value: unknown): string | undefined => {
  if (!record(value) || value.name !== "Enclavis Connect" || value.package !== providerPackage || !Array.isArray(value.env) || value.env.length !== 1 || value.env[0] !== connectTokenEnvName || !record(value.settings) || typeof value.settings.baseURL !== "string" || !addressOnThisMachine(value.settings.baseURL) || !value.settings.baseURL.endsWith("/v1") || !record(value.models)) return undefined;
  const names = Object.keys(value.models);
  if (names.length !== 1) return undefined;
  const model = value.models[names[0]];
  return record(model) && model.modelID === names[0] ? names[0] : undefined;
};
const ownedMcpShape = (value: unknown): boolean => record(value) && value.type === "remote" && typeof value.url === "string" && addressOnThisMachine(value.url) && value.codemode === false && record(value.headers) && value.headers.Authorization === headerValue;

export const createOpenCodeAdapter = (options: OpenCodeAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? join(homedir(), ".config", "opencode");
  const configPath = readOwnedFile(join(home, "opencode.jsonc")) !== undefined ? join(home, "opencode.jsonc") : readOwnedFile(join(home, "opencode.json")) !== undefined ? join(home, "opencode.json") : join(home, "opencode.jsonc");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("opencode", searchPath); if (!binaryPath) return undefined;
    const version = (await ask(binaryPath, ["--version"], 10_000, probeEnvironment())) ?? "";
    const parsed = versionOf(version);
    return { agentId, displayName, binaryPath, binaryVersion: parsed?.join(".") ?? "unknown", configPath, supported: parsed !== undefined && atLeast(parsed, provedFrom) && !atLeast(parsed, provedBelow) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const held = parse(source); if (!held) return undefined;
    const providers = held.providers === undefined ? {} : record(held.providers) ? held.providers : undefined;
    const mcp = held.mcp === undefined ? {} : record(held.mcp) ? held.mcp : undefined;
    const servers = mcp?.servers === undefined ? {} : record(mcp?.servers) ? mcp.servers : undefined;
    const selected = `${ownName}/${surface.modelKey}`;
    if (!providers || !mcp || !servers || (held.model !== undefined && held.model !== selected) || (providers[ownName] !== undefined && !providerShape(providers[ownName], surface)) || (surface.toolUrl !== undefined && servers[ownName] !== undefined && !mcpShape(servers[ownName], surface))) return undefined;
    return { bytes: pretty({ ...held, ...(held.$schema === undefined ? { $schema: schema } : {}), model: selected, providers: { ...providers, [ownName]: { name: "Enclavis Connect", env: [connectTokenEnvName], package: providerPackage, settings: { baseURL: `${surface.modelOrigin}/v1` }, models: { [surface.modelKey]: { name: surface.modelKey, modelID: surface.modelKey } } } }, ...(surface.toolUrl === undefined ? {} : { mcp: { ...mcp, servers: { ...servers, [ownName]: { type: "remote", url: surface.toolUrl, headers: { Authorization: headerValue }, codemode: false } } } }) }, source), redactedChanges: ["Sends OpenCode to Connect for models and selects the connected model.", ...(surface.toolUrl === undefined ? ["Leaves tools unconfigured until you explicitly add them."] : ["Adds one remote MCP server called enclavis-connect on this machine."]), "Holds no upstream key; OpenCode substitutes its short-lived Connect pass from the launch environment."] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options_: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held || !record(held.providers)) return undefined;
    const modelKey = ownedProviderShape(held.providers[ownName]);
    const servers = record(held.mcp) && record(held.mcp.servers) ? held.mcp.servers : undefined;
    const ownsMcp = servers !== undefined && ownedMcpShape(servers[ownName]);
    if (modelKey === undefined || held.model !== `${ownName}/${modelKey}` || (servers !== undefined && !ownsMcp)) return undefined;
    const providers = { ...held.providers }; delete providers[ownName];
    const next: Record<string, unknown> = { ...held, providers };
    if (servers !== undefined && record(held.mcp)) { const keptServers = { ...servers }; delete keptServers[ownName]; next.mcp = { ...held.mcp, servers: keptServers }; }
    delete next.model;
    const bytes = pretty(next, source);
    return { bytes: bytes.trim().length === 0 && !options_.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Connect's OpenCode provider and MCP server."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => { const held = parse(source); return held !== undefined && record(held.providers) && ownedProviderShape(held.providers[ownName]) !== undefined; };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => { const held = parse(source); if (!held || !record(held.providers) || !record(held.providers[ownName]) || !record(held.providers[ownName].settings) || typeof held.model !== "string" || !held.model.startsWith(`${ownName}/`) || !originAt(held.providers[ownName].settings.baseURL, modelOrigin)) return false; const server = record(held.mcp) && record(held.mcp.servers) ? held.mcp.servers[ownName] : undefined; if (server === undefined) return true; return record(server) && originAt(server.url, modelOrigin) && record(server.headers) && server.headers.Authorization === headerValue; };
  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => replaceOwnedFile(installation.configPath, bytes, expected);
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    try { return await new Promise((resolve) => { let done = false; const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } }; const prompt = kind === "tool" && request.surface.toolInvocation !== undefined ? `Use the MCP tool ${ownName.replace(/-/g, "_")}_invoke with ${JSON.stringify({ address: request.surface.toolInvocation.address, catalogueRevision: request.surface.toolInvocation.catalogueRevision, input: {} })}; then reply ok.` : "Reply with the single word ok."; const child = spawn(request.installation.binaryPath, ["run", "--format", "json", "--model", `${ownName}/${request.surface.modelKey}`, prompt], { cwd: directory, stdio: ["ignore", "ignore", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), OPENCODE_CONFIG: request.installation.configPath, [connectTokenEnvName]: request.grantToken } }); const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the agent did not finish in the time allowed" }); }, request.budgetMs); timer.unref(); child.on("error", () => finish({ ran: false, detail: "the agent would not start" })); child.on("close", (code) => finish({ ran: true, detail: `the agent ran and finished with code ${String(code ?? -1)}` })); }); } finally { rmSync(directory, { recursive: true, force: true }); }
  };
  return { agentId, displayName, detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment, holdsConnect, runCanary };
};
