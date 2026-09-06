import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { connectTokenEnvName, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile } from "./owned-file.js";

const agentId = "kilo-code";
const displayName = "Kilo Code";
const ownName = "enclavis-connect";
const schema = "https://app.kilo.ai/config.json";
const bearer = `Bearer {env:${connectTokenEnvName}}`;
const apiKey = `{env:${connectTokenEnvName}}`;
// Kilo CLI 7.x is the current official distribution. Its documented JSON
// provider/MCP contract is unchanged; a future major remains fail-closed.
const provedFrom = [7, 0, 0] as const;
const provedBelow = [8, 0, 0] as const;

export interface KiloAdapterOptions { readonly searchPath?: string; readonly home?: string; readonly configPath?: string }
type KiloJsonValue = string | number | boolean | null | KiloJsonValue[] | KiloJsonRecord;
interface KiloJsonRecord { readonly [key: string]: KiloJsonValue | undefined }
interface KiloConfig extends KiloJsonRecord { model?: string; provider?: KiloJsonRecord; mcp?: KiloJsonRecord; $schema?: string }
const isString = (value: KiloJsonValue | undefined): value is string => Object.prototype.toString.call(value) === "[object String]";
const isNumber = (value: KiloJsonValue | undefined): value is number => Object.prototype.toString.call(value) === "[object Number]";
const isBoolean = (value: KiloJsonValue | undefined): value is boolean => Object.prototype.toString.call(value) === "[object Boolean]";
const isJsonRecord = (value: KiloJsonValue | undefined): value is KiloJsonRecord => Object.prototype.toString.call(value) === "[object Object]";
const isJsonValue = (value: KiloJsonValue | undefined): value is KiloJsonValue => {
  if (value === undefined || value === null || isString(value) || isNumber(value) || isBoolean(value)) return true;
  if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry));
  return isJsonRecord(value) && Object.values(value).every((entry) => isJsonValue(entry));
};
const canaryDiagnostic = (value: string, grantToken: string): string => (grantToken.length === 0 ? value : value.replaceAll(grantToken, "[redacted]")).trim().slice(-4_096)
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:\b(?:api[_-]?key|token|authorization)\b)\s*(?::|=)\s*"?)[^\s"',}]+/gi, "$1[redacted]");
const failureDetail = (message: string, stderr: string, grantToken: string): string => {
  const diagnostic = canaryDiagnostic(stderr, grantToken);
  return diagnostic.length === 0 ? message : `${message}; stderr: ${diagnostic}`;
};
const isKiloConfig = (value: KiloJsonValue): value is KiloConfig => isJsonRecord(value)
  && (value.model === undefined || isString(value.model))
  && (value.provider === undefined || isJsonRecord(value.provider))
  && (value.mcp === undefined || isJsonRecord(value.mcp));
const parse = (source: string | undefined): KiloConfig | undefined => {
  try {
    if (source === undefined || source.trim().length === 0) return {};
    // SAFETY: JSON.parse is immediately validated against the recursive Kilo JSON/config contract.
    const value = JSON.parse(source) as KiloJsonValue;
    return isJsonValue(value) && isKiloConfig(value) ? value : undefined;
  } catch { return undefined; }
};
const pretty = (value: KiloConfig, source: string | undefined): string => `${JSON.stringify(value, null, 2)}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: string | undefined, origin: string): boolean => { try { return value !== undefined && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const modelName = (value: KiloConfig | undefined): string | undefined => value?.model;

const matchesAttachedProvider = (value: KiloJsonValue | undefined, surface: ConnectSurfaceV1): boolean => {
  if (!isJsonRecord(value) || value.name !== "Enclavis Connect" || !isJsonRecord(value.options) || value.options.apiKey !== apiKey || value.options.baseURL !== `${surface.modelOrigin}/v1` || !isJsonRecord(value.models)) return false;
  const model = value.models[surface.modelKey];
  return Object.keys(value.models).length === 1 && isJsonRecord(model) && model.name === surface.modelKey;
};
const ownedProviderModel = (value: KiloJsonValue | undefined): string | undefined => {
  if (!isJsonRecord(value) || value.name !== "Enclavis Connect" || !isJsonRecord(value.options) || !isString(value.options.baseURL) || !addressOnThisMachine(value.options.baseURL) || !value.options.baseURL.endsWith("/v1") || value.options.apiKey !== apiKey || !isJsonRecord(value.models)) return undefined;
  const names = Object.keys(value.models);
  if (names.length !== 1) return undefined;
  const model = value.models[names[0]];
  return isJsonRecord(model) && model.name === names[0] ? names[0] : undefined;
};
const matchesAttachedMcp = (value: KiloJsonValue | undefined, surface: ConnectSurfaceV1): boolean => isJsonRecord(value) && value.type === "remote" && value.url === surface.toolUrl && value.oauth === false && value.enabled === true && isJsonRecord(value.headers) && value.headers.Authorization === bearer;
const ownedMcpServer = (value: KiloJsonValue | undefined): boolean => isJsonRecord(value) && value.type === "remote" && isString(value.url) && addressOnThisMachine(value.url) && value.oauth === false && value.enabled === true && isJsonRecord(value.headers) && value.headers.Authorization === bearer;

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
    const providers = held.provider ?? {}; const mcp = held.mcp ?? {};
    if (providers[ownName] !== undefined && !matchesAttachedProvider(providers[ownName], surface)) return undefined;
    if (surface.toolUrl !== undefined && mcp[ownName] !== undefined && !matchesAttachedMcp(mcp[ownName], surface)) return undefined;
    const provider = { name: "Enclavis Connect", options: { apiKey, baseURL: `${surface.modelOrigin}/v1` }, models: { [surface.modelKey]: { name: surface.modelKey, tool_call: true } } };
    const next: KiloConfig = { ...held, $schema: isString(held.$schema) ? held.$schema : schema, model: `${ownName}/${surface.modelKey}`, provider: { ...providers, [ownName]: provider } };
    if (surface.toolUrl !== undefined) next.mcp = { ...mcp, [ownName]: { type: "remote", url: surface.toolUrl, enabled: true, oauth: false, headers: { Authorization: bearer } } };
    return { bytes: pretty(next, source), redactedChanges: ["Adds Kilo's Enclavis Connect OpenAI-compatible model provider.", ...(surface.toolUrl === undefined ? ["Leaves Kilo MCP tools unconfigured until you explicitly add them."] : ["Adds one remote MCP server called enclavis-connect on this machine."]), "Holds no upstream key; Kilo receives the short-lived Connect pass through KILO_CONFIG_CONTENT and the child environment."] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, removal: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held) return undefined;
    const providers = held.provider ?? {}; const mcp = held.mcp ?? {};
    if (ownedProviderModel(providers[ownName]) === undefined || (mcp[ownName] !== undefined && !ownedMcpServer(mcp[ownName]))) return undefined;
    if (removal.sourceMatchesManaged === true) return { bytes: removal.restoreBytes, redactedChanges: ["Restores your exact Kilo configuration from before Connect attached it."] };
    const nextProviders = { ...providers }; delete nextProviders[ownName];
    const nextMcp = { ...mcp }; delete nextMcp[ownName];
    const next: KiloConfig = { ...held, provider: nextProviders };
    if (mcp[ownName] !== undefined) next.mcp = nextMcp;
    delete next.model;
    const bytes = pretty(next, source);
    return { bytes: bytes.trim().length === 0 && !removal.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Kilo's Connect model provider and MCP server."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => { const held = parse(source); return held !== undefined && ownedProviderModel(held.provider?.[ownName]) !== undefined; };
  const holdsOwnBody = (source: string | undefined): boolean => { const held = parse(source); return held !== undefined && (ownedProviderModel(held.provider?.[ownName]) !== undefined || ownedMcpServer(held.mcp?.[ownName])); };
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    const held = parse(source); const provider = held?.provider?.[ownName];
    if (ownedProviderModel(provider) === undefined || !isJsonRecord(provider) || !isJsonRecord(provider.options) || !originAt(isString(provider.options.baseURL) ? provider.options.baseURL : undefined, modelOrigin)) return false;
    const server = held?.mcp?.[ownName];
    return server === undefined || (ownedMcpServer(server) && isJsonRecord(server) && originAt(isString(server.url) ? server.url : undefined, modelOrigin));
  };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    if (supplied.some((value) => value === "--model" || value.startsWith("--model=") || value === "-m")) return undefined;
    const model = modelName(parse(source)); return model === undefined ? undefined : ["run", "--format", "json", "--model", model, ...supplied];
  };
  const launchEnvironment = ({ source }: { readonly source: string | undefined; readonly modelOrigin: string; readonly grantToken: string }): Record<string, string> | undefined => source === undefined || parse(source) === undefined ? undefined : { KILO_CONFIG_CONTENT: source };
  const hasCanaryReply = (line: string): boolean => {
    try {
      // SAFETY: JSON.parse is checked as a Kilo JSON value before inspecting the event fields.
      const event = JSON.parse(line) as KiloJsonValue;
      if (!isJsonRecord(event) || event.type !== "text") return false;
      const part = event.part;
      return isString(part) ? part.trim().length > 0 : isJsonRecord(part) && isString(part.text) && part.text.trim().length > 0;
    } catch { return false; }
  };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-kilo-"));
    const agentHome = join(directory, "home");
    mkdirSync(agentHome, { mode: 0o700 });
    try {
      const held = await new Promise<CanaryReportV1>((resolve) => {
        let done = false; let stdout = ""; let stderr = "";
        const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
        const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
          ? `Use the attached Enclavis Connect MCP tool named ${ownName}_invoke with exactly this JSON: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe the call. Reply with the single word ok after it returns.`
          : "Reply with the single word ok.";
        const config = readOwnedFile(request.installation.configPath);
        if (config === undefined) { finish({ ran: false, detail: "the staged Kilo configuration could not be read" }); return; }
        // KILO_CONFIG_CONTENT must be the exact managed config, not a newly
        // invented object. The canary source is recovered after the transition
        // has staged it, and the grant remains process-scoped.
        const child = spawn(request.installation.binaryPath, ["run", "--print-logs", "--log-level", "ERROR", "--format", "json", "--model", `${ownName}/${request.surface.modelKey}`, "--dir", directory, prompt], { cwd: directory, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: agentHome, TMPDIR: tmpdir(), KILO_CONFIG_CONTENT: config, [connectTokenEnvName]: request.grantToken } });
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: failureDetail("the agent did not finish in the time allowed", stderr, request.grantToken) }); }, request.budgetMs); timer.unref();
        child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length); });
        child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8").slice(0, 64 * 1024 - stderr.length); });
        child.on("error", () => finish({ ran: false, detail: failureDetail("the agent would not start", stderr, request.grantToken) }));
        child.on("close", (code) => finish(code === 0 && stdout.split("\n").some(hasCanaryReply) ? { ran: true, detail: "the agent returned a model reply" } : { ran: false, detail: failureDetail(`the agent exited without a model reply (code ${String(code ?? -1)})`, stderr, request.grantToken) }));
      });
      return held;
    } finally { rmSync(directory, { recursive: true, force: true }); }
  };
  return { agentId, displayName, detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, launchArguments, launchEnvironment, runCanary };
};
