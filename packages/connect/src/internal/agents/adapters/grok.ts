import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectTokenEnvName, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, versionOf } from "./agent-binary.js";
import { readOwnedFile, replaceOwnedFile } from "./owned-file.js";
import { holdsTomlFragment, stripTomlFragment, tomlString, tomlUrlAtOrigin, tomlUrlOnThisMachine, tomlValueAt, writeTomlFragment } from "./toml-fragment.js";

const agentId = "grok-build";
const displayName = "Grok Build";
const ownName = "enclavis-connect";
// The shipped 1.x CLI retains the documented config.toml custom-model and
// MCP contracts. Pre-1.0 releases were early access and remain unsupported.
const provedFrom = [1, 0, 0] as const;
const provedBelow = [2, 0, 0] as const;
const modelTable = `model.${ownName}`;
const mcpTable = `mcp_servers.${ownName}`;

export interface GrokAdapterOptions { readonly searchPath?: string; readonly home?: string; readonly configPath?: string }

const ours = {
  keys: [] as const,
  tables: [
    { name: modelTable, keys: ["model", "base_url", "name", "env_key", "api_backend"] },
    { name: mcpTable, keys: ["url", "headers", "tool_timeout_sec"] },
  ],
} as const;

// Grok Build 1.0.5 creates this one agent-owned default when it first starts
// from a fresh config. It is not Connect's setting, even when Grok places it
// just before Connect's closing marker. Accept it only in this exact shape,
// and put it back outside Connect's block on detach.
const grokMarketplaceDefault = "default_skills_installs_purged";
const canaryOwned = {
  ...ours,
  tables: [...ours.tables, { name: "marketplace", keys: [grokMarketplaceDefault] }],
} as const;

const marketplaceBlock = (source: string | undefined): string | undefined => {
  if (source === undefined) return undefined;
  const match = /\[marketplace\]\n(default_skills_installs_purged\s*=\s*true\n?)/.exec(source);
  return match === null ? undefined : `[marketplace]\n${match[1]}`;
};

/**
 * Grok Build's documented user config is TOML at `$GROK_HOME/config.toml`.
 * Connect uses the custom-model and remote-MCP tables from that contract and
 * keeps selection on the launch command, so a copied config cannot spend a
 * short-lived Connect pass by itself.
 */
export const createGrokAdapter = (options: GrokAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.GROK_HOME ?? join(homedir(), ".grok");
  const configPath = options.configPath ?? join(home, "config.toml");

  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("grok", searchPath);
    if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath, supported: false };
    return { agentId, displayName, binaryPath, binaryVersion: version.join("."), configPath, supported: atLeast(version, provedFrom) && !atLeast(version, provedBelow) };
  };

  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);

  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const model = tomlString(surface.modelKey);
    const baseUrl = tomlString(`${surface.modelOrigin}/v1`);
    const envKey = tomlString(surface.tokenEnvName);
    if (model === undefined || baseUrl === undefined || envKey === undefined) return undefined;
    const toolUrl = surface.toolUrl === undefined ? undefined : tomlString(surface.toolUrl);
    if (surface.toolUrl !== undefined && toolUrl === undefined) return undefined;
    const tables = [
      `[${modelTable}]`,
      `model = ${model}`,
      `base_url = ${baseUrl}`,
      `name = ${model}`,
      `env_key = ${envKey}`,
      `api_backend = "chat_completions"`,
      ...(toolUrl === undefined ? [] : [
        "",
        `[${mcpTable}]`,
        `url = ${toolUrl}`,
        `headers = { Authorization = "Bearer \${${surface.tokenEnvName}}" }`,
        "tool_timeout_sec = 6000",
      ]),
    ];
    const bytes = writeTomlFragment(source, { preamble: [], tables, ownedTables: ours.tables, ownedKeys: ours.keys });
    if (bytes === undefined) return undefined;
    return {
      bytes,
      redactedChanges: [
        "Adds a Grok Build custom model named enclavis-connect, pointed at Connect on this machine.",
        ...(surface.toolUrl === undefined ? ["Leaves tools unconfigured until you explicitly add them."] : ["Adds one authenticated local MCP server called enclavis-connect."]),
        "Holds no upstream key; Grok reads the short-lived Connect pass from its launch environment.",
      ],
    };
  };

  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, removal: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const stripped = stripTomlFragment(source, canaryOwned);
    if (stripped === undefined) return undefined;
    const retainedMarketplace = marketplaceBlock(stripped);
    const addedByGrok = retainedMarketplace === undefined ? marketplaceBlock(source) : undefined;
    const bytes = addedByGrok === undefined ? stripped : `${stripped}${stripped.length === 0 || stripped.endsWith("\n") ? "" : "\n"}${addedByGrok}`;
    return { bytes: bytes.trim().length === 0 && !removal.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Grok Build's enclavis-connect model and MCP server."] };
  };

  const holdsOwnFragment = (source: string | undefined): boolean => holdsTomlFragment(source);
  const holdsOwnBody = (source: string | undefined): boolean => source !== undefined
    && (tomlUrlOnThisMachine(tomlValueAt(source, `${modelTable}.base_url`)) || tomlUrlOnThisMachine(tomlValueAt(source, `${mcpTable}.url`)));
  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    if (source === undefined || !holdsTomlFragment(source)) return false;
    const model = tomlValueAt(source, `${modelTable}.model`);
    const baseUrl = tomlValueAt(source, `${modelTable}.base_url`);
    const envKey = tomlValueAt(source, `${modelTable}.env_key`);
    const toolUrl = tomlValueAt(source, `${mcpTable}.url`);
    const headers = tomlValueAt(source, `${mcpTable}.headers`);
    return model !== undefined && baseUrl !== undefined && envKey === tomlString(connectTokenEnvName)
      && tomlUrlAtOrigin(baseUrl, `${modelOrigin}/v1`)
      && (toolUrl === undefined || (tomlUrlAtOrigin(toolUrl, modelOrigin) && headers?.includes(`\${${connectTokenEnvName}}`) === true));
  };
  const holdsConnectAfterCanary = (source: string | undefined, modelOrigin: string): boolean => {
    const marketplace = source === undefined ? undefined : tomlValueAt(source, `marketplace.${grokMarketplaceDefault}`);
    return holdsConnect(source, modelOrigin)
      && stripTomlFragment(source, canaryOwned) !== undefined
      && (marketplace === undefined || marketplace === "true");
  };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    if (supplied.some((value) => value === "--model" || value.startsWith("--model=") || value === "-m")) return undefined;
    const model = source === undefined ? undefined : tomlValueAt(source, `${modelTable}.model`);
    return model === undefined ? undefined : [...supplied, "-m", ownName];
  };

  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    const workDir = mkdtempSync(join(tmpdir(), "enclavis-connect-grok-"));
    try {
      return await new Promise((resolve) => {
        let done = false;
        const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
        const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
          ? `Use the attached Grok MCP tool named ${ownName}__invoke with exactly this JSON: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe the call. After it returns, reply with the single word ok.`
          : "Reply with the single word ok.";
        const child = spawn(request.installation.binaryPath, ["--no-auto-update", "-p", prompt, "--output-format", "json", "-m", ownName, ...(kind === "tool" ? ["--always-approve"] : [])], {
          cwd: workDir,
          stdio: ["ignore", "ignore", "ignore"],
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir(), GROK_HOME: dirname(request.installation.configPath), [connectTokenEnvName]: request.grantToken },
        });
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the agent did not finish in the time allowed" }); }, request.budgetMs);
        timer.unref();
        child.on("error", () => finish({ ran: false, detail: "the agent would not start" }));
        child.on("close", (code) => finish(code === 0 ? { ran: true, detail: "the agent ran and finished" } : { ran: false, detail: `the agent exited with code ${String(code ?? -1)}` }));
      });
    } finally { rmSync(workDir, { recursive: true, force: true }); }
  };

  return { agentId, displayName, detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, holdsConnectAfterCanary, launchArguments, runCanary };
};
