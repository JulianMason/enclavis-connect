import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paneRefusedForEnvironmentPass, connectTokenEnvName, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, provedWindow, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile } from "./owned-file.js";

const agentId = "cursor-cli";
const displayName = "Cursor CLI";
const ownName = "enclavis-connect";
const bearer = `Bearer \${env:${connectTokenEnvName}}`;
const provedFrom = [2026, 5, 5] as const;
const provedBelow = [2027, 0, 0] as const;
const canaryError = (value: string, secret: string): string => value.trim().slice(-1_000)
  .replaceAll(secret, "[redacted]")
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:api[_-]?key|token)\s*[=:]\s*)[^\s"']+/gi, "$1[redacted]");

export interface CursorAdapterOptions { readonly searchPath?: string; readonly home?: string; readonly configPath?: string }
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
interface JsonObject { readonly [key: string]: JsonValue | undefined }
interface CursorConfig extends JsonObject { mcpServers?: JsonObject }

const isString = (value: JsonValue | undefined): value is string => Object.prototype.toString.call(value) === "[object String]";
const isObject = (value: JsonValue | undefined): value is JsonObject => Object.prototype.toString.call(value) === "[object Object]";
const parse = (source: string | undefined): CursorConfig | undefined => {
  try {
    // SAFETY: JSON.parse returns only JSON primitives, arrays, and records;
    // isObject plus the mcpServers check establishes the closed config shape.
    const value = source === undefined || source.trim().length === 0 ? {} : JSON.parse(source) as JsonValue;
    // SAFETY: the preceding guards establish that value is a CursorConfig.
    return isObject(value) && (value.mcpServers === undefined || isObject(value.mcpServers)) ? value as CursorConfig : undefined;
  } catch { return undefined; }
};
const pretty = (value: CursorConfig, source: string | undefined): string => `${JSON.stringify(value, null, 2)}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: string | undefined, origin: string): boolean => { try { return value !== undefined && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const matches = (value: JsonValue | undefined, surface: ConnectSurfaceV1): boolean => isObject(value)
  && value.type === "http"
  && value.url === surface.toolUrl
  && isObject(value.headers)
  && value.headers.Authorization === bearer;
const owned = (value: JsonValue | undefined): boolean => isObject(value)
  && value.type === "http"
  && isString(value.url)
  && addressOnThisMachine(value.url)
  && isObject(value.headers)
  && value.headers.Authorization === bearer;

/**
 * Cursor CLI has a documented MCP-only surface at ~/.cursor/mcp.json. It has
 * no documented external model-provider route, so this adapter never claims
 * model attachment and only manages one authenticated remote MCP server.
 */
export const createCursorAdapter = (options: CursorAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.CURSOR_HOME ?? join(homedir(), ".cursor");
  const configPath = options.configPath ?? join(home, "mcp.json");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("cursor-agent", searchPath); if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath, supported: false, provedRange: provedWindow(provedFrom, provedBelow) };
    return { agentId, displayName, binaryPath, binaryVersion: version.join("."), configPath, supported: atLeast(version, provedFrom) && !atLeast(version, provedBelow), provedRange: provedWindow(provedFrom, provedBelow) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported || surface.toolUrl === undefined) return undefined;
    const held = parse(source); if (held === undefined) return undefined;
    const servers = held.mcpServers ?? {}; const existing = servers[ownName];
    if (existing !== undefined && !matches(existing, surface)) return undefined;
    const next: CursorConfig = { ...held, mcpServers: { ...servers, [ownName]: { type: "http", url: surface.toolUrl, headers: { Authorization: bearer } } } };
    return { bytes: pretty(next, source), redactedChanges: ["Adds Connect's tools as a tool server named enclavis-connect.", "Leaves Cursor CLI's models as they are. Connect gives it tools only.", "No key or password is written to the file. Cursor CLI gets a short lived pass only when Connect starts it."] };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, removal: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (held === undefined) return undefined;
    const servers = held.mcpServers ?? {}; const server = servers[ownName];
    if (!owned(server)) return undefined;
    if (removal.sourceMatchesManaged === true) return { bytes: removal.restoreBytes, redactedChanges: ["Takes out Connect's tools from Cursor CLI.", "Puts back your Cursor CLI tool settings exactly as they were before Connect attached it."] };
    const nextServers = { ...servers }; delete nextServers[ownName];
    const next: CursorConfig = { ...held, mcpServers: nextServers };
    const bytes = pretty(next, source);
    return { bytes: bytes.trim().length === 0 && !removal.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Connect's tools from Cursor CLI.", "Your own settings stay as they are."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => { const held = parse(source); return held !== undefined && owned(held.mcpServers?.[ownName]); };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => { const held = parse(source); const server = held?.mcpServers?.[ownName]; return owned(server) && isObject(server) && originAt(isString(server.url) ? server.url : undefined, modelOrigin); };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    if (kind === "model") return { ran: false, detail: "Cursor CLI has no documented Connect-owned model-provider surface; model attachment is unsupported" };
    if (request.surface.toolInvocation === undefined) return { ran: false, detail: "Cursor CLI tool canary requires a qualified tool invocation" };
    return await new Promise((resolve) => {
      let done = false; let stdout = ""; let stderr = "";
      const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
      const prompt = `Use the attached Cursor MCP tool named mcp__${ownName}__invoke with exactly this JSON: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe the call. Reply with the single word ok after it returns.`;
      // Cursor's headless runner otherwise rejects the interactive MCP and
      // workspace-trust prompts. These flags apply only to this fixed,
      // disposable canary prompt; a user's normal Cursor launch is unchanged.
      const child = spawn(request.installation.binaryPath, ["-p", "--output-format", "text", "--approve-mcps", "--trust", "--force", prompt], { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dirname(dirname(request.installation.configPath)), TMPDIR: tmpdir(), [connectTokenEnvName]: request.grantToken } });
      child.once("spawn", () => request.started?.());
      const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the harness did not finish in the time allowed" }); }, request.budgetMs); timer.unref();
      child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8").slice(0, 64 * 1024 - stdout.length); });
      child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4_096) stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length); });
      child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: "the harness would not start" }));
      child.on("close", (code) => {
        const detail = canaryError(stderr, request.grantToken);
        finish(code === 0 && stdout.trim().length > 0 ? { ran: true, detail: "the harness returned a model reply" } : { ran: false, detail: `the harness exited without a model reply (code ${String(code ?? -1)})${detail.length === 0 ? "" : `: ${detail}`}` });
      });
    });
  };
  return { agentId, displayName, opensKeychain: true, pane: paneRefusedForEnvironmentPass(agentId), capabilities: { model: false, tools: true }, detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, launchArguments: (_installation, _source, supplied) => supplied, runCanary };
};
