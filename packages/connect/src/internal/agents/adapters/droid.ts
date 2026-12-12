import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { paneRefusedForEnvironmentPass, connectModelKeys, connectTokenEnvName, namedModel, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, provedWindow, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile } from "./owned-file.js";

const agentId = "droid";
const displayName = "Droid";
const ownName = "Enclavis Connect";
const ownServer = "enclavis-connect";
const apiKeyValue = `\${${connectTokenEnvName}}`;
const bearer = `Bearer \${${connectTokenEnvName}}`;
const canaryError = (value: string, grantToken: string): string => value.trim().slice(-1_000)
  .replaceAll(grantToken, "[redacted]")
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:api[_-]?key|token)\s*[=:]\s*)[^\s"']+/gi, "$1[redacted]");
// The settings.json/customModels and user mcp.json contracts are bound to the
// current Droid CLI line. A future major is refused until its files have been
// exercised; this is deliberately not a claim that an unrun binary is safe.
const provedFrom = [0, 36, 0] as const;
const provedBelow = [2, 0, 0] as const;
// Droid 1.32 dropped the "mcp__" prefix from MCP tool names (Factory changelog, CLI v1.32.0).
const invokeName = (installation: AgentInstallationV1): string => { const version = versionOf(installation.binaryVersion); return version !== undefined && atLeast(version, [1, 32, 0]) ? `${ownServer}__invoke` : `mcp__${ownServer}__invoke`; };

export interface DroidAdapterOptions { readonly searchPath?: string; readonly home?: string; readonly settingsPath?: string; readonly mcpPath?: string }
type JsonValue = string | number | boolean | null | JsonValue[] | JsonRecord;
interface JsonRecord { readonly [key: string]: JsonValue | undefined }
interface DroidModel extends JsonRecord { model?: string; displayName?: string; baseUrl?: string; apiKey?: string; provider?: string }
interface DroidSettings extends JsonRecord { customModels?: JsonValue[]; model?: string }
interface DroidMcp extends JsonRecord { mcpServers?: JsonRecord }
interface DroidSource { readonly settings?: string; readonly mcp?: string }

const isString = (value: JsonValue | undefined): value is string => Object.prototype.toString.call(value) === "[object String]";
const isRecord = (value: JsonValue | undefined): value is JsonRecord => Object.prototype.toString.call(value) === "[object Object]";
const parse = (source: string | undefined): JsonValue | undefined => {
  try {
    if (source === undefined || source.trim().length === 0) return {};
    // SAFETY: JSON.parse returns only JSON primitives, arrays, and records; the
    // recursive JsonValue domain is exactly that closed representation.
    return JSON.parse(source) as JsonValue;
  } catch { return undefined; }
};
const parseSource = (source: string | undefined): DroidSource => {
  const value = parse(source);
  if (!isRecord(value)) return {};
  return { settings: isString(value.settings) ? value.settings : undefined, mcp: isString(value.mcp) ? value.mcp : undefined };
};
const sourceBytes = (value: DroidSource): string => `${JSON.stringify({ settings: value.settings ?? null, mcp: value.mcp ?? null }, null, 2)}\n`;
const pretty = (value: JsonRecord, source: string | undefined): string => `${JSON.stringify(value, null, 2)}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: JsonValue | undefined, origin: string): boolean => { try { return isString(value) && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const asModels = (value: JsonValue | undefined): JsonValue[] | undefined => value === undefined ? [] : Array.isArray(value) ? value : undefined;
const isUnknownRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// Connect's pick keeps the plain name it has always had; every other model on
// in Connect is listed beside it under its own name.
const modelName = (model: string, first: boolean): string => first ? ownName : `${ownName} ${model}`;
const namedOurs = (value: JsonValue | undefined): boolean => isRecord(value) && isString(value.displayName) && (value.displayName === ownName || value.displayName.startsWith(`${ownName} `));
const modelContract = (value: JsonValue | undefined, surface?: ConnectSurfaceV1): value is DroidModel => {
  if (!isRecord(value) || value.apiKey !== apiKeyValue || value.provider !== "generic-chat-completion-api" || !isString(value.model) || !isString(value.baseUrl) || (value.displayName !== ownName && value.displayName !== modelName(value.model, false))) return false;
  return surface === undefined || value.baseUrl === `${surface.modelOrigin}/v1`;
};
/** The id Droid gives a custom model: its name with spaces as dashes, then how many before it share that name. */
const droidModelId = (models: readonly JsonValue[], entry: DroidModel): string => {
  const slug = (value: JsonValue | undefined): string => isString(value) ? value.trim().replace(/\s+/g, "-") : "";
  return `custom:${slug(entry.displayName)}-${String(models.slice(0, models.indexOf(entry)).filter((other) => isRecord(other) && slug(other.displayName) === slug(entry.displayName)).length)}`;
};
const ownedModel = (value: JsonValue | undefined): DroidModel | undefined => {
  if (!modelContract(value) || !isString(value.baseUrl) || !addressOnThisMachine(value.baseUrl)) return undefined;
  return value;
};
const mcpContract = (value: JsonValue | undefined, surface?: ConnectSurfaceV1): boolean => {
  if (!isRecord(value) || value.type !== "http" || value.disabled !== false || value.headers === undefined || !isRecord(value.headers) || value.headers.Authorization !== bearer || !isString(value.url)) return false;
  return surface === undefined || value.url === surface.toolUrl;
};
const ownedMcp = (value: JsonValue | undefined): boolean => isRecord(value) && mcpContract(value) && isString(value.url) && addressOnThisMachine(value.url);

/**
 * Droid's documented stream-jsonrpc mode is the smallest correct canary
 * surface: Connect approves the one known read call and rejects everything
 * else without weakening Droid's normal safety behaviour. The session runs
 * with autonomy off, as the hosted launch does, because in high autonomy
 * Droid runs MCP calls without asking and the canary would see no approval.
 */
const runDroidToolCanary = async (request: CanaryRequestV1, prompt: string): Promise<CanaryReportV1> => await new Promise((resolve) => {
  const cwd = mkdtempSync(join(tmpdir(), "enclavis-droid-canary-"));
  const expected = toolCanaryArguments(request);
  let stdout = ""; let stderr = ""; let pending = ""; let completed = false; let approved = false; let protocol = "1.0.0";
  const finish = (value: CanaryReportV1): void => {
    if (completed) return;
    completed = true;
    clearTimeout(timer);
    child.kill("SIGTERM");
    resolve(value);
  };
  const detail = (): string => [canaryError(stderr, request.grantToken), canaryError(stdout, request.grantToken)].filter((value) => value.length > 0).join("; ");
  const write = (value: Record<string, unknown>): void => { child.stdin.write(`${JSON.stringify(value)}\n`); };
  const response = (id: string, result: Record<string, unknown>): void => write({ jsonrpc: "2.0", factoryApiVersion: "1.0.0", factoryProtocolVersion: protocol, type: "response", id, result });
  const onlyExpectedMcp = (value: unknown): boolean => {
    if (expected === undefined || !isUnknownRecord(value)) return false;
    const uses = value.toolUses;
    return Array.isArray(uses) && uses.length === 1 && uses.every((use) => {
      if (!isUnknownRecord(use) || !isUnknownRecord(use.toolUse) || !isUnknownRecord(use.details)) return false;
      const toolUse = use.toolUse; const details = use.details;
      return details.type === "mcp_tool" && details.serverName === ownServer && toolUse.name === invokeName(request.installation) && JSON.stringify(toolUse.input) === JSON.stringify(expected);
    });
  };
  const child = spawn(request.installation.binaryPath, ["--settings", request.installation.configPath, "exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), FACTORY_HOME: dirname(request.installation.configPath), [connectTokenEnvName]: request.grantToken },
  });
  child.once("spawn", () => request.started?.());
  const timer = setTimeout(() => {
    const output = detail();
    finish({ ran: false, detail: `the harness did not finish in the time allowed${output.length === 0 ? "" : `: ${output}`}` });
  }, request.budgetMs);
  timer.unref();
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8"); pending += chunk.toString("utf8");
    for (;;) {
      const newline = pending.indexOf("\n"); if (newline < 0) return;
      const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
      try {
        const message: unknown = JSON.parse(line);
        if (!isUnknownRecord(message)) continue;
        if (typeof message.factoryProtocolVersion === "string") protocol = message.factoryProtocolVersion;
        if (message.id === "initialize" && isUnknownRecord(message.error)) { finish({ ran: false, detail: `Droid rejected the governed canary: ${String(message.error.message ?? "unknown error")}` }); return; }
        if (message.id === "initialize") {
          write({ jsonrpc: "2.0", factoryApiVersion: "1.0.0", factoryProtocolVersion: protocol, type: "request", id: "message", method: "droid.add_user_message", params: { text: prompt } });
          continue;
        }
        if (message.id === "message" && isUnknownRecord(message.error)) { finish({ ran: false, detail: `Droid rejected the canary prompt: ${String(message.error.message ?? "unknown error")}` }); return; }
        if (message.method === "droid.request_permission" && typeof message.id === "string" && isUnknownRecord(message.params)) {
          const permitted = onlyExpectedMcp(message.params) && Array.isArray(message.params.options) && message.params.options.some((option) => isUnknownRecord(option) && option.value === "proceed_once");
          response(message.id, { selectedOption: permitted ? "proceed_once" : "cancel" });
          approved ||= permitted;
          continue;
        }
        if (message.method === "droid.session_notification" && isUnknownRecord(message.params) && isUnknownRecord(message.params.notification) && message.params.notification.type === "agent_turn_completed") {
          finish(approved ? { ran: true, detail: "the harness completed Connect's governed tool canary" } : { ran: false, detail: "the harness finished without invoking Connect's governed tool canary" });
        }
      } catch { finish({ ran: false, detail: "Droid returned an invalid governed-canary message" }); return; }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4_096) stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length); });
  child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: "the harness would not start" }));
  // Windows will not remove a folder a live process works in, so it goes once the child has closed.
  child.on("close", (code) => { rmSync(cwd, { recursive: true, force: true }); if (!completed) { const output = detail(); finish({ ran: false, detail: `the harness exited with code ${String(code ?? -1)}${output.length === 0 ? "" : `: ${output}`}` }); } });
  write({ jsonrpc: "2.0", factoryApiVersion: "1.0.0", factoryProtocolVersion: protocol, type: "request", id: "initialize", method: "droid.initialize_session", params: { machineId: "enclavis-connect", cwd, modelId: `custom:${ownName.replaceAll(" ", "-")}-0`, autonomyLevel: "off", mcpServers: request.surface.toolUrl === undefined ? [] : [{ type: "http", name: ownServer, url: request.surface.toolUrl, headers: [{ name: "Authorization", value: `Bearer ${request.grantToken}` }], oauth: false }] } });
});

/**
 * Droid's documented user-level surfaces are intentionally separate files:
 * `~/.factory/settings.json` for customModels and `~/.factory/mcp.json` for
 * user MCP servers. Connect composes those two documents into one fenced
 * source for the common attachment transaction, then writes each file with
 * the same expected-byte check and restores the first file if the second one
 * cannot be written. Project `.factory` files are never selected or mutated.
 */
export const createDroidAdapter = (options: DroidAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.FACTORY_HOME ?? join(homedir(), ".factory");
  const settingsPath = options.settingsPath ?? join(home, "settings.json");
  const mcpPath = options.mcpPath ?? join(home, "mcp.json");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("droid", searchPath); if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath: settingsPath, supported: false, provedRange: provedWindow(provedFrom, provedBelow) };
    return { agentId, displayName, binaryPath, binaryVersion: version.join("."), configPath: settingsPath, supported: atLeast(version, provedFrom) && !atLeast(version, provedBelow), provedRange: provedWindow(provedFrom, provedBelow) };
  };
  const readSource = async (_installation: AgentInstallationV1): Promise<string | undefined> => {
    const settings = readOwnedFile(settingsPath); const mcp = readOwnedFile(mcpPath);
    return settings === undefined && mcp === undefined ? undefined : sourceBytes({ settings, mcp });
  };
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const heldSource = parseSource(source); const settings = parse(heldSource.settings); const mcp = parse(heldSource.mcp);
    if (!isRecord(settings) || !isRecord(mcp)) return undefined;
    const models = asModels(settings.customModels); const servers = mcp.mcpServers === undefined ? {} : (isRecord(mcp.mcpServers) ? mcp.mcpServers : undefined);
    if (models === undefined || servers === undefined) return undefined;
    const wanted: DroidModel[] = connectModelKeys(surface).map((key, at) => ({ model: key, displayName: modelName(key, at === 0), baseUrl: `${surface.modelOrigin}/v1`, apiKey: apiKeyValue, provider: "generic-chat-completion-api" }));
    const existing = models.filter(namedOurs);
    if (existing.length > 0 && (existing.length !== wanted.length || existing.some((entry, at) => !modelContract(entry, surface) || entry.model !== wanted[at].model || entry.displayName !== wanted[at].displayName))) return undefined;
    const existingServer = servers[ownServer];
    if (existingServer !== undefined && (surface.toolUrl === undefined || !mcpContract(existingServer, surface))) return undefined;
    const nextModels = existing.length === 0 ? [...models, ...wanted] : models;
    const nextSettings: DroidSettings = { ...settings, customModels: nextModels };
    const nextMcp: DroidMcp = surface.toolUrl === undefined ? { ...mcp } : { ...mcp, mcpServers: { ...servers, [ownServer]: { type: "http", url: surface.toolUrl, headers: { Authorization: bearer }, disabled: false } } };
    return { bytes: sourceBytes({ settings: pretty(nextSettings, heldSource.settings), mcp: surface.toolUrl === undefined ? heldSource.mcp : pretty(nextMcp, heldSource.mcp) }), redactedChanges: ["Adds a Droid model for every model you have on in Connect. Pick one with /model.", ...(surface.toolUrl === undefined ? ["Adds no tools. You can add them later."] : ["Adds Connect's tools as a tool server named enclavis-connect."]), "No key or password is written to the files. Droid gets a short lived pass only when Connect starts it."] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, removal: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const heldSource = parseSource(source); const settings = parse(heldSource.settings); const mcp = parse(heldSource.mcp);
    if (!isRecord(settings) || !isRecord(mcp)) return undefined;
    const models = asModels(settings.customModels); const servers = mcp.mcpServers === undefined ? {} : (isRecord(mcp.mcpServers) ? mcp.mcpServers : undefined);
    if (models === undefined || servers === undefined) return undefined;
    const owned = models.filter((entry) => ownedModel(entry) !== undefined); const server = servers[ownServer];
    if (owned.length === 0 || (server !== undefined && !ownedMcp(server))) return undefined;
    if (removal.sourceMatchesManaged === true) return { bytes: removal.restoreBytes, redactedChanges: ["Takes out Connect's models and tools from Droid.", "Puts back your Droid settings exactly as they were before Connect attached it."] };
    const nextModels = models.filter((entry) => !owned.includes(entry)); const nextSettings: DroidSettings = { ...settings, customModels: nextModels };
    const nextMcp: DroidMcp = { ...mcp }; if (server !== undefined) { const nextServers = { ...servers }; delete nextServers[ownServer]; nextMcp.mcpServers = nextServers; }
    const next = sourceBytes({ settings: pretty(nextSettings, heldSource.settings), mcp: server === undefined ? heldSource.mcp : pretty(nextMcp, heldSource.mcp) });
    return { bytes: next.trim().length === 0 && !removal.fileExistedBefore ? undefined : next, redactedChanges: ["Takes out Connect's models and tools from Droid.", "Your own settings stay as they are."] };
  };
  const current = (source: string | undefined): { settings: DroidSettings; mcp: DroidMcp } | undefined => { const held = parseSource(source); const settings = parse(held.settings); const mcp = parse(held.mcp); return isRecord(settings) && isRecord(mcp) ? { settings, mcp } : undefined; };
  const holdsOwnFragment = (source: string | undefined): boolean => { const held = current(source); if (held === undefined) return false; const models = asModels(held.settings.customModels); const servers = isRecord(held.mcp.mcpServers) ? held.mcp.mcpServers : {}; return models?.some((entry) => ownedModel(entry) !== undefined) === true || ownedMcp(servers[ownServer]); };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => { const held = current(source); if (held === undefined) return false; const models = asModels(held.settings.customModels); const model = models?.find((entry) => ownedModel(entry) !== undefined); const servers = isRecord(held.mcp.mcpServers) ? held.mcp.mcpServers : {}; const server = servers[ownServer]; return model !== undefined && isRecord(model) && originAt(model.baseUrl, modelOrigin) && (server === undefined || (ownedMcp(server) && isRecord(server) && originAt(server.url, modelOrigin))); };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    // The process holds a Connect pass, so a model named here has to be one of Connect's.
    const held = current(source); const models = held === undefined ? undefined : asModels(held.settings.customModels);
    const listed = models?.flatMap((entry) => { const owned = ownedModel(entry); return owned === undefined ? [] : [droidModelId(models, owned)]; }) ?? [];
    const named = namedModel(supplied, ["--model", "-m"]);
    if (listed.length === 0 || named === null || (named !== undefined && !listed.includes(named))) return undefined;
    return named === undefined ? ["exec", "--model", listed[0], ...supplied] : ["exec", ...supplied];
  };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    // A one-shot Droid command cannot answer its MCP permission request. Use
    // the CLI's documented host protocol for the tool half only; model proof
    // stays the ordinary launched-agent journey.
    if (kind === "tool" && request.surface.toolInvocation !== undefined) {
      const prompt = `Use the attached Droid MCP tool named ${invokeName(request.installation)} with exactly this JSON: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe the call. Reply with the single word ok after it returns.`;
      return runDroidToolCanary(request, prompt);
    }
    return new Promise((resolve) => {
    const cwd = mkdtempSync(join(tmpdir(), "enclavis-droid-canary-"));
    let done = false; const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const prompt = "Reply with the single word ok.";
    let stdout = ""; let stderr = "";
    const child = spawn(request.installation.binaryPath, ["--settings", request.installation.configPath, "exec", "--model", `custom:${ownName.replaceAll(" ", "-")}-0`, "--output-format", "json", prompt], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), FACTORY_HOME: dirname(request.installation.configPath), [connectTokenEnvName]: request.grantToken } });
    child.once("spawn", () => request.started?.());
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 4_096) stdout += chunk.toString("utf8").slice(0, 4_096 - stdout.length); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4_096) stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length); });
    const detail = (): string => [canaryError(stderr, request.grantToken), canaryError(stdout, request.grantToken)].filter((value) => value.length > 0).join("; ");
    const timer = setTimeout(() => { child.kill("SIGKILL"); const output = detail(); finish({ ran: false, detail: `the harness did not finish in the time allowed${output.length === 0 ? "" : `: ${output}`}` }); }, request.budgetMs); timer.unref();
    child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: "the harness would not start" }));
    child.on("close", (code) => { rmSync(cwd, { recursive: true, force: true }); const output = detail(); finish(code === 0 ? { ran: true, detail: "the harness ran and finished" } : { ran: false, detail: `the harness exited with code ${String(code ?? -1)}${output.length === 0 ? "" : `: ${output}`}` }); });
    });
  };
  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => {
    const wanted = parseSource(bytes); const before = parseSource(expected); const currentSettings = readOwnedFile(settingsPath); const currentMcp = readOwnedFile(mcpPath);
    const expectedSettings = before.settings; const expectedMcp = before.mcp;
    if (currentSettings !== expectedSettings || currentMcp !== expectedMcp) throw new Error("the Droid configuration changed underneath this write");
    try { replaceOwnedFile(settingsPath, wanted.settings, expectedSettings); replaceOwnedFile(mcpPath, wanted.mcp, expectedMcp); } catch (error) { try { replaceOwnedFile(settingsPath, expectedSettings, wanted.settings); } catch { /* leave the conflict for recovery */ } throw error; }
  };
  const sourceFiles = (_installation: AgentInstallationV1, source: string | undefined) => {
    const { settings, mcp } = parseSource(source);
    return [{ path: settingsPath, text: settings }, { path: mcpPath, text: mcp }];
  };
  return { agentId, displayName, opensKeychain: true, pane: paneRefusedForEnvironmentPass(agentId), detect, readSource, sourceFiles, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment, holdsConnect, launchArguments, runCanary };
};
