import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dump, load } from "js-yaml";
import { paneRefusedForEnvironmentPass, connectModelKeys, connectTokenEnvName, namedModel, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, provedWindow, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile, whereAndUndo } from "./owned-file.js";

const agentId = "hermes";
const displayName = "Hermes";
const ownName = "enclavis-connect";
const provedFrom = [0, 11, 0] as const;
const provedBelow = [0, 12, 0] as const;
const bearer = `Bearer \${${connectTokenEnvName}}`;

export interface HermesAdapterOptions { readonly searchPath?: string; readonly home?: string }

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const parse = (source: string | undefined): Record<string, unknown> | undefined => {
  try {
    const value = source === undefined || source.trim().length === 0 ? {} : load(source) as unknown;
    return record(value) ? value : undefined;
  } catch { return undefined; }
};
const pretty = (value: Record<string, unknown>, source: string | undefined): string => {
  const rendered = dump(value, { noRefs: true, lineWidth: 0 });
  return source?.endsWith("\n") === false ? rendered.slice(0, -1) : rendered;
};
const originAt = (value: unknown, origin: string): boolean => { try { return typeof value === "string" && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const configMap = (value: unknown): Record<string, unknown> | undefined => value === undefined || value === null ? {} : record(value) ? value : undefined;
const diagnostic = (value: string, grantToken: string): string => value.trim().slice(-4_096)
  .replaceAll(grantToken, "[redacted]")
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:\b(?:api[_-]?key|token|authorization)\b)\s*(?::|=)\s*"?)[^\s"',}]+/gi, "$1[redacted]");

/** The provider's own model, then any more Connect listed beside it. */
const listedModels = (value: Record<string, unknown>): readonly string[] | undefined => {
  const models = value.models;
  if (typeof value.model !== "string") return undefined;
  if (models === undefined) return [value.model];
  return Array.isArray(models) && models[0] === value.model && models.every((model): model is string => typeof model === "string") ? models : undefined;
};
const providerShape = (value: unknown, surface: ConnectSurfaceV1): boolean => record(value)
  && value.name === "Enclavis Connect"
  && value.base_url === `${surface.modelOrigin}/v1`
  && value.key_env === connectTokenEnvName
  && value.api_mode === "chat_completions"
  && value.model === surface.modelKey
  && JSON.stringify(listedModels(value)) === JSON.stringify(connectModelKeys(surface));
const ownedProviderShape = (value: unknown): readonly string[] | undefined => record(value)
  && value.name === "Enclavis Connect"
  && typeof value.base_url === "string"
  && addressOnThisMachine(value.base_url)
  && value.base_url.endsWith("/v1")
  && value.key_env === connectTokenEnvName
  && value.api_mode === "chat_completions"
  ? listedModels(value) : undefined;
const mcpShape = (value: unknown, surface: ConnectSurfaceV1): boolean => record(value)
  && value.url === surface.toolUrl
  && record(value.headers)
  && value.headers.Authorization === bearer;
const ownedMcpShape = (value: unknown): boolean => record(value)
  && typeof value.url === "string"
  && addressOnThisMachine(value.url)
  && record(value.headers)
  && value.headers.Authorization === bearer;

/**
 * Hermes treats named custom providers as first-class OpenAI-compatible
 * routes, and its MCP client reads `mcp_servers` from the same config file.
 * The model selection remains on Connect's launch command: otherwise a direct
 * Hermes launch could inherit a short-lived pass it was never issued.
 */
export const createHermesAdapter = (options: HermesAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.HERMES_HOME ?? join(homedir(), ".hermes");
  const configPath = join(home, "config.yaml");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("hermes", searchPath); if (!binaryPath) return undefined;
    const version = (await ask(binaryPath, ["--version"], 10_000, probeEnvironment())) ?? "";
    const parsed = versionOf(version);
    return { agentId, displayName, binaryPath, binaryVersion: parsed?.join(".") ?? "unknown", configPath, supported: parsed !== undefined && atLeast(parsed, provedFrom) && !atLeast(parsed, provedBelow), provedRange: provedWindow(provedFrom, provedBelow) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const held = parse(source); if (!held) return undefined;
    const providers = configMap(held.providers);
    const servers = configMap(held.mcp_servers);
    if (!providers || !servers || (providers[ownName] !== undefined && !providerShape(providers[ownName], surface)) || (surface.toolUrl !== undefined && servers[ownName] !== undefined && !mcpShape(servers[ownName], surface))) return undefined;
    const next: Record<string, unknown> = {
      ...held,
      providers: { ...providers, [ownName]: { name: "Enclavis Connect", base_url: `${surface.modelOrigin}/v1`, key_env: connectTokenEnvName, api_mode: "chat_completions", model: surface.modelKey, ...(connectModelKeys(surface).length > 1 ? { models: connectModelKeys(surface) } : {}) } },
      ...(surface.toolUrl === undefined ? {} : { mcp_servers: { ...servers, [ownName]: { url: surface.toolUrl, headers: { Authorization: bearer } } } }),
    };
    return { bytes: pretty(next, source), redactedChanges: ["Adds Connect as a model provider with every model you have on in Connect. Pick one with /model.", "Your own model setting stays as it is.", ...(surface.toolUrl === undefined ? ["Adds no tools. You can add them later."] : ["Adds Connect's tools as a tool server named enclavis-connect."]), "No key or password is written to the file. Hermes gets a short lived pass only when Connect starts it.", whereAndUndo(displayName, installation.configPath)] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options_: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held) return undefined;
    const providers = configMap(held.providers);
    const servers = configMap(held.mcp_servers);
    if (!providers || !servers) return undefined;
    const provider = providers[ownName];
    const server = servers[ownName];
    if (ownedProviderShape(provider) === undefined || (server !== undefined && !ownedMcpShape(server))) return undefined;
    if (options_.sourceMatchesManaged === true) return { bytes: options_.restoreBytes, redactedChanges: ["Takes out Connect's models and tools from Hermes.", "Puts back your Hermes settings exactly as they were before Connect attached it."] };
    const nextProviders = { ...providers }; delete nextProviders[ownName];
    const nextServers = { ...servers }; delete nextServers[ownName];
    const next = { ...held, providers: nextProviders, ...(server === undefined ? {} : { mcp_servers: nextServers }) };
    const bytes = pretty(next, source);
    return { bytes: bytes.trim().length === 0 && !options_.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Connect's models and tools from Hermes.", "Your own settings stay as they are."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => {
    const held = parse(source); if (!held) return false;
    const providers = configMap(held.providers); const servers = configMap(held.mcp_servers);
    return ownedProviderShape(providers?.[ownName]) !== undefined || ownedMcpShape(servers?.[ownName]);
  };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    const held = parse(source); if (!held) return false;
    const providers = configMap(held.providers); const servers = configMap(held.mcp_servers);
    const provider = providers?.[ownName]; const server = servers?.[ownName];
    if (ownedProviderShape(provider) === undefined || !record(provider) || !originAt(provider.base_url, modelOrigin)) return false;
    return server === undefined || (ownedMcpShape(server) && record(server) && originAt(server.url, modelOrigin));
  };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    // The process holds a Connect pass, so the provider is Connect's and a
    // model named here has to be one Connect listed.
    // Hermes reads abbreviated long flags, so `--prov` is `--provider`.
    if (namedModel(supplied, ["--provider"], true) !== undefined) return undefined;
    const held = parse(source); const providers = held === undefined ? undefined : configMap(held.providers);
    const listed = ownedProviderShape(providers?.[ownName]);
    const named = namedModel(supplied, ["--model", "-m"], true);
    if (listed === undefined || named === null || (named !== undefined && !listed.includes(named))) return undefined;
    const own = held === undefined ? undefined : configMap(held.model);
    const owner = own?.provider === ownName && typeof own.default === "string" && listed.includes(own.default) ? own.default : listed[0];
    return named === undefined ? ["--provider", ownName, "--model", owner, ...supplied] : ["--provider", ownName, ...supplied];
  };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => await new Promise((resolve) => {
    let done = false;
    let stdout = "";
    let stderr = "";
    const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
      ? `Use the attached Enclavis Connect MCP tool to invoke the operation with exactly these JSON arguments: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe the call. Reply with the single word ok after it returns.`
      : "Reply with the single word ok.";
    const toolsets = kind === "tool" ? ownName : "hermes-cli";
    const child = spawn(request.installation.binaryPath, ["-z", prompt, "--provider", ownName, "--model", request.surface.modelKey, "--toolsets", toolsets], {
      cwd: tmpdir(),
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), HERMES_HOME: dirname(request.installation.configPath), [connectTokenEnvName]: request.grantToken },
    });
    child.once("spawn", () => request.started?.());
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the harness did not finish in the time allowed" }); }, request.budgetMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4_096) stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length); });
    child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: "the harness would not start" }));
    child.on("close", (code) => {
      const stderrDiagnostic = diagnostic(stderr, request.grantToken);
      const stdoutDiagnostic = diagnostic(stdout, request.grantToken);
      const detail = code === 0 && stdout.trim().length > 0 ? "the harness returned a model reply" : `the harness exited without a model reply (code ${String(code ?? -1)})`;
      const diagnostics = [
        stderrDiagnostic.length === 0 ? undefined : `stderr: ${stderrDiagnostic}`,
        stdoutDiagnostic.length === 0 ? undefined : `stdout: ${stdoutDiagnostic}`,
      ].filter((value): value is string => value !== undefined);
      finish({ ran: code === 0 && stdout.trim().length > 0, detail: diagnostics.length === 0 ? detail : `${detail}; ${diagnostics.join("; ")}` });
    });
  });
  return { agentId, displayName, pane: paneRefusedForEnvironmentPass(agentId), detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, launchArguments, runCanary };
};
