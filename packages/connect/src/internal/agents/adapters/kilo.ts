import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { connectTokenEnvName, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile } from "./owned-file.js";

const agentId = "kilo-code";
const displayName = "Kilo Code";
const ownName = "enclavis-connect";
const schema = "https://app.kilo.ai/config.json";
const bearer = `Bearer {env:${connectTokenEnvName}}`;
const apiKey = `{env:${connectTokenEnvName}}`;
const provedFrom = [1, 0, 0] as const;
const provedBelow = [2, 0, 0] as const;

export interface KiloAdapterOptions { readonly searchPath?: string; readonly home?: string; readonly configPath?: string }
type JsonObject = Record<string, unknown>;
const record = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const parse = (source: string | undefined): JsonObject | undefined => {
  try { const value = source === undefined || source.trim().length === 0 ? {} : JSON.parse(source) as unknown; return record(value) ? value : undefined; }
  catch { return undefined; }
};
const pretty = (value: JsonObject, source: string | undefined): string => `${JSON.stringify(value, null, 2)}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: unknown, origin: string): boolean => { try { return typeof value === "string" && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const objectAt = (value: unknown, key: string): JsonObject | undefined => {
  if (!record(value)) return undefined;
  const found = value[key];
  return found === undefined ? {} : record(found) ? found : undefined;
};
const modelName = (value: unknown): string | undefined => record(value) && typeof value.model === "string" ? value.model : undefined;

const providerShape = (value: unknown, surface: ConnectSurfaceV1): boolean => {
  if (!record(value) || value.name !== "Enclavis Connect" || !record(value.options) || value.options.apiKey !== apiKey || value.options.baseURL !== `${surface.modelOrigin}/v1` || !record(value.models)) return false;
  const model = value.models[surface.modelKey];
  return Object.keys(value.models).length === 1 && record(model) && model.name === surface.modelKey;
};
const ownedProviderShape = (value: unknown): string | undefined => {
  if (!record(value) || value.name !== "Enclavis Connect" || !record(value.options) || typeof value.options.baseURL !== "string" || !addressOnThisMachine(value.options.baseURL) || !value.options.baseURL.endsWith("/v1") || value.options.apiKey !== apiKey || !record(value.models)) return undefined;
  const names = Object.keys(value.models);
  if (names.length !== 1) return undefined;
  const model = value.models[names[0]];
  return record(model) && model.name === names[0] ? names[0] : undefined;
};
const mcpShape = (value: unknown, surface: ConnectSurfaceV1): boolean => record(value) && value.type === "remote" && value.url === surface.toolUrl && value.oauth === false && value.enabled === true && record(value.headers) && value.headers.Authorization === bearer;
const ownedMcpShape = (value: unknown): boolean => record(value) && value.type === "remote" && typeof value.url === "string" && addressOnThisMachine(value.url) && value.oauth === false && value.enabled === true && record(value.headers) && value.headers.Authorization === bearer;

/**
 * Kilo's documented CLI accepts a JSON config through KILO_CONFIG_CONTENT.
 * The file remains a key-free attachment record; the grant and the complete
 * effective config are supplied only to the child process that Connect starts.
 * JSONC is deliberately not rewritten because doing so would discard owner
 * comments; an owner can use the documented JSON filename instead.
 */
export const createKiloAdapter = (options: KiloAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.KILO_HOME ?? join(homedir(), ".config", "kilo");
  const configPath = options.configPath ?? ["kilo.json", "config.json", "kilo.jsonc"].map((name) => join(home, name)).find((path) => existsSync(path)) ?? join(home, "kilo.json");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("kilo", searchPath); if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath, supported: false };
    return { agentId, displayName, binaryPath, binaryVersion: version.join("."), configPath, supported: atLeast(version, provedFrom) && !atLeast(version, provedBelow) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const held = parse(source); if (!held) return undefined;
    const providers = objectAt(held, "provider"); const mcp = objectAt(held, "mcp");
    if (!providers || !mcp || (providers[ownName] !== undefined && !providerShape(providers[ownName], surface)) || (surface.toolUrl !== undefined && mcp[ownName] !== undefined && !mcpShape(mcp[ownName], surface))) return undefined;
    const provider = { name: "Enclavis Connect", options: { apiKey, baseURL: `${surface.modelOrigin}/v1` }, models: { [surface.modelKey]: { name: surface.modelKey, tool_call: true } } };
    const next: JsonObject = { ...held, $schema: typeof held.$schema === "string" ? held.$schema : schema, model: `${ownName}/${surface.modelKey}`, provider: { ...providers, [ownName]: provider }, ...(surface.toolUrl === undefined ? {} : { mcp: { ...mcp, [ownName]: { type: "remote", url: surface.toolUrl, enabled: true, oauth: false, headers: { Authorization: bearer } } } }) };
    return { bytes: pretty(next, source), redactedChanges: ["Adds Kilo's Enclavis Connect OpenAI-compatible model provider.", ...(surface.toolUrl === undefined ? ["Leaves Kilo MCP tools unconfigured until you explicitly add them."] : ["Adds one remote MCP server called enclavis-connect on this machine."]), "Holds no upstream key; Kilo receives the short-lived Connect pass through KILO_CONFIG_CONTENT and the child environment."] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, removal: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held) return undefined;
    const providers = objectAt(held, "provider"); const mcp = objectAt(held, "mcp");
    if (!providers || !mcp || ownedProviderShape(providers[ownName]) === undefined || (mcp[ownName] !== undefined && !ownedMcpShape(mcp[ownName]))) return undefined;
    if (removal.sourceMatchesManaged === true) return { bytes: removal.restoreBytes, redactedChanges: ["Restores your exact Kilo configuration from before Connect attached it."] };
    const nextProviders = { ...providers }; delete nextProviders[ownName];
    const nextMcp = { ...mcp }; delete nextMcp[ownName];
    const next: JsonObject = { ...held, provider: nextProviders, ...(mcp[ownName] === undefined ? {} : { mcp: nextMcp }) };
    delete next.model;
    const bytes = pretty(next, source);
    return { bytes: bytes.trim().length === 0 && !removal.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Kilo's Connect model provider and MCP server."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => { const held = parse(source); return held !== undefined && objectAt(held, "provider") !== undefined && ownedProviderShape(objectAt(held, "provider")?.[ownName]) !== undefined; };
  const holdsOwnBody = (source: string | undefined): boolean => { const held = parse(source); return held !== undefined && (ownedProviderShape(objectAt(held, "provider")?.[ownName]) !== undefined || ownedMcpShape(objectAt(held, "mcp")?.[ownName])); };
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    const held = parse(source); const provider = held === undefined ? undefined : objectAt(held, "provider")?.[ownName];
    if (ownedProviderShape(provider) === undefined || !record(provider) || !record(provider.options) || !originAt(provider.options.baseURL, modelOrigin)) return false;
    const server = held === undefined ? undefined : objectAt(held, "mcp")?.[ownName];
    return server === undefined || (ownedMcpShape(server) && record(server) && originAt(server.url, modelOrigin));
  };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    if (supplied.some((value) => value === "--model" || value.startsWith("--model=") || value === "-m")) return undefined;
    const model = modelName(parse(source)); return model === undefined ? undefined : ["run", "--format", "json", "--model", model, ...supplied];
  };
  const launchEnvironment = ({ source }: { readonly source: string | undefined; readonly modelOrigin: string; readonly grantToken: string }): Record<string, string> | undefined => source === undefined || parse(source) === undefined ? undefined : { KILO_CONFIG_CONTENT: source };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-kilo-"));
    try {
      const held = await new Promise<CanaryReportV1>((resolve) => {
        let done = false; let stdout = "";
        const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
        const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
          ? `Use the attached Enclavis Connect MCP tool named ${ownName}_invoke with exactly this JSON: ${JSON.stringify({ address: request.surface.toolInvocation.address, catalogueRevision: request.surface.toolInvocation.catalogueRevision, input: request.surface.toolInvocation.input ?? {} })}. Do not merely describe the call. Reply with the single word ok after it returns.`
          : "Reply with the single word ok.";
        const config = readOwnedFile(request.installation.configPath);
        if (config === undefined) { finish({ ran: false, detail: "the staged Kilo configuration could not be read" }); return; }
        // KILO_CONFIG_CONTENT must be the exact managed config, not a newly
        // invented object. The canary source is recovered after the transition
        // has staged it, and the grant remains process-scoped.
        const child = spawn(request.installation.binaryPath, ["run", "--format", "json", "--model", `${ownName}/${request.surface.modelKey}`, "--dir", directory, prompt], { cwd: directory, stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), KILO_CONFIG_CONTENT: config, [connectTokenEnvName]: request.grantToken } });
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the agent did not finish in the time allowed" }); }, request.budgetMs); timer.unref();
        child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length); });
        child.on("error", () => finish({ ran: false, detail: "the agent would not start" }));
        child.on("close", (code) => finish(code === 0 && stdout.split("\n").some((line) => { try { const event = JSON.parse(line) as { type?: unknown; part?: { type?: unknown; text?: unknown } }; return (event.type === "text" && typeof event.part?.text === "string" && event.part.text.trim().length > 0) || (event.type === "text" && typeof event.part === "string"); } catch { return false; } }) ? { ran: true, detail: "the agent returned a model reply" } : { ran: false, detail: `the agent exited without a model reply (code ${String(code ?? -1)})` }));
      });
      return held;
    } finally { rmSync(directory, { recursive: true, force: true }); }
  };
  return { agentId, displayName, detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, launchArguments, launchEnvironment, runCanary };
};
