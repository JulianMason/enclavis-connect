import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
const apiKeyValue = `{env:${connectTokenEnvName}}`;
const providerPackage = "@ai-sdk/openai-compatible";
const provedFrom = [1, 14, 0] as const;
const provedBelow = [2, 0, 0] as const;

export interface OpenCodeAdapterOptions { readonly searchPath?: string; readonly home?: string; readonly configPath?: string }
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const parse = (source: string | undefined): Record<string, unknown> | undefined => { try { const value = source === undefined ? {} : JSON.parse(source) as unknown; return record(value) ? value : undefined; } catch { return undefined; } };
const pretty = (value: Record<string, unknown>, source: string | undefined): string => `${JSON.stringify(value, null, /\n([ \t]+)"/.exec(source ?? "")?.[1] ?? "  ")}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: unknown, origin: string): boolean => { try { return typeof value === "string" && new URL(value).origin === new URL(origin).origin; } catch { return false; } };

const providerShape = (value: unknown, surface: ConnectSurfaceV1): boolean => {
  if (!record(value) || value.name !== "Enclavis Connect" || value.npm !== providerPackage || !record(value.options) || value.options.baseURL !== `${surface.modelOrigin}/v1` || value.options.apiKey !== apiKeyValue || !record(value.models)) return false;
  const model = value.models[surface.modelKey];
  return Object.keys(value.models).length === 1 && record(model) && model.name === surface.modelKey;
};
const mcpShape = (value: unknown, surface: ConnectSurfaceV1): boolean => record(value) && value.type === "remote" && value.url === surface.toolUrl && value.codemode === false && (value.oauth === false || value.oauth === undefined) && record(value.headers) && value.headers.Authorization === `Bearer ${apiKeyValue}`;

/**
 * The signature Connect can still establish without the live surface that
 * made it.  Detach is deliberately stricter than recognizing a friendly
 * name: an owner may use that name for an unrelated provider, and should never
 * lose it merely because they asked Connect to remove its own configuration.
 */
const ownedProviderShape = (value: unknown): string | undefined => {
  if (!record(value) || value.name !== "Enclavis Connect" || value.npm !== providerPackage || !record(value.options) || typeof value.options.baseURL !== "string" || !addressOnThisMachine(value.options.baseURL) || !value.options.baseURL.endsWith("/v1") || value.options.apiKey !== apiKeyValue || !record(value.models)) return undefined;
  const names = Object.keys(value.models);
  if (names.length !== 1) return undefined;
  const model = value.models[names[0]];
  return record(model) && model.name === names[0] ? names[0] : undefined;
};
const ownedMcpShape = (value: unknown): boolean => record(value) && value.type === "remote" && typeof value.url === "string" && addressOnThisMachine(value.url) && value.codemode === false && (value.oauth === false || value.oauth === undefined) && record(value.headers) && value.headers.Authorization === `Bearer ${apiKeyValue}`;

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

export const createOpenCodeAdapter = (options: OpenCodeAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? join(homedir(), ".config", "opencode");
  const configuredPath = options.configPath ?? process.env.OPENCODE_CONFIG;
  const configPath = configuredPath ?? (readOwnedFile(join(home, "opencode.jsonc")) !== undefined ? join(home, "opencode.jsonc") : readOwnedFile(join(home, "opencode.json")) !== undefined ? join(home, "opencode.json") : join(home, "opencode.jsonc"));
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
    const providers = held.provider === undefined ? {} : record(held.provider) ? held.provider : undefined;
    const mcp = held.mcp === undefined ? {} : record(held.mcp) ? held.mcp : undefined;
    const selected = `${ownName}/${surface.modelKey}`;
    if (!providers || !mcp || (held.model !== undefined && typeof held.model !== "string") || (providers[ownName] !== undefined && !providerShape(providers[ownName], surface)) || (surface.toolUrl !== undefined && mcp[ownName] !== undefined && !mcpShape(mcp[ownName], surface))) return undefined;
    // This small, intentionally fixed tool surface is the agent-facing
    // catalogue API.  Exposing it directly lets the chosen model call the
    // named search/describe/invoke tools instead of asking OpenCode's Code
    // Mode to synthesize another tool layer around it.
    const next = { ...held, ...(held.$schema === undefined ? { $schema: schema } : {}), model: selected, provider: { ...providers, [ownName]: { name: "Enclavis Connect", npm: providerPackage, options: { baseURL: `${surface.modelOrigin}/v1`, apiKey: apiKeyValue }, models: { [surface.modelKey]: { name: surface.modelKey } } } }, ...(surface.toolUrl === undefined ? {} : { mcp: { ...mcp, [ownName]: { type: "remote", url: surface.toolUrl, codemode: false, oauth: false, headers: { Authorization: `Bearer ${apiKeyValue}` } } } }) };
    return { bytes: pretty(next, source), redactedChanges: ["Sends OpenCode to Connect for models and selects the connected model.", ...(surface.toolUrl === undefined ? ["Leaves tools unconfigured until you explicitly add them."] : ["Adds one remote MCP server called enclavis-connect on this machine."]), "Holds no upstream key; OpenCode substitutes its short-lived Connect pass from the launch environment."] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options_: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held || !record(held.provider)) return undefined;
    const modelKey = ownedProviderShape(held.provider[ownName]);
    const ownsMcp = record(held.mcp) && held.mcp[ownName] !== undefined && ownedMcpShape(held.mcp[ownName]);
    if (modelKey === undefined || held.model !== `${ownName}/${modelKey}` || (record(held.mcp) && held.mcp[ownName] !== undefined && !ownsMcp)) return undefined;
    if (options_.sourceMatchesManaged === true) return { bytes: options_.restoreBytes, redactedChanges: ["Restores your exact OpenCode configuration from before Connect attached it."] };
    // The selected `model` is an owner setting that Connect temporarily
    // replaced. If anything changed after attachment, restoring an old choice
    // would discard an unrelated edit, while deleting it would lose that choice.
    // Leave the file untouched and let the lifecycle surface the conflict.
    return undefined;
  };
  const holdsOwnFragment = (source: string | undefined): boolean => { const held = parse(source); return held !== undefined && record(held.provider) && ownedProviderShape(held.provider[ownName]) !== undefined; };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => { const held = parse(source); if (!held || !record(held.provider) || !record(held.provider[ownName]) || !record(held.provider[ownName].options) || typeof held.model !== "string" || !held.model.startsWith(`${ownName}/`) || !originAt(held.provider[ownName].options.baseURL, modelOrigin)) return false; const server = record(held.mcp) ? held.mcp[ownName] : undefined; if (server === undefined) return true; return record(server) && originAt(server.url, modelOrigin) && record(server.headers) && server.headers.Authorization === `Bearer ${apiKeyValue}`; };
  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => replaceOwnedFile(installation.configPath, bytes, expected);
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-opencode-"));
    const agentHome = join(directory, "home");
    mkdirSync(agentHome, { mode: 0o700 });
    try {
      if (!await initializeOpenCodeCanaryProject(directory, request.budgetMs)) return { ran: false, detail: "the temporary OpenCode project could not be prepared" };
      return await new Promise((resolve) => {
        let done = false;
        let stdout = "";
        const finish = (value: CanaryReportV1): void => {
          if (!done) { done = true; clearTimeout(timer); resolve(value); }
        };
        const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
          ? `Use the attached Enclavis Connect MCP tool named ${ownName}_invoke now with these exact JSON arguments: ${JSON.stringify({ address: request.surface.toolInvocation.address, catalogueRevision: request.surface.toolInvocation.catalogueRevision, input: request.surface.toolInvocation.input ?? {} })}. Do not merely describe the call or answer normally. After it returns, reply with the single word ok.`
          : "Reply with the single word ok.";
        const child = spawn(request.installation.binaryPath, ["run", "--format", "json", "--model", `${ownName}/${request.surface.modelKey}`, prompt], {
          cwd: directory,
          stdio: ["ignore", "pipe", "ignore"],
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: agentHome,
            TMPDIR: tmpdir(),
            XDG_CONFIG_HOME: join(agentHome, ".config"),
            XDG_DATA_HOME: join(agentHome, ".local", "share"),
            OPENCODE_TEST_HOME: agentHome,
            OPENCODE_DISABLE_PROJECT_CONFIG: "true",
            OPENCODE_CONFIG: request.installation.configPath,
            [connectTokenEnvName]: request.grantToken,
          },
        });
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the agent did not finish in the time allowed" }); }, request.budgetMs);
        timer.unref();
        child.stdout.on("data", (chunk: Buffer) => {
          // The canary prompt has a tiny bounded answer. A broken agent must
          // not turn validation into an unbounded transcript collector.
          if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length);
        });
        child.on("error", () => finish({ ran: false, detail: "the agent would not start" }));
        child.on("close", (code) => {
          if (code !== 0) return finish({ ran: false, detail: `the agent exited with code ${String(code ?? -1)}` });
          return finish(hasOpenCodeCanaryReply(stdout)
            ? { ran: true, detail: "the agent returned a model reply" }
            : { ran: false, detail: "the agent exited without a model reply" });
        });
      });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  };
  return { agentId, displayName, detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment, holdsConnect, runCanary };
};
