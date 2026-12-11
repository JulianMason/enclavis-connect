import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paneRefusedForEnvironmentPass, connectTokenEnvName, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, provedWindow, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile, whereAndUndo } from "./owned-file.js";

const agentId = "kimi-code";
const displayName = "Kimi Code";
const ownName = "enclavis-connect";
const modelMetadata = "x-enclavis-connect";
// Kimi Code's current 0.34.x release documents both mcp.json and the
// launch-only KIMI_MODEL_* provider. A future major stays fail-closed until
// its files and invocation contract have been exercised.
const provedFrom = [0, 34, 0] as const;
const provedBelow = [1, 0, 0] as const;
const bearerEnvName = connectTokenEnvName;

export interface KimiAdapterOptions { readonly searchPath?: string; readonly acquiredSearchPath?: () => string | undefined; readonly home?: string; readonly configPath?: string }
type KimiJsonValue = string | number | boolean | null | KimiJsonValue[] | KimiJsonRecord;
interface KimiJsonRecord { readonly [key: string]: KimiJsonValue | undefined }
type KimiMcpServer = KimiJsonRecord & {
  readonly url?: string;
  readonly bearerTokenEnvVar?: string;
  readonly transport?: "sse";
  readonly headers?: KimiStringMap;
};
type KimiStringMap = KimiJsonRecord & { readonly [key: string]: string };
type KimiMcpServers = KimiJsonRecord & { readonly [key: string]: KimiMcpServer };
type KimiMcpConfig = KimiJsonRecord & {
  readonly mcpServers?: KimiMcpServers;
  readonly [modelMetadata]?: string;
};

function isString(value: KimiJsonValue | undefined): value is string { return Object.prototype.toString.call(value) === "[object String]"; }
function isJsonRecord(value: KimiJsonValue): value is KimiJsonRecord { return Object.prototype.toString.call(value) === "[object Object]"; }
const isStringMap = (value: KimiJsonValue | undefined): value is KimiStringMap => {
  if (value === undefined || !isJsonRecord(value)) return false;
  return Object.values(value).every((entry) => isString(entry));
};
function isMcpServer(value: KimiJsonRecord): value is KimiMcpServer {
  return (value.url === undefined || isString(value.url))
    && (value.bearerTokenEnvVar === undefined || isString(value.bearerTokenEnvVar))
    && (value.transport === undefined || value.transport === "sse")
    && (value.headers === undefined || isStringMap(value.headers));
}
const isMcpServers = (value: KimiJsonValue | undefined): value is KimiMcpServers => {
  if (value === undefined || !isJsonRecord(value)) return false;
  return Object.values(value).every((entry) => entry !== undefined && isJsonRecord(entry) && isMcpServer(entry));
};
const isMcpConfig = (value: KimiJsonValue): value is KimiMcpConfig => isJsonRecord(value)
  && (value.mcpServers === undefined || isMcpServers(value.mcpServers))
  && (value[modelMetadata] === undefined || isString(value[modelMetadata]));
const parse = (source: string | undefined): KimiMcpConfig | undefined => {
  try {
    if (source === undefined || source.trim().length === 0) return {};
    // SAFETY: JSON.parse is immediately validated against the closed Kimi MCP config contract.
    const value = JSON.parse(source) as KimiJsonValue;
    return isMcpConfig(value) ? value : undefined;
  } catch { return undefined; }
};
const pretty = (value: KimiMcpConfig, source: string | undefined): string => `${JSON.stringify(value, null, 2)}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: string | undefined, origin: string): boolean => { try { return value !== undefined && new URL(value).origin === new URL(origin).origin; } catch { return false; } };

const modelFrom = (value: KimiMcpConfig | undefined): string | undefined => {
  const model = value?.[modelMetadata];
  return model === undefined || model.length === 0 ? undefined : model;
};
const matchesAttachedMcpServer = (value: KimiMcpServer, surface: ConnectSurfaceV1): boolean => isMcpServer(value)
  && value.url === surface.toolUrl
  && value.bearerTokenEnvVar === bearerEnvName
  && value.transport === undefined
  && (value.headers === undefined || Object.keys(value.headers).length === 0);
const isOwnedMcpServer = (value: KimiMcpServer | undefined): boolean => value !== undefined && isMcpServer(value)
  && isString(value.url)
  && addressOnThisMachine(value.url)
  && value.bearerTokenEnvVar === bearerEnvName
  && value.transport === undefined
  && (value.headers === undefined || Object.keys(value.headers).length === 0);

/**
 * Kimi Code keeps models/providers in config.toml but deliberately supports a
 * launch-only KIMI_MODEL_* provider. Connect uses that documented path so no
 * key or base URL is persisted. Its user-level MCP contract is the adjacent
 * `$KIMI_CODE_HOME/mcp.json`, which is the one file this adapter owns.
 */
export const createKimiAdapter = (options: KimiAdapterOptions = {}): AgentAdapter => {
  const searchPath = (): string => [options.acquiredSearchPath?.(), options.searchPath ?? process.env.PATH].filter((value): value is string => value !== undefined).join(":");
  const home = options.home ?? process.env.KIMI_CODE_HOME ?? join(homedir(), ".kimi-code");
  const configPath = options.configPath ?? join(home, "mcp.json");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("kimi", searchPath()); if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath, supported: false, provedRange: provedWindow(provedFrom, provedBelow) };
    return { agentId, displayName, binaryPath, binaryVersion: version.join("."), configPath, supported: atLeast(version, provedFrom) && !atLeast(version, provedBelow), provedRange: provedWindow(provedFrom, provedBelow) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    const held = parse(source); if (!held) return undefined;
    const servers = held.mcpServers ?? {};
    const existing = servers?.[ownName];
    if (existing !== undefined && (!matchesAttachedMcpServer(existing, surface) || modelFrom(held) !== surface.modelKey)) return undefined;
    const nextServer = surface.toolUrl === undefined ? undefined : { url: surface.toolUrl, bearerTokenEnvVar: bearerEnvName };
    const next = { ...held, [modelMetadata]: surface.modelKey };
    if (nextServer !== undefined) next.mcpServers = { ...servers, [ownName]: nextServer };
    return { bytes: pretty(next, source), redactedChanges: ["Kimi Code uses your Connect model when Connect starts it. Its own model settings stay as they are.", ...(nextServer === undefined ? ["Adds no tools. You can add them later."] : ["Adds Connect's tools as a tool server named enclavis-connect."]), "No key or password is written to any file. Kimi Code gets a short lived pass when Connect starts it.", whereAndUndo(displayName, installation.configPath)] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options_: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held || modelFrom(held) === undefined) return undefined;
    const servers = held.mcpServers; const server = servers?.[ownName];
    if (server !== undefined && !isOwnedMcpServer(server)) return undefined;
    if (options_.sourceMatchesManaged === true) return { bytes: options_.restoreBytes, redactedChanges: ["Takes out Connect's model and tools from Kimi Code.", "Puts back your Kimi Code tool settings exactly as they were before Connect attached it."] };
    const next = { ...held }; delete next[modelMetadata];
    if (server !== undefined && servers !== undefined) { const nextServers = { ...servers }; delete nextServers[ownName]; next.mcpServers = nextServers; }
    const bytes = pretty(next, source);
    return { bytes: bytes.trim().length === 0 && !options_.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Connect's model and tools from Kimi Code.", "Your own settings stay as they are."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => {
    const held = parse(source); if (!held || modelFrom(held) === undefined) return false;
    const servers = held.mcpServers; return servers?.[ownName] === undefined || isOwnedMcpServer(servers[ownName]);
  };
  const holdsOwnBody = (source: string | undefined): boolean => {
    const held = parse(source); const servers = held?.mcpServers;
    return modelFrom(held) !== undefined || isOwnedMcpServer(servers?.[ownName]);
  };
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    const held = parse(source); if (!held || modelFrom(held) === undefined) return false;
    const servers = held.mcpServers; const server = servers?.[ownName];
    return server === undefined || (isOwnedMcpServer(server) && originAt(server.url, modelOrigin));
  };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    if (supplied.some((value) => value === "--model" || value.startsWith("--model=") || value === "-m")) return undefined;
    return modelFrom(parse(source)) === undefined ? undefined : supplied;
  };
  const launchEnvironment = ({ source, modelOrigin, grantToken }: { readonly source: string | undefined; readonly modelOrigin: string; readonly grantToken: string }): Record<string, string> | undefined => {
    const model = modelFrom(parse(source)); if (model === undefined) return undefined;
    return { KIMI_MODEL_NAME: model, KIMI_MODEL_API_KEY: grantToken, KIMI_MODEL_PROVIDER_TYPE: "openai", KIMI_MODEL_BASE_URL: `${modelOrigin}/v1`, KIMI_MODEL_CAPABILITIES: "always_thinking,tool_use" };
  };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => await new Promise((resolve) => {
    let done = false; let stdout = "";
    const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
      ? `Use the attached Kimi MCP tool named mcp__${ownName}__invoke with exactly this JSON: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe the call. Reply with the single word ok after it returns.`
      : "Reply with the single word ok.";
    // Kimi's documented prompt mode is already non-interactive/auto-approved;
    // `--prompt` and `--yolo` are explicitly mutually exclusive.
    const child = spawn(request.installation.binaryPath, ["--prompt", prompt, "--output-format", "stream-json"], {
      cwd: tmpdir(), stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), KIMI_CODE_HOME: dirname(request.installation.configPath), KIMI_MODEL_NAME: request.surface.modelKey, KIMI_MODEL_API_KEY: request.grantToken, KIMI_MODEL_PROVIDER_TYPE: "openai", KIMI_MODEL_BASE_URL: `${request.surface.modelOrigin}/v1`, KIMI_MODEL_CAPABILITIES: "always_thinking,tool_use", [connectTokenEnvName]: request.grantToken },
    });
    child.once("spawn", () => request.started?.());
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the harness did not finish in the time allowed" }); }, request.budgetMs); timer.unref();
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length); });
    child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: "the harness would not start" }));
    child.on("close", (code) => finish(code === 0 && stdout.trim().length > 0 ? { ran: true, detail: "the harness returned a model reply" } : { ran: false, detail: `the harness exited without a model reply (code ${String(code ?? -1)})` }));
  });
  return { agentId, displayName, pane: paneRefusedForEnvironmentPass(agentId), detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, launchArguments, launchEnvironment, runCanary };
};
