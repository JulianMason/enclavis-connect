import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { requireUsableKeychain } from "../../credentials/keychain-state.js";
import { connectTokenEnvName, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type ConnectLeftoversV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalV1, type ManagedRemovalOptionsV1, type SettingsClashV1 } from "../agent-adapter.js";
import { ask, atLeast, onPath, probeEnvironment, provedWindow, removeCanaryFolder, versionOf } from "./agent-binary.js";
import { jsonMemberLines } from "./json-lines.js";
import { addressOnThisMachine } from "./local-address.js";
import { readOwnedFile, replaceOwnedFile, whereAndUndo } from "./owned-file.js";
import { packagedHelperCommand, shellArg } from "../attachment-credentials.js";
import { claudeHooks, claudeWithoutHooks, ownToolsStep } from "../harness-hook-carriers.js";
import { controlSocketPath } from "../../control/control-client.js";
import { connectDataRuntimeRoot } from "../../lifecycle/data-directory.js";
import { connectEnvironment } from "../../lifecycle/connect-environment.js";
import { toolsRoot } from "../../../catalogue/tools-folder.js";

/**
 * What Connect knows about the Claude Code command line agent.
 *
 * Claude Code reads two files, and it reads them differently. Its settings file
 * is a plain JSON file the owner writes by hand, so Connect edits it the way it
 * edits Codex's: whole bytes, compared before and after, with everything of the
 * owner's left where it was. Its tool servers live in a second file that Claude
 * Code rewrites for itself, adding a machine identifier and migration flags as
 * it goes, so Connect does not edit that file at all. It drives the official
 * `claude mcp` commands instead and reads back what they wrote.
 *
 * Claude Code runs a Connect-owned command to fetch its generation-bound
 * credential. No credential is written to either configuration file.
 *
 * Everything here is format and version knowledge. Nothing here decides whether
 * an attachment happened.
 */
const agentId = "claude-code";
const displayName = "Claude Code";
/** The name Connect gives its own tool server inside Claude Code's own file. */
const ownName = "enclavis-connect";
/**
 * The one key that says these lines are Connect's.
 *
 * A JSON file has nowhere to write a comment, so ownership is a value rather
 * than a marked block. Detach takes out the keys named below and no others, and
 * only when this key is there to say they are Connect's to take.
 */
const markerName = "ENCLAVIS_CONNECT_ATTACHED";
/** Makes a missing MCP file an explicit model-first configuration, rather
 * than mistaking a damaged full attachment for a successful one. */
const toolModeName = "ENCLAVIS_CONNECT_TOOL_MODE";
/** Claude Code's documented opt-out for its local model-name allowlist. */
const unknownModelWindowName = "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT";
/** Claude Code requires this explicit safe context window with the 1M switch enabled. */
const autoCompactWindowName = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
/** A model name Claude Code recognises before it reaches Connect's gateway. */
const localModelAlias = "claude-sonnet-4-6";
/** What Claude Code runs to fetch its pass. It reads the environment and nothing else. */
const helperCommand = packagedHelperCommand();
const attachmentCredentialLeaf = { schema: "AttachmentCredentialLeafV1" as const, mode: "auth_command" as const, command: helperCommand ?? "", args: ["credential-helper", "--agent", agentId] as const, refreshBehavior: "per_request" as const, removal: "revoke_store_entry" as const };
/** What Connect writes as the tool server's credential. Claude Code fills it in as it calls. */
/** The keys Connect writes, named rather than matched. */
const ourEnvNames = ["ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", markerName, toolModeName, unknownModelWindowName, autoCompactWindowName] as const;
/**
 * Settings that would send the owner's own credential to Connect, or send Claude
 * Code somewhere else.
 *
 * Connect refuses rather than writing over any of these. An owner who set one
 * meant it, and a setting quietly replaced is worse than an attachment that did
 * not happen.
 */
const clashingEnvNames = [...ourEnvNames, "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;
/**
 * The two window settings Connect writes, with the only values it writes.
 *
 * An owner may already run Claude Code with exactly these. That is no clash:
 * Connect writes the same words, and detach leaves the owner's own line.
 */
const fixedEnv: Readonly<Record<string, string>> = { [unknownModelWindowName]: "1", [autoCompactWindowName]: "200000" };
const clashes = (env: Record<string, unknown>, name: string): boolean => env[name] !== undefined && env[name] !== fixedEnv[name];
/**
 * The model settings attach writes, for one run whose --restricted skips the
 * owner's settings file. --settings still applies. The values come from
 * Connect's own state, and the helper's arguments name no secret.
 */
export const claudeConnectSettings = (modelOrigin: string, helper: readonly string[]): { readonly apiKeyHelper: string; readonly env: Readonly<Record<string, string>> } => ({ apiKeyHelper: helper.map(shellArg).join(" "), env: { ANTHROPIC_BASE_URL: modelOrigin, ANTHROPIC_MODEL: localModelAlias, ...fixedEnv } });
/** Connect's tool server alone for one run: every server the owner configured is skipped. */
export const claudeConnectTools = (toolUrl: string | undefined, helper: readonly string[]): readonly string[] => ["--strict-mcp-config", ...(toolUrl === undefined || helper.length === 0 ? [] : ["--mcp-config", JSON.stringify({ mcpServers: { [ownName]: { type: "http", url: toolUrl, headersHelper: [...helper, "--format", "http-headers"].map(shellArg).join(" ") } } })])];
/** Claude Code's permission rule for every tool of Connect's server. */
const toolRule = `mcp__${ownName}`;
/** The tools folder Connect writes for each harness is outside any project, so Claude Code reads it without asking. */
const folderRule = (): string => `Read(/${toolsRoot()}/**)`;
/**
 * A prior local CLIProxyAPI route is the one migration Connect can recognise
 * precisely.  Its complete settings are retained as the attachment's restore
 * bytes, so detaching returns the owner's prior route exactly.
 */
const proxyHelperPrefix = `/bin/sh -c 'grep -A1 "^api-keys:" `;
const proxyHelperSuffix = ` | tail -1 | sed -E "s/.*\\"([^\\"]*)\\".*/\\1/"'`;
const isLocalCliProxyRoute = (settings: Record<string, unknown>, env: Record<string, unknown>): boolean => {
  const helper = settings.apiKeyHelper;
  return typeof helper === "string"
    && helper.startsWith(proxyHelperPrefix)
    && /^\/[^']+\/\.config\/cli-proxy-api\/config\.yaml$/.test(helper.slice(proxyHelperPrefix.length, -proxyHelperSuffix.length))
    && helper.endsWith(proxyHelperSuffix)
    && (env.ANTHROPIC_BASE_URL === undefined || env.ANTHROPIC_BASE_URL === "http://127.0.0.1:8317");
};
/** The first version this was proved against by running the real binary. */
const provedFrom = [2, 1, 235] as const;
/** Past this, the file format is not one Connect has run. */
const provedBelow = [3, 0, 0] as const;

export interface ClaudeAdapterOptions {
  /** Where the binary is looked for. The owner's own PATH by default. */
  readonly searchPath?: string;
  /** The Claude Code home. `CLAUDE_CONFIG_DIR` by default, then the owner's `~/.claude`. */
  readonly home?: string;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const parsed = (text: string | undefined): unknown => { try { return text === undefined ? undefined : JSON.parse(text); } catch { return undefined; } };
const objectAt = (holder: Record<string, unknown>, name: string): Record<string, unknown> | undefined => {
  const found = holder[name];
  return found === undefined ? {} : record(found) ? found : undefined;
};
/** Connect's exact words for one sidecar and generation, at this daemon's socket. */
const helperWords = (path: string, generation: number, format?: "http-headers"): string =>
  [path, ...attachmentCredentialLeaf.args, "--generation", String(generation), "--socket", controlSocketPath(), ...(format === undefined ? [] : ["--format", format])].map(shellArg).join(" ");
/** A release version as it names its own runtime directory. */
const releaseVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$/;
/**
 * Which Connect sidecar a helper command names, when it is exactly Connect's.
 *
 * The current helper is the stable link. A file written before that link
 * existed names its own version's sidecar, and only the exact canonical layout
 * under Connect's runtime root counts. Anything else, however it ends, is not
 * Connect's words: the whole command must be rebuilt byte for byte.
 */
const helperIn = (value: string, format?: "http-headers"): { readonly path: string; readonly generation: number } | undefined => {
  if (helperCommand === undefined) return undefined;
  const generation = new RegExp(` credential-helper --agent ${agentId} --generation ([1-9][0-9]{0,8}) --socket `).exec(value)?.[1];
  const head = value.slice(0, value.indexOf(" credential-helper "));
  const version = /\/([^/]+)\/connectd-macos-arm64'?$/.exec(head)?.[1];
  const path = head === shellArg(helperCommand) ? helperCommand : version !== undefined && releaseVersion.test(version) ? join(connectDataRuntimeRoot(), version, "connectd-macos-arm64") : undefined;
  return generation !== undefined && path !== undefined && value === helperWords(path, Number(generation), format) ? { path, generation: Number(generation) } : undefined;
};
const isConnectHelper = (value: unknown, format?: "http-headers"): value is string => typeof value === "string" && helperIn(value, format) !== undefined;
const isConnectHeadersHelper = (value: unknown): value is string => isConnectHelper(value, "http-headers");
/**
 * Whether a tool server under Connect's name is shaped like one Connect wrote.
 * Shape alone only says so to the owner; it never makes the entry Connect's.
 */
const ourToolShape = (entry: Record<string, unknown>): boolean =>
  entry.type === "http" && typeof entry.url === "string" && isConnectHeadersHelper(entry.headersHelper);

const atOrigin = (value: unknown, origin: string): boolean => {
  if (typeof value !== "string") return false;
  try { return new URL(value).origin === new URL(origin).origin; } catch { return false; }
};

/**
 * Both halves of what Claude Code reads, as one set of bytes.
 *
 * The transition works on one source per agent so it can compare what it wrote
 * against what is there. Claude Code's settings arrive whole, because Connect
 * writes that file. Only Connect's own tool server arrives from the second
 * file, because Claude Code rewrites the rest of it whenever it runs, and
 * carrying that churn here would report a conflict every time.
 */
interface ClaudeSourceV1 {
  readonly settings: string | undefined;
  readonly tools: Record<string, unknown> | undefined;
}

const sourceBytes = (source: ClaudeSourceV1): string => JSON.stringify({ settings: source.settings ?? null, tools: source.tools ?? null });
const sourceFrom = (bytes: string | undefined): ClaudeSourceV1 => {
  const held = parsed(bytes);
  if (!record(held)) return { settings: undefined, tools: undefined };
  return {
    settings: typeof held.settings === "string" ? held.settings : undefined,
    tools: record(held.tools) ? held.tools : undefined,
  };
};

/**
 * Whether the pass command and tool server here are Connect's to replace or
 * take out.
 *
 * The name and the command are Connect's by convention, not by right. An owner
 * may already keep their own under them, and Connect writing over those would
 * leave them with neither once they detach. So they are Connect's only for an
 * attachment on record, and only when every part Connect wrote for it agrees:
 * the mark, both commands naming the current helper, that generation and this
 * daemon's socket, and a tool server at the exact address the settings send
 * Claude Code to. Anything else is a collision.
 */
const ownsAttachment = (source: string | undefined, generation: number | undefined): boolean => {
  const { settings, tools } = sourceFrom(source);
  const held = parsed(settings);
  if (generation === undefined || helperCommand === undefined || !record(held)) return false;
  const env = objectAt(held, "env");
  if (env?.[markerName] !== "1" || held.apiKeyHelper !== helperWords(helperCommand, generation)) return false;
  return tools === undefined || (env[toolModeName] === "mcp" && Object.keys(tools).length === 3 && tools.type === "http"
    && tools.url === `${String(env.ANTHROPIC_BASE_URL)}/mcp` && tools.headersHelper === helperWords(helperCommand, generation, "http-headers"));
};

/** The owner's own spacing, so a file Connect writes back still looks like theirs. */
const indentOf = (source: string | undefined): string => /\n([ \t]+)"/.exec(source ?? "")?.[1] ?? "  ";
const settingsBytes = (value: Record<string, unknown>, source: string | undefined): string =>
  `${JSON.stringify(value, null, indentOf(source))}${source === undefined || source.endsWith("\n") ? "\n" : ""}`;

/**
 * Settings with Connect's own lines taken out.
 *
 * `prior` is what the owner had before Connect wrote here. A line of theirs
 * that Connect wrote the same words over is still theirs, and stays.
 */
const withoutConnect = (held: Record<string, unknown>, prior: unknown): Record<string, unknown> => {
  const priorEnv = record(prior) ? objectAt(prior, "env") ?? {} : {};
  const priorPermissions = record(prior) ? objectAt(prior, "permissions") : undefined;
  const priorAllow = Array.isArray(priorPermissions?.allow) ? priorPermissions.allow : undefined;
  const env = objectAt(held, "env") ?? {};
  const keptEnv = Object.fromEntries(Object.entries(env).filter(([name, value]) => !ourEnvNames.some((ours) => ours === name) || (fixedEnv[name] !== undefined && priorEnv[name] === value)));
  const kept: Record<string, unknown> = { ...held };
  delete kept.apiKeyHelper;
  if (Object.keys(keptEnv).length === 0) delete kept.env; else kept.env = keptEnv;
  const permissions = objectAt(held, "permissions");
  const ours = [toolRule, folderRule()].filter((rule) => !priorAllow?.includes(rule));
  if (permissions !== undefined && Array.isArray(permissions.allow) && ours.length > 0) {
    const keptPermissions: Record<string, unknown> = { ...permissions, allow: permissions.allow.filter((rule) => !ours.includes(rule)) };
    if ((keptPermissions.allow as unknown[]).length === 0 && priorAllow === undefined) delete keptPermissions.allow;
    if (Object.keys(keptPermissions).length === 0 && !(record(prior) && "permissions" in prior)) delete kept.permissions; else kept.permissions = keptPermissions;
  }
  claudeWithoutHooks(kept);
  return kept;
};

export const createClaudeAdapter = (options: ClaudeAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const configPath = join(home, "settings.json");
  /** Where Claude Code keeps its own tool servers. Read here, never written here. */
  const toolsPathIn = (installation: AgentInstallationV1): string => {
    const configDir = dirname(installation.configPath);
    return join(basename(configDir) === ".claude" ? dirname(configDir) : configDir, ".claude.json");
  };
  const ourToolEntry = (installation: AgentInstallationV1): Record<string, unknown> | undefined => {
    const held = parsed(readOwnedFile(toolsPathIn(installation)));
    if (!record(held)) return undefined;
    const servers = held.mcpServers;
    if (!record(servers)) return undefined;
    const ours = servers[ownName];
    return record(ours) ? ours : undefined;
  };

  /**
   * The pass, and nothing else the daemon happens to be holding.
   *
   * A child started here gets a plain environment rather than the daemon's own.
   * `CLAUDE_CONFIG_DIR` points at the exact files Connect changed, so what runs
   * proves those and not whichever ones the environment would otherwise choose.
   */
  const plainEnvironment = (installation: AgentInstallationV1, token?: string): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    // A canary is not the owner's interactive Claude session.  Keeping HOME
    // beside the exact configuration we prepared prevents global plugins,
    // project memories, and credentials from changing the proof's request.
    // The pass below is the only authority this one short-lived process gets.
    HOME: dirname(installation.configPath),
    TMPDIR: tmpdir(),
    CLAUDE_CONFIG_DIR: dirname(installation.configPath),
    // `apiKeyHelper` starts Connect's CLI as a child.  The service may be
    // running in an explicitly selected data directory (as it is for an
    // isolated test launch), while HOME above deliberately points at Claude's
    // disposable configuration.  Carry only Connect's control coordinates so
    // the helper asks the daemon that issued this short-lived pass rather than
    // deriving a second default location from the isolated HOME.
    ...(connectEnvironment.dataDirectory() === undefined ? {} : { ENCLAVIS_CONNECT_DATA_DIR: connectEnvironment.dataDirectory() }),
    ...(process.env.ENCLAVIS_CONNECT_SOCKET === undefined ? {} : { ENCLAVIS_CONNECT_SOCKET: process.env.ENCLAVIS_CONNECT_SOCKET }),
    ...(token === undefined ? {} : { [connectTokenEnvName]: token }),
  });
  const mcpCliEnvironment = (installation: AgentInstallationV1): NodeJS.ProcessEnv => {
    const environment = plainEnvironment(installation);
    delete environment.CLAUDE_CONFIG_DIR;
    return { ...environment, HOME: dirname(dirname(installation.configPath)) };
  };

  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("claude", searchPath);
    if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    // A version that cannot be read is still an installed agent. The owner is
    // shown it, and Connect does not edit its files.
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath, supported: false, provedRange: provedWindow(provedFrom, provedBelow) };
    return {
      agentId,
      displayName,
      binaryPath,
      binaryVersion: version.join("."),
      configPath,
      supported: atLeast(version, provedFrom) && !atLeast(version, provedBelow),
      provedRange: provedWindow(provedFrom, provedBelow),
    };
  };

  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => {
    const settings = readOwnedFile(installation.configPath);
    const tools = ourToolEntry(installation);
    if (settings === undefined && tools === undefined) return undefined;
    return sourceBytes({ settings, tools });
  };

  /** The owner's settings as Connect may write over them, or the first one it may not. */
  const ownerSettings = (installation: AgentInstallationV1, source: string | undefined, generation: number | undefined) => {
    const file = installation.configPath;
    const clash = (key?: string, at = file): { readonly clash: SettingsClashV1 } => ({ clash: key === undefined ? { file: at } : { file: at, key } });
    const settings = sourceFrom(source).settings;
    const held = settings === undefined ? {} : parsed(settings);
    // A settings file Connect cannot read whole is one it will not write. A
    // comment or a trailing comma is the owner's, and rewriting the file would
    // throw it away.
    if (!record(held)) return clash();
    const env = objectAt(held, "env");
    if (env === undefined) return clash("env");
    const marked = env[markerName] === "1";
    const proxyRoute = !marked && isLocalCliProxyRoute(held, env);
    // A pass command or tool server of the owner's already stands here, or a
    // mark no attachment on record can vouch for. Connect will not take it out
    // to stand there itself.
    const owned = ownsAttachment(source, generation);
    if (!owned && marked) return clash(`env.${markerName}`);
    if (!owned && sourceFrom(source).tools !== undefined) return clash(`mcpServers.${ownName}`, toolsPathIn(installation));
    if (!owned && held.apiKeyHelper !== undefined && !proxyRoute) return clash("apiKeyHelper");
    const clashing = marked || proxyRoute ? undefined : clashingEnvNames.find((name) => clashes(env, name));
    if (clashing !== undefined) return clash(`env.${clashing}`);
    // Connect asks the owner itself before a tool runs when a call needs it,
    // so Claude Code asking again is a second question about the same call.
    const permissions = objectAt(held, "permissions");
    if (permissions === undefined) return clash("permissions");
    const allow: unknown = permissions.allow ?? [];
    if (!Array.isArray(allow)) return clash("permissions.allow");
    return { clash: undefined, settings, held, env, proxyRoute, permissions, allow };
  };

  const settingsClash = (installation: AgentInstallationV1, source: string | undefined, generation?: number): SettingsClashV1 | undefined => ownerSettings(installation, source, generation).clash;

  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1, generation?: number): ManagedFragmentV1 | undefined => {
    if (!installation.supported || helperCommand === undefined || surface.credentialLeaf?.command === undefined) return undefined;
    const owner = ownerSettings(installation, source, generation);
    if (owner.clash !== undefined) return undefined;
    const { settings, held, env, proxyRoute, permissions, allow } = owner;
    const adding = surface.toolUrl === undefined ? [] : [toolRule, folderRule()].filter((rule) => !allow.includes(rule));
    // Claude Code sends the model its own settings name, and with none its own
    // default, which Connect does not serve. So it must name one. The owner's
    // own model line is kept and used when Connect serves it. Otherwise the
    // environment names Connect's default, which outranks that line without
    // editing it; `/model` and `--model` still pick any model Connect has.
    const servesOwnerModel = typeof held.model === "string" && (surface.modelKeys ?? [surface.modelKey]).includes(held.model);
    const { ANTHROPIC_MODEL: _priorModel, ...keptEnv } = env;
    const value = {
      ...held,
      apiKeyHelper: [surface.credentialLeaf.command, ...(surface.credentialLeaf.args ?? [])].map(shellArg).join(" "),
      env: { ...keptEnv, ANTHROPIC_BASE_URL: surface.modelOrigin, ...(servesOwnerModel ? {} : { ANTHROPIC_MODEL: localModelAlias }), [markerName]: "1", [toolModeName]: surface.toolUrl === undefined ? "none" : "mcp", ...fixedEnv },
      ...(adding.length > 0 ? { permissions: { ...permissions, allow: [...allow, ...adding] } } : {}),
      ...claudeHooks(held),
    };
    return {
      bytes: sourceBytes({
        settings: settingsBytes(value, settings),
        tools: surface.toolUrl === undefined ? undefined : { type: "http", url: surface.toolUrl, headersHelper: [surface.credentialLeaf?.command ?? "", ...(surface.credentialLeaf?.args ?? [])].map(shellArg).join(" ") + " --format http-headers" },
      }),
      // Connect's own changes, in the owner's language. No value of theirs is
      // repeated back here, because this text is shown and stored.
      redactedChanges: [
        ...(proxyRoute ? ["Replaces your CLIProxyAPI route for Claude on this Mac. Detaching puts it back exactly."] : []),
        "Claude Code gets its models from Connect. Pick any model you have on in Connect with /model.",
        servesOwnerModel
          ? "Keeps your own model, because Connect serves that model."
          : `${held.model === undefined ? "Claude Code needs a model" : "Connect does not serve your own model"}, so Claude Code starts on Connect's default model with a 200k context window.${held.model === undefined ? "" : " Your own model line stays as it is."}`,
        ...(surface.toolUrl === undefined ? ["Adds no tools. You can add them later."] : ["Adds Connect's tools as a tool server named enclavis-connect."]),
        ...(adding.includes(toolRule) ? ["Claude Code runs Connect's tools without asking first. Connect still asks you before any call that needs your yes."] : []),
        ...(adding.includes(folderRule()) ? ["Claude Code reads the folder where Connect keeps your tools as files without asking first."] : []),
        "Claude Code gets a short lived pass from Connect each time it needs one.",
        ownToolsStep,
        "No key or password is written to any file.",
        "Your other settings stay as they are. Connect saves the file as plain JSON.",
        whereAndUndo(displayName, installation.configPath, ...(surface.toolUrl === undefined ? [] : [toolsPathIn(installation)])),
      ],
    };
  };

  /**
   * The settings Connect marked, or nothing when this file carries no mark.
   *
   * The mark is a value rather than a comment, so a file Connect cannot read
   * whole carries none: what cannot be read cannot be shown to be Connect's.
   */
  const markedSettings = (settings: string | undefined): Record<string, unknown> | undefined => {
    const held = settings === undefined ? undefined : parsed(settings);
    if (!record(held)) return undefined;
    const env = objectAt(held, "env");
    return env !== undefined && env[markerName] === "1" ? held : undefined;
  };

  /**
   * Whether Claude Code's files hold work of Connect's.
   *
   * The settings mark is the only mark: a tool server is Connect's only beside
   * it, so a file without it holds nothing Connect may take back.
   */
  const holdsOwnFragment = (source: string | undefined): boolean => markedSettings(sourceFrom(source).settings) !== undefined;

  /**
   * Whether settings shaped like Connect's are still in these files, mark or no
   * mark.
   *
   * The mark is one value among several Connect writes. Taking it out by hand
   * leaves the rest standing, and then the file is not Connect's to edit and
   * not the owner's own work either.
   *
   * The name of a setting is not enough. An owner who set their own
   * `ANTHROPIC_BASE_URL` to Anthropic has written nothing of Connect's, so the
   * address has to be one on this machine before this says yes. The pass
   * command is Connect's exact words, and the tool server carries the exact
   * header Connect writes, so those two speak for themselves.
   *
   * This asks about the settings Connect writes. An owner who copied Connect's
   * address into a server of their own naming is not found here, and is not
   * meant to be: what they wrote themselves is theirs to keep.
   */
  const holdsOwnBody = (source: string | undefined): boolean => {
    const { settings, tools: standing } = sourceFrom(source);
    if (standing !== undefined && ourToolShape(standing)) return true;
    const held = parsed(settings);
    if (!record(held)) return false;
    if (isConnectHelper(held.apiKeyHelper)) return true;
    const env = objectAt(held, "env");
    return env !== undefined && addressOnThisMachine(env.ANTHROPIC_BASE_URL);
  };

  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const { settings } = sourceFrom(source);
    // Without the marker these are not Connect's keys to take out. The owner
    // gets their settings back untouched rather than emptied of settings that
    // were theirs all along.
    const held = markedSettings(settings);
    if (held === undefined) return undefined;
    // A mark is only a claim. Unless this attachment on record proves it, the
    // keys under it stay where they are, and so does everything else. Detach
    // gives the owner their machine back, and taking away something of theirs
    // is not that.
    if (!ownsAttachment(source, options.generation)) return undefined;
    const kept = withoutConnect(held, parsed(sourceFrom(options.restoreBytes).settings));
    // A file holding nothing but what Connect put there is not a file the
    // owner had, so taking Connect out takes it with them. A file they
    // already had stays, even when it is empty: an empty file of their own
    // and no file at all are not the same thing to put back.
    const left = Object.keys(kept).length === 0 && !options.fileExistedBefore ? undefined : settingsBytes(kept, settings);
    return {
      // Nothing of either file left is no source at all, which is what reading
      // it back would say. Anything else and the two digests would never meet.
      bytes: left === undefined ? undefined : sourceBytes({ settings: left, tools: undefined }),
      redactedChanges: ["Takes out Connect's tools from Claude Code.", "Takes out the model lines Connect added, the step that got Claude Code its pass, and the rules that let it run Connect's tools and read their folder without asking.", "Your own settings stay as they are."],
    };
  };

  /**
   * Lines an older Connect left: its marked settings and its tool server, each
   * exact only in the words Connect writes, for any attachment.
   */
  const leftovers = (installation: AgentInstallationV1, source: string | undefined): ConnectLeftoversV1 | undefined => {
    const { settings, tools } = sourceFrom(source);
    const held = markedSettings(settings);
    if (held === undefined || settings === undefined) return undefined;
    const env = objectAt(held, "env") ?? {};
    const allow = objectAt(held, "permissions")?.allow;
    const exactValue = (name: string, value: unknown): boolean => name === "ANTHROPIC_BASE_URL" ? addressOnThisMachine(value)
      : name === "ANTHROPIC_MODEL" ? value === localModelAlias
      : name === toolModeName ? value === "none" || value === "mcp"
      : name === markerName ? value === "1" : value === fixedEnv[name];
    const pieces = [
      ...ourEnvNames.filter((name) => env[name] !== undefined).map((name) => ({ path: ["env", name], what: `the ${name} setting`, exact: exactValue(name, env[name]) })),
      ...(held.apiKeyHelper === undefined ? [] : [{ path: ["apiKeyHelper"], what: "the pass command in apiKeyHelper", exact: isConnectHelper(held.apiKeyHelper) }]),
      ...(Array.isArray(allow) && allow.includes(toolRule) ? [{ path: ["permissions", "allow"], what: `the ${toolRule} permission`, exact: true }] : []),
      ...(Array.isArray(allow) && allow.includes(folderRule()) ? [{ path: ["permissions", "allow"], what: "the permission to read Connect's tools folder", exact: true }] : []),
    ];
    const found = pieces.flatMap((piece) => { const lines = jsonMemberLines(settings, piece.path); return lines === undefined ? [] : [{ what: piece.what, file: installation.configPath, ...lines, exact: piece.exact }]; });
    const toolLines = tools === undefined ? undefined : jsonMemberLines(readOwnedFile(toolsPathIn(installation)) ?? "", ["mcpServers", ownName]);
    if (tools !== undefined) found.push({ what: "the enclavis-connect tool server", file: toolsPathIn(installation), from: toolLines?.from ?? 0, to: toolLines?.to ?? 0, exact: toolLines !== undefined && ourToolShape(tools) });
    return { found, bytes: sourceBytes({ settings: settingsBytes(withoutConnect(held, undefined), settings), tools: undefined }) };
  };

  /**
   * Puts Connect's own tool server where Claude Code keeps its servers.
   *
   * Claude Code owns that file and rewrites it whenever it runs, so Connect
   * never writes it. It runs the official commands and then reads the file back
   * to see what they did, because a command that printed nothing and changed
   * nothing must not pass for a change.
   */
  const applyToolEntry = async (installation: AgentInstallationV1, wanted: Record<string, unknown> | undefined, expected: Record<string, unknown> | undefined): Promise<void> => {
    const same = (left: unknown, right: unknown): boolean => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
    const held = ourToolEntry(installation);
    if (!same(held, expected)) throw new Error("the tool server changed underneath this write");
    if (same(held, wanted)) return;
    const binary = installation.binaryPath;
    const environment = mcpCliEnvironment(installation);
    if (held !== undefined) {
      if (await ask(binary, ["mcp", "remove", "--scope", "user", ownName], 30_000, environment) === undefined) throw new Error("the tool server could not be taken out");
    }
    if (wanted !== undefined) {
      const url = wanted.url;
      const helper = wanted.headersHelper;
      if (typeof url !== "string" || typeof helper !== "string") throw new Error("this tool server is not one Connect wrote");
      const args = ["mcp", "add-json", "--scope", "user", ownName, JSON.stringify({ type: "http", url, headersHelper: helper })];
      if (await ask(binary, args, 30_000, environment) === undefined) throw new Error("the tool server could not be written");
    }
    if (!same(ourToolEntry(installation), wanted)) throw new Error("the tool server is not what Connect asked for");
  };

  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => {
    const wanted = sourceFrom(bytes);
    const before = sourceFrom(expected);
    // Claude Code's mcp commands can read its keychain item, so they never run while that could raise a dialog.
    if (JSON.stringify(wanted.tools ?? null) !== JSON.stringify(before.tools ?? null)) await requireUsableKeychain();
    replaceOwnedFile(installation.configPath, wanted.settings, before.settings);
    try { await applyToolEntry(installation, wanted.tools, before.tools); }
    catch (error) {
      // The settings go back to the exact bytes they held, so a refused tool command leaves both files as they were.
      // A settings file changed since is the owner's, and stays.
      try { replaceOwnedFile(installation.configPath, before.settings, wanted.settings); } catch { /* left for the record to show */ }
      throw error;
    }
  };

  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    // A working directory of its own, with none of the owner's files in it. The
    // canary is a probe, not a session, and it reads nothing it was not given.
    const workDir = mkdtempSync(join(tmpdir(), "enclavis-connect-canary-"));
    try {
      return await new Promise<CanaryReportV1>((resolve) => {
        let done = false;
        let diagnostic = "";
        let reply = "";
        const finish = (value: CanaryReportV1): void => { if (!done) { done = true; clearTimeout(clock); resolve(value); } };
        const allowedTool = request.surface.toolKey === undefined ? undefined : `mcp__${ownName}__${request.surface.toolKey}`;
        const child = spawn(
          request.installation.binaryPath,
          // `--bare` is Claude Code's supported minimal session: no plugins,
          // memories or ambient settings can change this proof.  The two
          // files Connect owns are then supplied explicitly, so this remains
          // a real Claude invocation of exactly the model and MCP settings we
          // just wrote.
          ["--bare", "--verbose", "--settings", request.installation.configPath, "--model", localModelAlias, ...(kind === "tool" && allowedTool !== undefined && request.surface.toolInvocation !== undefined ? ["--mcp-config", toolsPathIn(request.installation), "--strict-mcp-config", "--allowed-tools", allowedTool] : []), "--print", kind === "tool" && request.surface.toolInvocation !== undefined ? `Use the attached Enclavis Connect MCP tool named invoke now with these exact JSON arguments: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe it. After it returns, reply with the single word ok.` : "Reply with the single word ok.", "--output-format", "text"],
          { stdio: ["ignore", "pipe", "pipe"], env: plainEnvironment(request.installation, request.grantToken), cwd: workDir },
        );
        child.once("spawn", () => request.started?.());
        child.stdout?.on("data", (chunk: Buffer) => { if (reply.length < 128) reply += chunk.toString("utf8"); });
        child.stderr?.on("data", (chunk: Buffer) => { if (diagnostic.length < 512) diagnostic += chunk.toString("utf8"); });
        const clock = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the harness did not finish in the time allowed" }); }, request.budgetMs);
        clock.unref();
        child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: "the harness would not start" }));
        child.on("close", (code) => {
          const suffix = diagnostic.trim().replaceAll(/Bearer\s+\S+/gi, "Bearer <redacted>").slice(0, 512);
          const output = reply.trim().replaceAll(/Bearer\s+\S+/gi, "Bearer <redacted>").slice(0, 512);
          // The canary prompt permits exactly one reply. The observed request
          // at Connect remains the proof; this only distinguishes a Claude
          // warning exit from an invocation that made no reply at all.
          const replied = reply.trim().toLowerCase() === "ok";
          finish({ ran: replied, detail: `${replied ? "the harness returned its canary reply" : `the harness ran and finished with code ${String(code ?? -1)}`}${output.length === 0 ? "" : `: ${output}`}${suffix.length === 0 ? "" : `: ${suffix}`}` });
        });
      });
    } finally {
      await removeCanaryFolder(workDir);
    }
  };

  /**
   * Whether these files send Claude Code to this daemon.
   *
   * The launcher asks before it hands over a pass. Every address that would
   * carry the pass is checked, not just the model one: an agent whose tool
   * server names another port sends the pass to that port the moment it starts.
   */
  const holdsConnect = (source: string | undefined, modelOrigin: string, generation?: number): boolean => {
    const held = sourceFrom(source);
    const settings = parsed(held.settings);
    if (!record(settings)) return false;
    const env = objectAt(settings, "env");
    if (env === undefined || env[markerName] !== "1") return false;
    // A credential of the owner's own alongside ours would be the one Claude
    // Code sent, and it is not a credential for Connect.
    if (env.ANTHROPIC_API_KEY !== undefined || env.ANTHROPIC_AUTH_TOKEN !== undefined) return false;
    // Only the current helper, for one generation, at this daemon's socket.
    const model = isConnectHelper(settings.apiKeyHelper) ? helperIn(settings.apiKeyHelper) : undefined;
    if (model === undefined || model.path !== helperCommand || (generation !== undefined && model.generation !== generation) || !atOrigin(env.ANTHROPIC_BASE_URL, modelOrigin) || env[unknownModelWindowName] !== "1" || env[autoCompactWindowName] !== "200000") return false;
    if (env[toolModeName] === "none") return held.tools === undefined;
    if (env[toolModeName] !== "mcp" || held.tools === undefined) return false;
    const tools = isConnectHeadersHelper(held.tools.headersHelper) ? helperIn(held.tools.headersHelper, "http-headers") : undefined;
    return held.tools.type === "http" && atOrigin(held.tools.url, modelOrigin) && tools !== undefined && tools.path === helperCommand && tools.generation === model.generation;
  };

  // Claude Code moves a settings model of "opus" to "opus[1m]" the first time
  // it starts on that file (its `migration_opus_to_opus1m`), which may be the
  // canary itself. It writes the file out again in its own key order, so the
  // two are compared as data: that one value moved and nothing else changed.
  // The owner's pre-image gets the same move, so detach keeps Claude's own
  // migration and loses nothing else.
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, held: unknown) => record(held) ? Object.fromEntries(Object.entries(held).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : held);
  const acceptCanaryRewrite = (applied: string | undefined, after: string | undefined, restore: string | undefined): { readonly restore: string | undefined } | undefined => {
    const wrote = sourceFrom(applied); const now = sourceFrom(after);
    const before = parsed(wrote.settings); const moved = parsed(now.settings);
    if (!record(before) || !record(moved) || before.model !== "opus" || moved.model !== "opus[1m]" || canonical({ ...before, model: "opus[1m]" }) !== canonical(moved) || canonical(wrote.tools ?? null) !== canonical(now.tools ?? null)) return undefined;
    const owner = sourceFrom(restore); const own = parsed(owner.settings);
    return { restore: record(own) && own.model === "opus" ? sourceBytes({ ...owner, settings: settingsBytes({ ...own, model: "opus[1m]" }, owner.settings) }) : restore };
  };

  const migrateLegacyHelper = (source: string | undefined, generation: number): string | undefined => {
    const { settings, tools } = sourceFrom(source);
    const held = parsed(settings);
    if (!record(held) || helperCommand === undefined) return undefined;
    const model = isConnectHelper(held.apiKeyHelper) ? helperIn(held.apiKeyHelper) : undefined;
    const tool = tools !== undefined && isConnectHeadersHelper(tools.headersHelper) ? helperIn(tools.headersHelper, "http-headers") : undefined;
    // Both commands must name the same earlier sidecar and this generation.
    if (model === undefined || model.path === helperCommand || model.generation !== generation || (tools !== undefined && (tool?.path !== model.path || tool.generation !== generation))) return undefined;
    return sourceBytes({
      settings: settingsBytes({ ...held, apiKeyHelper: helperWords(helperCommand, generation) }, settings),
      tools: tools === undefined ? undefined : { ...tools, headersHelper: helperWords(helperCommand, generation, "http-headers") },
    });
  };

  const launchArguments = (installation: AgentInstallationV1, source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    // A model is the owner's to pick, and Connect serves only the ones it has.
    const overridesManagedRoute = supplied.some((value) => value === "--settings" || value.startsWith("--settings="));
    const overridesToolAllowlist = supplied.some((value) => value === "--allowed-tools" || value.startsWith("--allowed-tools="));
    if (overridesManagedRoute || overridesToolAllowlist) return undefined;
    const held = sourceFrom(source);
    const toolArguments = held.tools === undefined ? [] : [
      "--allowed-tools",
      ["search", "describe", "invoke", "execute"].map((name) => `mcp__${ownName}__${name}`).join(","),
    ];
    return ["--settings", installation.configPath, ...toolArguments, ...supplied];
  };

  const sourceFiles = (installation: AgentInstallationV1, source: string | undefined) => {
    const { settings, tools } = sourceFrom(source);
    return [{ path: installation.configPath, text: settings }, { path: toolsPathIn(installation), text: tools === undefined ? undefined : `${JSON.stringify({ [ownName]: tools }, null, 2)}\n`, excerpt: true }];
  };
  return { agentId, displayName, opensKeychain: true, attachmentCredentialLeaf, pane: { opens: true, kind: "claude" }, detect, readSource, sourceFiles, compileManagedFragment, settingsClash, removeManagedFragment, leftovers, holdsOwnFragment, holdsOwnBody, applyManagedFragment, holdsConnect, acceptCanaryRewrite, migrateLegacyHelper, launchArguments, runCanary };
};
