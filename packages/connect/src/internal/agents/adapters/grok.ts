import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paneRefusedForEnvironmentPass, connectModelKeys, connectTokenEnvName, namedModel, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalOptionsV1, type ManagedRemovalV1 } from "../agent-adapter.js";
import { atLeast, ask, onPath, probeEnvironment, provedWindow, removeCanaryFolder, versionOf } from "./agent-binary.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile, whereAndUndo } from "./owned-file.js";
import { holdsTomlFragment, stripTomlFragment, tomlString, tomlTables, tomlUrlAtOrigin, tomlUrlOnThisMachine, tomlValueAt, writeTomlFragment } from "./toml-fragment.js";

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

const modelTableKeys = ["model", "base_url", "name", "env_key", "api_backend"] as const;
// Grok selects a custom model by its table name. Connect's pick keeps the
// plain name; every other model on in Connect gets a table of its own beside
// it, named so `-m` and the picker can reach it. A model whose name has to
// change to fit carries a short hash of its own name. Wherever two models
// would still share a table, every model in that clash takes a longer hash,
// then the whole one, until each has its own. The names depend only on which
// models are on, never on their order. A model named twice is one model and
// gets one table.
const plainTable = (key: string): string => `${modelTable}-${key.replace(/[^A-Za-z0-9_-]/g, "-")}`;
const HASH_LENGTHS = [8, 16, 64] as const;
const tableAt = (key: string, level: number): string => level === 0 ? plainTable(key) : `${plainTable(key)}-${createHash("sha256").update(key).digest("hex").slice(0, HASH_LENGTHS[level - 1])}`;
const modelTablesFor = (named: readonly string[]): ReadonlyMap<string, string> => {
  const keys = [...new Set(named)];
  const level = new Map(keys.slice(1).map((key) => [key, plainTable(key) === `${modelTable}-${key}` ? 0 : 1]));
  // Each pass lengthens at least one name or stops, and no name grows past
  // the whole hash, so this ends.
  for (let grew = true; grew;) {
    grew = false;
    const holders = new Map<string, string[]>();
    for (const [key, at] of level) holders.set(tableAt(key, at), [...holders.get(tableAt(key, at)) ?? [], key]);
    for (const clash of holders.values()) {
      if (clash.length < 2) continue;
      for (const key of clash) if (level.get(key)! < HASH_LENGTHS.length) { level.set(key, level.get(key)! + 1); grew = true; }
    }
  }
  return new Map(keys.map((key, at) => [key, at === 0 ? modelTable : tableAt(key, level.get(key)!)]));
};
/** A model table exactly as Connect writes one, under the name Connect gives that model. */
const connectTable = (name: string, table: Readonly<Record<string, unknown>>): boolean => typeof table.model === "string"
  && Object.keys(table).sort().join() === [...modelTableKeys].sort().join() && table.name === table.model && table.env_key === connectTokenEnvName && table.api_backend === "chat_completions"
  && addressOnThisMachine(table.base_url) && String(table.base_url).endsWith("/v1") && (name === modelTable || Array.from({ length: HASH_LENGTHS.length + 1 }, (_, level) => tableAt(String(table.model), level)).includes(name));
const modelTablesIn = (source: string | undefined): readonly string[] => source === undefined ? [] : [...tomlTables(source)].filter(([name, table]) => connectTable(name, table)).map(([name]) => name);
/** Connect's tables: the ones it is about to write and those it wrote already in the file. */
const oursIn = (source: string | undefined, written: readonly string[] = []) => ({
  keys: [] as const,
  tables: [
    ...[...new Set([modelTable, ...written, ...modelTablesIn(source)])].map((name) => ({ name, keys: modelTableKeys })),
    { name: mcpTable, keys: ["url", "headers", "tool_timeout_sec"] },
  ],
});

// Grok Build 1.0.5 creates this one agent-owned default when it first starts
// from a fresh config. It is not Connect's setting, even when Grok places it
// just before Connect's closing marker. Accept it only in this exact shape,
// and put it back outside Connect's block on detach.
const grokMarketplaceDefault = "default_skills_installs_purged";
const canaryOwnedIn = (source: string | undefined) => {
  const ours = oursIn(source);
  return { ...ours, tables: [...ours.tables, { name: "marketplace", keys: [grokMarketplaceDefault] }] };
};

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
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath, supported: false, provedRange: provedWindow(provedFrom, provedBelow) };
    return { agentId, displayName, binaryPath, binaryVersion: version.join("."), configPath, supported: atLeast(version, provedFrom) && !atLeast(version, provedBelow), provedRange: provedWindow(provedFrom, provedBelow) };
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
    const models = new Map<string, string>();
    for (const [key, name] of modelTablesFor(connectModelKeys(surface))) { const value = tomlString(key); if (!models.has(name) && value !== undefined) models.set(name, value); }
    const tables = [
      ...[...models].flatMap(([name, value], at) => [
        ...(at === 0 ? [] : [""]),
        `[${name}]`,
        `model = ${value}`,
        `base_url = ${baseUrl}`,
        `name = ${value}`,
        `env_key = ${envKey}`,
        `api_backend = "chat_completions"`,
      ]),
      ...(toolUrl === undefined ? [] : [
        "",
        `[${mcpTable}]`,
        `url = ${toolUrl}`,
        `headers = { Authorization = "Bearer \${${surface.tokenEnvName}}" }`,
        "tool_timeout_sec = 6000",
      ]),
    ];
    const bytes = writeTomlFragment(source, { preamble: [], tables, ownedTables: oursIn(source, [...models.keys()]).tables, ownedKeys: [] });
    if (bytes === undefined) return undefined;
    return {
      bytes,
      redactedChanges: [
        "Adds every model you have on in Connect to Grok Build. Pick one with /model.",
        ...(surface.toolUrl === undefined ? ["Adds no tools. You can add them later."] : ["Adds Connect's tools as a tool server named enclavis-connect."]),
        "No key or password is written to the file. Grok Build gets a short lived pass when it starts.",
        whereAndUndo(displayName, installation.configPath),
      ],
    };
  };

  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, removal: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const stripped = stripTomlFragment(source, canaryOwnedIn(source));
    if (stripped === undefined) return undefined;
    const retainedMarketplace = marketplaceBlock(stripped);
    const addedByGrok = retainedMarketplace === undefined ? marketplaceBlock(source) : undefined;
    const bytes = addedByGrok === undefined ? stripped : `${stripped}${stripped.length === 0 || stripped.endsWith("\n") ? "" : "\n"}${addedByGrok}`;
    return { bytes: bytes.trim().length === 0 && !removal.fileExistedBefore ? undefined : bytes, redactedChanges: ["Takes out Connect's models and tools from Grok Build.", "Your own settings stay as they are."] };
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
  // Grok's first start adds its marketplace default to the file Connect just
  // wrote, inside Connect's block. That one insertion is the only change taken
  // as Grok's own; the bytes after it are then the ones on record.
  const acceptCanaryRewrite = (applied: string | undefined, after: string | undefined, restore: string | undefined): { readonly restore: string | undefined } | undefined => {
    const found = after === undefined || marketplaceBlock(applied) !== undefined ? null : /\n?\[marketplace\]\ndefault_skills_installs_purged = true\n/.exec(after);
    if (found === null || after === undefined) return undefined;
    const without = (keep: number): string => after.slice(0, found.index + keep) + after.slice(found.index + found[0].length);
    return without(0) === applied || (found[0].startsWith("\n") && without(1) === applied) ? { restore } : undefined;
  };
  const launchArguments = (_installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    // The process holds a Connect pass, so a model named here has to be one of Connect's.
    if (source === undefined || tomlValueAt(source, `${modelTable}.model`) === undefined) return undefined;
    const listed = modelTablesIn(source).map((name) => name.slice("model.".length));
    const named = namedModel(supplied, ["--model", "-m"]);
    if (named === null || (named !== undefined && !listed.includes(named))) return undefined;
    const owner = listed.find((name) => tomlValueAt(source, "models.default") === tomlString(name));
    return named === undefined ? [...supplied, "-m", owner ?? ownName] : supplied;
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
        child.once("spawn", () => request.started?.());
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the harness did not finish in the time allowed" }); }, request.budgetMs);
        timer.unref();
        child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: "the harness would not start" }));
        child.on("close", (code) => finish(code === 0 ? { ran: true, detail: "the harness ran and finished" } : { ran: false, detail: `the harness exited with code ${String(code ?? -1)}` }));
      });
    } finally { await removeCanaryFolder(workDir); }
  };

  return { agentId, displayName, pane: paneRefusedForEnvironmentPass(agentId), detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment: async (installation, bytes, expected) => replaceOwnedFile(installation.configPath, bytes, expected), holdsConnect, acceptCanaryRewrite, launchArguments, runCanary };
};
