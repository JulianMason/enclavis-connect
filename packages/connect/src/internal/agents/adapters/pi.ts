import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { paneRefusedForEnvironmentPass, connectModelKeys, connectTokenEnvName, namedModel, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type AgentLaunchRuntimeV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, provedWindow, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { modelInputs } from "../model-endpoint-cards.js";
import { readOwnedFile, replaceOwnedFile, whereAndUndo } from "./owned-file.js";
import { prepareAgentLaunchEnvironment } from "../launch-environment.js";

/**
 * Pi's core intentionally has no MCP client.  Its documented extension seam
 * is the only tool route Connect uses: a shipped extension speaks Connect's
 * local MCP surface, not an imagined Pi configuration key or an upstream.
 */
const agentId = "pi";
const displayName = "Pi";
const ownName = "enclavis-connect";
const provedFrom = [0, 80, 0] as const;
const provedBelow = [0, 81, 0] as const;
const bridgePath = (runtime?: AgentLaunchRuntimeV1): string => runtime?.piExtensionPath ?? process.env.ENCLAVIS_CONNECT_PI_EXTENSION ?? join(process.cwd(), "packages", "connect", "src", "runtime", "pi-connect-extension.mjs");

export interface PiAdapterOptions { readonly searchPath?: string; readonly agentDir?: string }

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const parse = (source: string | undefined): Record<string, unknown> | undefined => {
  try {
    const value = source === undefined || source.trim().length === 0 ? {} : JSON.parse(source) as unknown;
    return record(value) ? value : undefined;
  } catch { return undefined; }
};
const pretty = (value: Record<string, unknown>, source: string | undefined): string => `${JSON.stringify(value, null, /\n([ \t]+)"/.exec(source ?? "")?.[1] ?? "  ")}${source?.endsWith("\n") === false ? "" : "\n"}`;
const originAt = (value: unknown, origin: string): boolean => { try { return typeof value === "string" && new URL(value).origin === new URL(origin).origin; } catch { return false; } };
const canaryError = (value: string, grantToken: string): string => value.trim().slice(-4_096)
  .replaceAll(grantToken, "[redacted]")
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:"(?:api[_-]?key|token|authorization)"|(?:api[_-]?key|token|authorization))\s*(?::|=)\s*"?)[^\s"',}]+/gi, "$1[redacted]");

const ownedProviderShape = (value: unknown): readonly string[] | undefined => {
  // Pi normalizes optional provider defaults after it has used a model. Those
  // cosmetic edits must not turn Connect's already-local, explicitly named
  // provider into an unowned fragment that cannot be repaired or removed.
  // Keep the ownership proof on the identity and routing boundary instead:
  // this exact provider name, a loopback Connect `/v1` origin, the Responses
  // protocol, a token-env API-key field, and self-named models, the one
  // Connect starts on first.
  if (!record(value) || value.name !== "Enclavis Connect" || typeof value.baseUrl !== "string" || !addressOnThisMachine(value.baseUrl) || !value.baseUrl.endsWith("/v1") || value.api !== "openai-responses" || typeof value.apiKey !== "string" || !value.apiKey.startsWith("$") || !Array.isArray(value.models) || value.models.length < 1) return undefined;
  const ids = value.models.map((model) => record(model) && typeof model.id === "string" && model.id.length > 0 && model.name === model.id ? model.id : undefined);
  return ids.every((id): id is string => id !== undefined) ? ids : undefined;
};

export const createPiAdapter = (options: PiAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  // This is Pi's public PI_CODING_AGENT_DIR override, not Connect's idea of a
  // config home.  An explicit option only exists for deterministic tests.
  const agentDir = options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const configPath = join(agentDir, "models.json");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("pi", searchPath); if (!binaryPath) return undefined;
    const version = (await ask(binaryPath, ["--version"], 10_000, probeEnvironment())) ?? "";
    const parsed = versionOf(version);
    return { agentId, displayName, binaryPath, binaryVersion: parsed?.join(".") ?? "unknown", configPath, supported: parsed !== undefined && atLeast(parsed, provedFrom) && !atLeast(parsed, provedBelow), provedRange: provedWindow(provedFrom, provedBelow) };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const held = parse(source); if (!held) return undefined;
    const providers = held.providers === undefined ? {} : record(held.providers) ? held.providers : undefined;
    if (!providers || (providers[ownName] !== undefined && ownedProviderShape(providers[ownName])?.join("\n") !== connectModelKeys(surface).join("\n"))) return undefined;
    return {
      bytes: pretty({ ...held, providers: { ...providers, [ownName]: { name: "Enclavis Connect", baseUrl: `${surface.modelOrigin}/v1`, api: "openai-responses", apiKey: `$${connectTokenEnvName}`, authHeader: true, models: connectModelKeys(surface).map((key) => ({ id: key, name: key, reasoning: false, input: modelInputs(key), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384 })) } } }, source),
      redactedChanges: ["Adds Connect as a model provider with every model you have on in Connect. Pick one with /model.", ...(surface.toolUrl === undefined ? [] : ["When Connect starts Pi, it adds Connect's tools. They talk only to Connect on this Mac."]), "No key or password is written to the file. Pi gets a short lived pass when Connect starts it.", whereAndUndo(displayName, installation.configPath)],
    };
  };
  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options_: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const held = parse(source); if (!held || !record(held.providers) || ownedProviderShape(held.providers[ownName]) === undefined) return undefined;
    // Structured JSON deliberately has no Connect marker syntax.  When the
    // bytes are exactly those Connect installed, the durable pre-image is the
    // only way to give comments, key order and whitespace back byte-for-byte.
    // If they are not exact, fall through to the narrow provider-only edit so
    // an owner's later changes are never overwritten with an old pre-image.
    if (options_.sourceMatchesManaged === true) return { bytes: options_.restoreBytes, redactedChanges: ["Takes out Connect's models from Pi.", "Puts back your Pi settings exactly as they were before Connect attached it."] };
    const providers = { ...held.providers }; delete providers[ownName];
    const bytes = pretty({ ...held, providers }, source);
    return { bytes: bytes.trim().length === 0 && !options_.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Connect's models from Pi.", "Your own settings stay as they are."] };
  };
  const holdsOwnFragment = (source: string | undefined): boolean => { const held = parse(source); return held !== undefined && record(held.providers) && ownedProviderShape(held.providers[ownName]) !== undefined; };
  const holdsOwnBody = (source: string | undefined): boolean => holdsOwnFragment(source);
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    const held = parse(source);
    if (!held || !record(held.providers)) return false;
    const modelKey = ownedProviderShape(held.providers[ownName]);
    if (modelKey === undefined || !record(held.providers[ownName])) return false;
    const provider = held.providers[ownName];
    // Pi may tidy optional defaults, so this is checked as routes rather than
    // bytes: the pass is read only by Connect's provider, which sends every
    // model to Connect; no per model address, protocol or header moves one,
    // and no other provider reads the pass.
    return originAt(provider.baseUrl, modelOrigin) && provider.apiKey === `$${connectTokenEnvName}` && provider.headers === undefined && provider.modelOverrides === undefined
      && (provider.models as unknown[]).every((model) => record(model) && model.baseUrl === undefined && model.api === undefined && model.headers === undefined)
      && Object.entries(held.providers).every(([name, other]) => name === ownName || !JSON.stringify(other).includes(connectTokenEnvName));
  };
  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => replaceOwnedFile(installation.configPath, bytes, expected);
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[], runtime?: AgentLaunchRuntimeV1): readonly string[] | undefined => {
    // Pi permits command-line provider selection.  Letting a user argument win
    // would send the held Connect pass to an arbitrary provider, so the only
    // supported route is the managed provider and a model it lists.
    if (supplied.some((value) => value === "--provider" || value.startsWith("--provider="))) return undefined;
    const held = parse(source);
    const listed = (held !== undefined && record(held.providers) ? ownedProviderShape(held.providers[ownName]) : undefined)?.map((key) => `${ownName}/${key}`);
    const named = namedModel(supplied, ["--model"]);
    if (listed === undefined || named === null || (named !== undefined && !listed.includes(named))) return undefined;
    return ["--extension", bridgePath(runtime), ...(named === undefined ? ["--model", listed[0]] : []), ...supplied];
  };
  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    const directory = dirname(request.installation.configPath);
      const environment = prepareAgentLaunchEnvironment({
        adapter,
        request: { installation: request.installation, source: undefined, modelOrigin: request.surface.modelOrigin, grantToken: request.grantToken },
        inherited: process.env,
        piExtensionPath: bridgePath(),
      });
      if (environment === undefined) return { ran: false, stop: "setup_failed", detail: "the harness launch environment was refused" };
      return await new Promise((resolve) => {
        let done = false;
        const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
        const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
          ? `Use the Enclavis Connect tool enclavis_connect_invoke now with exactly this JSON: ${JSON.stringify(toolCanaryArguments(request))}. Do not describe the call. Reply with the single word ok after it returns.`
          : "Reply with the single word ok.";
        // A canary should establish only the route it claims.  Pi's ordinary
        // coding tools and session store make a small local model choose or
        // persist unrelated work before it reaches Connect.  The model check
        // needs no tool; the tool check may use exactly Connect's own invoke
        // bridge.  This is the same ephemeral launch shape a real owner gets
        // for a bounded one-off command, not an alternate integration path.
        const arguments_ = ["--extension", bridgePath(), "--model", `${ownName}/${request.surface.modelKey}`, "--no-session", ...(kind === "tool" ? ["--no-builtin-tools", "--tools", "enclavis_connect_invoke", "--mode", "json"] : ["--no-tools"]), "--print", prompt];
        const child = spawn(request.installation.binaryPath, arguments_, { cwd: directory, stdio: ["ignore", "pipe", "pipe"], env: { ...environment, PI_CODING_AGENT_DIR: dirname(request.installation.configPath) } });
        child.once("spawn", () => request.started?.());
        let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        const appendTail = (current: Buffer<ArrayBufferLike>, chunk: Buffer | string): Buffer<ArrayBufferLike> => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const combined = Buffer.concat([current, bytes]);
          return combined.subarray(Math.max(0, combined.byteLength - 4_096));
        };
        child.stdout.on("data", (chunk: Buffer | string) => { stdout = appendTail(stdout, chunk); });
        child.stderr.on("data", (chunk: Buffer | string) => { stderr = appendTail(stderr, chunk); });
        const failed = (detail: string): CanaryReportV1 => {
          const output = canaryError(stderr.toString("utf8"), request.grantToken);
          return { ran: false, detail: `${detail}${output.length === 0 ? "" : `: ${output}`}` };
        };
        const completed = (): CanaryReportV1 => {
          const output = canaryError(stdout.toString("utf8"), request.grantToken);
          return { ran: true, detail: `the harness ran and finished${output.length === 0 ? "" : `: ${output}`}` };
        };
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish(failed("the harness did not finish in the time allowed")); }, request.budgetMs);
        timer.unref();
        child.on("error", () => finish({ ...failed("the harness would not start"), stop: "harness_wont_start" }));
        child.on("close", (code) => finish(code === 0 ? completed() : failed(`the harness exited with code ${String(code ?? -1)}`)));
      });
  };
  const adapter: AgentAdapter = { agentId, displayName, pane: paneRefusedForEnvironmentPass(agentId), detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment, holdsConnect, holdsConnectAfterCanary: holdsConnect, launchArguments, runCanary };
  return adapter;
};
