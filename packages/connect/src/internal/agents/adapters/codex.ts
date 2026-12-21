import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentRepairNeedV1 } from "../../../contracts/types.js";
import { checkKeychain, requireReadableKeychain, requireUsableKeychain } from "../../credentials/keychain-state.js";
import { itemPresent } from "../../credentials/os-credential-store.js";
import { AgentApplyError, toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type ConnectLeftoversV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalV1, type ManagedRemovalOptionsV1, type SettingsClashV1 } from "../agent-adapter.js";
import { ask, atLeast, onPath, probeEnvironment, provedWindow, removeCanaryFolder, versionOf } from "./agent-binary.js";
import { readOwnedFile, replaceOwnedFile, whereAndUndo } from "./owned-file.js";
import { packagedHelperCommand, shellArg } from "../attachment-credentials.js";
import { codexTrustStep, followCodexHooks, ownToolsStep } from "../harness-hook-carriers.js";
import { codexFileOnly, forgetConnectHooks } from "./codex-hook-trust.js";
import { holdsTomlFragment, stripTomlFragment, tomlFragmentConflict, tomlFragmentLines, tomlMarkedTables, tomlString, tomlUrlAtOrigin, tomlUrlOnThisMachine, tomlValueAt, writeTomlFragment } from "./toml-fragment.js";
import { connectEnvironment } from "../../lifecycle/connect-environment.js";

/**
 * What Connect knows about the Codex command line agent.
 *
 * Codex reads one TOML file. It takes its model from a provider table and its
 * tools from an MCP server table, and it reads the credential for both out of
 * named environment variables. That last part is why Codex is started through
 * `enclavis-connect run codex`: there is no command Codex will call to fetch a
 * pass, so the pass is put into its environment as it starts and lives as long
 * as it runs.
 *
 * Codex ships an official command for the tool half of this file, `codex mcp
 * add`. It is not used. The one attachment transition works on whole file
 * bytes, so that it can compare what it wrote against what is there and put
 * back exactly what it found. A command that edits part of the file in its own
 * style would leave the transition unable to do either. So one editor writes
 * both halves, and it preserves the owner's comments and spacing.
 *
 * Everything here is format and version knowledge. Nothing here decides whether
 * an attachment happened.
 */
const agentId = "codex";
const displayName = "Codex";
/** The name Connect gives its own provider and server inside the file. */
const ownName = "enclavis-connect";
const helperCommand = packagedHelperCommand();
const attachmentCredentialLeaf = { schema: "AttachmentCredentialLeafV1" as const, mode: "auth_command" as const, command: helperCommand ?? "", args: ["credential-helper", "--agent", agentId] as const, refreshBehavior: "per_request" as const, removal: "revoke_store_entry" as const };
const wordsOf = (array: string | undefined): readonly string[] => { try { const words: unknown = JSON.parse(array ?? ""); return Array.isArray(words) && words.every((word) => typeof word === "string") ? words : []; } catch { return []; } };
/**
 * The tool server's pass comes from the same helper as the model's, asked for
 * a header. Codex runs it before it lists tools and again after a refused call,
 * so there is no sign in step and no pass is kept in the file.
 */
const headersHelperLine = (command: string, args: readonly string[]): string | undefined => tomlString([command, ...args, "--format", "http-headers"].map(shellArg).join(" "));
/**
 * Codex runs that headers helper with a cleared environment, so it never sees the project seat
 * `run` hands over. A bearer named by an environment variable is read from Codex's own
 * environment and wins over the helper's header, so a launch inside a project adds these. Codex
 * keeps a variable named with TOKEN out of the shells it runs.
 */
export const CODEX_PROJECT_TOKEN_ENV = "ENCLAVIS_CONNECT_PROJECT_TOKEN";
export const codexProjectArguments = ["-c", `mcp_servers.${ownName}.bearer_token_env_var="${CODEX_PROJECT_TOKEN_ENV}"`] as const;
/**
 * The model provider attach writes, as overrides for one run that skips the
 * owner's config.toml. The values come from Connect's own state, not from the
 * file. The helper's arguments name no secret: it asks Connect for the pass.
 */
export const codexConnectOverrides = (modelOrigin: string, modelKey: string, helper: readonly string[]): readonly string[] | undefined => {
  const values = [modelKey, `${modelOrigin}/v1`, `${modelOrigin}/v1/models`, ...helper].map(tomlString);
  if (helper.length === 0 || values.some((value) => value === undefined)) return undefined;
  const [model, baseUrl, catalogueUrl, command, ...args] = values as string[];
  const table = `model_providers.${ownName}`;
  return [`model_provider="${ownName}"`, `model=${model}`, `${table}.name="Enclavis Connect"`, `${table}.base_url=${baseUrl}`, `${table}.wire_api="responses"`, `${table}.requires_openai_auth=false`,
    `${table}.model_catalog_url=${catalogueUrl}`, `${table}.auth.command=${command}`, `${table}.auth.args=[${args.join(", ")}]`, `${table}.auth.refresh_interval_ms=0`].flatMap((value) => ["-c", value]);
};
/** Connect's tool server as overrides for one run that skips the owner's config.toml, approved as attach writes it. */
export const codexConnectTools = (toolUrl: string, helper: readonly string[]): readonly string[] | undefined => {
  const [command, ...args] = helper;
  const url = tomlString(toolUrl);
  const headers = command === undefined ? undefined : headersHelperLine(command, args);
  if (url === undefined || headers === undefined) return undefined;
  return [`url=${url}`, `http_headers_helper=${headers}`, `default_tools_approval_mode="approve"`, "required=true"].flatMap((value) => ["-c", `mcp_servers.${ownName}.${value}`]);
};
/**
 * Codex's ChatGPT apps reach Gmail, Drive and the rest through ChatGPT, past
 * Connect. A session Connect starts has them off; a later `-c features.apps=true`
 * turns them back on for that run. `features.apps` is in Codex from 0.93 and on
 * by default from 0.117, so every Codex Connect attaches reads it.
 */
export const codexAppsOff = ["-c", "features.apps=false"] as const;
/** Why a setting key would take Codex off Connect's route, or undefined when it would not. Quotes in a key are read as Codex reads them. */
const keyRefusal = (key: string): ((shown: string) => string) | undefined => {
  const [head, next] = key.replace(/["'\s]/g, "").split(".");
  if (head === "model_provider" || head === "model_providers") return (shown) => `Connect runs Codex with its own model provider, so ${shown} is not allowed here.`;
  if (head === "mcp_servers" && (next === undefined || next === ownName)) return (shown) => `Connect runs Codex with its own tool server, so ${shown} is not allowed here.`;
  if (head === "profile" || head === "profiles") return (shown) => `A Codex profile can change the model provider or turn hooks off, so ${shown} is not allowed here.`;
  if (head === "hooks" || (head === "features" && (next === undefined || /^(codex_)?hooks$/.test(next)))) return (shown) => `Connect sees each Codex call through its hooks, so ${shown} is not allowed here.`;
  return undefined;
};
/**
 * Why Connect will not start Codex with these arguments, in plain words, or
 * undefined when it will. A `-c` that moves the model provider or Connect's tool
 * server would hand the pass to an unknown route; a profile can do either, or
 * turn hooks off; hooks off would hide every call from Connect. Any other
 * argument passes through unchanged. Nothing after `--` is a flag.
 */
export const codexRefusal = (supplied: readonly string[]): string | undefined => {
  const end = supplied.indexOf("--");
  const flags = end < 0 ? supplied : supplied.slice(0, end);
  for (const [index, value] of flags.entries()) {
    const prior = flags[index - 1];
    // [what the person typed, without any value; the setting key it touches]
    const setting = (flag: string, entry: string): [string, string] => [`${flag} ${entry.split("=")[0]!.trim()}`, entry.split("=")[0]!];
    const [shown, key] = prior === "-c" || prior === "--config" ? setting(prior, value)
      : value.startsWith("--config=") ? setting("--config", value.slice("--config=".length))
      : /^-c[^-]/.test(value) ? setting("-c", value.slice(2))
      : prior === "--disable" ? [`--disable ${value}`, `features.${value}`]
      : value.startsWith("--disable=") ? [`--disable ${value.slice("--disable=".length)}`, `features.${value.slice("--disable=".length)}`]
      : value === "--profile" || value.startsWith("--profile=") ? ["--profile", "profile"]
      : /^-p($|[^-])/.test(value) ? ["-p", "profile"]
      : [undefined, undefined];
    const refusal = key === undefined ? undefined : keyRefusal(key);
    if (refusal !== undefined) return refusal(shown!);
  }
  return undefined;
};
/**
 * The tool server table an earlier Connect wrote, when Codex signed in to it
 * with OAuth: the whole table, from its header to the end of Connect's block.
 * Codex keeps that login and sends it ahead of any helper, so a file still
 * holding it, or a login left from it, keeps the tools on a pass that ends at
 * the next repair.
 */
const earlierToolOrigin = /^"http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/mcp"$/;
const earlierCallback = /^"http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/callback\/[A-Za-z0-9_-]{16,128}"$/;
const exactly = (values: Readonly<Record<string, string>>, keys: readonly string[]): boolean => Object.keys(values).length === keys.length && keys.every((key) => Object.hasOwn(values, key));
/**
 * The earlier tool server tables, read by table and setting inside Connect's
 * own block rather than by the bytes an earlier Connect printed, so a blank
 * line or a line moved inside the block does not hide them from repair.
 */
const earlierOAuthTables = (source: string | undefined) => {
  const tables = tomlMarkedTables(source);
  const server = tables?.find((table) => table.name === `mcp_servers.${ownName}`);
  const login = tables?.find((table) => table.name === `mcp_servers.${ownName}.oauth`);
  const toolUrl = server?.values.url;
  if (server === undefined || login === undefined || toolUrl === undefined) return undefined;
  if (!exactly(server.values, ["url", "oauth_resource"]) || server.values.oauth_resource !== toolUrl || !earlierToolOrigin.test(toolUrl)) return undefined;
  if (!exactly(login.values, ["client_id", "callback_url"]) || login.values.client_id !== '"com.enclavis.connect.codex"' || !earlierCallback.test(login.values.callback_url ?? "")) return undefined;
  return { server, login, toolUrl };
};
const holdsEarlierOAuthToolTable = (source: string | undefined): boolean => earlierOAuthTables(source) !== undefined;
/** The canary copies the owner's file, effort included. A one word test call needs no deep thought. */
const canaryEffortArguments = ["-c", 'model_reasoning_effort = "low"'] as const;
/**
 * The lines Connect writes into this file, named rather than matched.
 *
 * Detach gives back what Connect put there. Knowing that by name is what lets
 * it refuse a marked block holding anything else, instead of deleting a line
 * the owner wrote between markers they typed themselves. The names an earlier
 * Connect wrote are here too, so its lines come out the same way.
 */
const ours = {
  keys: ["model_provider", "model"],
  tables: [
    { name: `model_providers.${ownName}`, keys: ["name", "base_url", "wire_api", "requires_openai_auth", "model_catalog_url"] },
    { name: `model_providers.${ownName}.auth`, keys: ["command", "args", "refresh_interval_ms"] },
    { name: `mcp_servers.${ownName}`, keys: ["url", "http_headers_helper", "default_tools_approval_mode", "required", "oauth_resource", "bearer_token_env_var"] },
    { name: `mcp_servers.${ownName}.oauth`, keys: ["client_id", "callback_url"] },
  ],
} as const;
/**
 * The first version this fragment can run on.
 *
 * Earlier versions read `wire_api = "chat"`, which 0.145.0 refuses outright.
 * That break is the reason a floor exists at all: a file that suits one version
 * can stop a whole agent from starting on another. The tool server's
 * `http_headers_helper` came in 0.148.0, and its second ask after a refused
 * call in 0.152.0 (openai/codex #38245 and #41400). Codex refuses a key it does
 * not know, so an older Codex would not start on this file.
 */
const provedFrom = [0, 152, 0] as const;

export interface CodexAdapterOptions {
  /** Where the binary is looked for. The owner's own PATH by default. */
  readonly searchPath?: string;
  /** A Connect-owned path admitted by the durable acquisition receipt. */
  readonly acquiredSearchPath?: () => string | undefined;
  /** The Codex home directory. `CODEX_HOME` by default, then the owner's `~/.codex`. */
  readonly home?: string;
}

/**
 * The pass, and nothing else the daemon happens to be holding.
 *
 * A child started here gets a plain environment rather than the daemon's own.
 * The daemon's environment is not an agent's business, and an agent that never
 * sees it cannot pass it on.
 */
const canaryEnvironment = (codexHome: string, request: CanaryRequestV1): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: codexHome,
  TMPDIR: tmpdir(),
  // The canary home contains only the exact config bytes Connect changed; it
  // cannot persist trust or session state into the owner's Codex home.
  CODEX_HOME: codexHome,
  ...(connectEnvironment.dataDirectory() === undefined ? {} : { ENCLAVIS_CONNECT_DATA_DIR: connectEnvironment.dataDirectory() }),
  ...(process.env.ENCLAVIS_CONNECT_SOCKET === undefined ? {} : { ENCLAVIS_CONNECT_SOCKET: process.env.ENCLAVIS_CONNECT_SOCKET }),
});

/** Keep a failed disposable probe useful without retaining credential-shaped output. */
const canaryDiagnostic = (value: string, grantToken: string): string => (grantToken.length === 0 ? value : value.replaceAll(grantToken, "[redacted]")).trim().slice(-4_096)
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:\b(?:api[_-]?key|token|authorization)\b)\s*(?::|=)\s*"?)[^\s"',}]+/gi, "$1[redacted]");

const failureDetail = (message: string, stderr: string, grantToken: string): string => {
  const diagnostic = canaryDiagnostic(stderr, grantToken);
  return diagnostic.length === 0 ? message : `${message}; stderr: ${diagnostic}`;
};

export const createCodexAdapter = (options: CodexAdapterOptions = {}): AgentAdapter => {
  const searchPath = (): string => [options.acquiredSearchPath?.(), options.searchPath ?? process.env.PATH].filter((value): value is string => value !== undefined).join(":");
  const home = options.home ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const configPath = join(home, "config.toml");

  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("codex", searchPath());
    if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    // A version that cannot be read is still an installed agent. The owner is
    // shown it, and Connect does not edit its file.
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath, supported: false, provedRange: provedWindow(provedFrom) };
    return {
      agentId,
      displayName,
      binaryPath,
      binaryVersion: version.join("."),
      configPath,
      supported: atLeast(version, provedFrom),
      provedRange: provedWindow(provedFrom),
    };
  };

  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);

  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const modelKey = tomlString(surface.modelKey);
    const modelOrigin = tomlString(`${surface.modelOrigin}/v1`);
    const catalogueUrl = tomlString(`${surface.modelOrigin}/v1/models`);
    const toolUrl = surface.toolUrl === undefined ? undefined : tomlString(surface.toolUrl);
    const headersHelper = surface.credentialLeaf?.command === undefined ? undefined : headersHelperLine(surface.credentialLeaf.command, surface.credentialLeaf.args ?? []);
    const authCommand = surface.credentialLeaf?.command === undefined ? undefined : tomlString(surface.credentialLeaf.command);
    const authArgs = (surface.credentialLeaf?.args ?? []).map(tomlString);
    if (modelKey === undefined || modelOrigin === undefined || catalogueUrl === undefined || helperCommand === undefined || authCommand === undefined || authArgs.includes(undefined) || (surface.toolUrl !== undefined && (toolUrl === undefined || headersHelper === undefined))) return undefined;
    // Codex sends whatever its own `model` line names, and with no line it
    // starts on the first model in the provider's list. So the owner's line
    // stays when Connect serves it, and nothing is named when there is none.
    // Only a line naming a model Connect does not serve is set aside for the
    // pick, because Codex would otherwise ask Connect for a model it lacks.
    const base = stripTomlFragment(source, ours);
    if (base === undefined) return undefined;
    const ownerLine = tomlValueAt(base, "model");
    const ownerModel = ownerLine === undefined ? undefined : /^"([^"\\]*)"$/.exec(ownerLine)?.[1] ?? /^'([^']*)'$/.exec(ownerLine)?.[1];
    const namesPick = ownerLine !== undefined && (ownerModel === undefined || !(surface.modelKeys ?? [surface.modelKey]).includes(ownerModel));
    const bytes = writeTomlFragment(base, {
      preamble: [`model_provider = "${ownName}"`, ...(namesPick ? [`model = ${modelKey}`] : [])],
      tables: [
        `[model_providers.${ownName}]`,
        `name = "Enclavis Connect"`,
        `base_url = ${modelOrigin}`,
        // Codex 0.145 refuses the older chat wire, so this is the only dialect
        // that starts. Connect serves it at the same address.
        `wire_api = "responses"`,
        `requires_openai_auth = false`,
        // Codex lists and picks from this list, so every model on in Connect
        // can be chosen in Codex itself.
        `model_catalog_url = ${catalogueUrl}`,
        "",
        `[model_providers.${ownName}.auth]`,
        `command = ${authCommand}`,
        `args = [${authArgs.join(", ")}]`,
        "refresh_interval_ms = 0",
        ...(toolUrl === undefined ? [] : [
          "",
          `[mcp_servers.${ownName}]`,
          `url = ${toolUrl}`,
          `http_headers_helper = ${headersHelper!}`,
          // The owner approves Connect's tools in this plan, and Connect asks
          // again for any call that needs it. Codex asking a third time adds
          // nothing, so this one server runs without Codex's own prompt.
          `default_tools_approval_mode = "approve"`,
          // Codex does not wait for a tool server unless it is required. Where
          // the helper starts slowly, the first turn would go out without tools.
          "required = true",
        ]),
      ],
      ownedTables: ours.tables,
      ownedKeys: namesPick ? ours.keys : ["model_provider"],
    });
    if (bytes === undefined) return undefined;
    return {
      bytes,
      // Connect's own changes, in the owner's language. No value of theirs is
      // repeated back here, because this text is shown and stored.
      redactedChanges: [
        "Codex gets its models from Connect. Every model you have on in Connect shows in Codex's model list.",
        "Adds a model provider named enclavis-connect.",
        ...(toolUrl === undefined ? ["Adds no tools. You can add them later."] : [
          "Adds Connect's tools as a tool server named enclavis-connect.",
          "Codex runs Connect's tools without asking first. Connect still asks you before any call that needs your yes.",
        ]),
        namesPick
          ? "Connect does not serve your own model, so Codex starts on Connect's default model. Your model line becomes a comment until you detach."
          : ownerLine === undefined ? "Names no model. Codex starts on the first model in Connect's list until you pick another." : "Keeps your own model line, because Connect serves that model.",
        ...(tomlValueAt(base, "model_provider") === undefined ? [] : ["Your model provider line becomes a comment until you detach."]),
        "No key or password is written to the file. Codex asks Connect for a pass when it needs one.",
        ownToolsStep,
        codexTrustStep,
        whereAndUndo(displayName, installation.configPath),
      ],
    };
  };

  const settingsClash = (installation: AgentInstallationV1, source: string | undefined): SettingsClashV1 | undefined => {
    const key = tomlFragmentConflict(source, ours);
    return key === undefined ? undefined : { file: installation.configPath, key };
  };

  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    const bytes = stripTomlFragment(source, ours);
    if (bytes === undefined) return undefined;
    return {
      // A file holding nothing but what Connect put there is not a file the
      // owner had, so taking Connect out takes it with them. A file they
      // already had stays, even when it is empty: an empty file of their own
      // and no file at all are not the same thing to put back.
      bytes: bytes.trim().length === 0 && !options.fileExistedBefore ? undefined : bytes,
      redactedChanges: ["Takes out Connect's models and tools from Codex.", "Puts back your own model lines exactly as they were."],
    };
  };

  const helperKey = `mcp_servers.${ownName}.http_headers_helper`;
  // Codex sends a stored OAuth login ahead of the helper, and any login it
  // holds for this server is one an earlier Connect made. Codex has no answer
  // that means "no stored login" for certain (an expired one reads as not
  // logged in), and a file that already holds the helper says nothing either,
  // since the logout after it may have failed. So the logout runs, and the
  // plan names it, whenever Connect writes the helper and Codex could hold one.
  const writesHelper = (bytes: string | undefined): bytes is string => bytes !== undefined && tomlValueAt(bytes, helperKey) !== undefined;
  // With both stores "file", Codex reads a tool sign in only from its file, so the logout is needed only when the file holds one.
  const logsOut = (bytes: string | undefined): bytes is string => writesHelper(bytes) && (!fileOnly(bytes) || heldInFile(bytes));
  // Codex's keyring opens only the default keychain (keyring 3.6 macos.rs), so with none it keeps no sign in there.
  // Then only one in its file needs the logout. Connect looks for a kept sign in only in a Mac's keychain, as keptLogin
  // does. On Linux only one in its file needs it, and a box with no keyring, such as a cloud computer, fails the logout.
  const clearsLogin = async (bytes: string | undefined): Promise<boolean> => logsOut(bytes) && (heldInFile(bytes) || process.platform === "darwin" && await checkKeychain() !== "missing");

  // The logout always tries the keychain first (rmcp-client oauth.rs, 0.172.0).
  // Codex keeps both its sign ins in files only when the file it
  // reads after this change says "file" for both, in so many words.
  const fileOnly = codexFileOnly;
  const opensKeychain = (_installation: AgentInstallationV1, bytes: string | undefined): boolean => bytes === undefined || !fileOnly(bytes) || logsOut(bytes);

  // Connect's trust leaves Codex with its hook. Trusting it again is the hook watcher's, once the attach is proved.
  const followHooks = async (installation: AgentInstallationV1, bytes: string | undefined): Promise<void> => {
    const attached = holdsTomlFragment(bytes);
    if (!attached) await forgetConnectHooks(installation.binaryPath, installation.configPath);
    followCodexHooks(installation.configPath, attached);
  };

  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => {
    // The logout reads Codex's keychain item, so it never runs while that could raise a dialog.
    // Unless both stores are "file", a keychain it cannot open fails the logout (oauth.rs), so then it needs one ready.
    const logout = await clearsLogin(bytes);
    if (logout) await (fileOnly(bytes ?? "") ? requireReadableKeychain() : requireUsableKeychain());
    replaceOwnedFile(installation.configPath, bytes, expected);
    await followHooks(installation, bytes);
    if (!logout) return;
    const printed = await ask(installation.binaryPath, ["mcp", "logout", ownName], 10_000, { ...probeEnvironment(), CODEX_HOME: home });
    keychainSeen = undefined;
    const cleared = printed !== undefined && new RegExp(`^Removed OAuth credentials for '${ownName}'\\.$`, "m").test(printed);
    console.error(JSON.stringify({ event: "agent_earlier_login_checked", agentId, cleared }));
    if (cleared || (printed !== undefined && new RegExp(`^No OAuth credentials stored for '${ownName}'\\.$`, "m").test(printed))) return;
    throw new AgentApplyError(`Codex did not say whether it cleared the earlier Connect sign in it kept, so Connect did not finish. Run codex mcp logout ${ownName} in a terminal to see why, then try again.`);
  };

  // Codex keeps a tool server's sign in under `<name>|<hash of its address>`,
  // in the keychain item "Codex MCP Credentials" or in `.credentials.json`
  // (rmcp-client oauth.rs, 0.166.0), and sends it ahead of the helper. The
  // file's `mcp_oauth_credentials_store` says which: "file" uses the file only,
  // "keyring" the keychain only, and "auto" (the default) both. Only the name is
  // looked up, never the sign in. Every status read asks, so a keychain answer
  // is kept a short while; a keychain Connect cannot use gives none.
  const loginKey = (url: string): string => `${ownName}|${createHash("sha256").update(JSON.stringify({ type: "http", url, headers: {} })).digest("hex").slice(0, 16)}`;
  let keychainSeen: { readonly key: string; readonly held: boolean; readonly at: number } | undefined;
  const keyOf = (source: string | undefined): string | undefined => {
    const quoted = source === undefined ? undefined : tomlValueAt(source, `mcp_servers.${ownName}.url`);
    let url: unknown;
    try { url = quoted === undefined ? undefined : JSON.parse(quoted); } catch { url = undefined; }
    return typeof url === "string" ? loginKey(url) : undefined;
  };
  const heldInFile = (source: string | undefined): boolean => {
    const key = keyOf(source);
    try { return key !== undefined && Object.hasOwn(JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8")) as object, key); } catch { return false; }
  };
  const keptLogin = async (source: string | undefined): Promise<"file" | "keychain" | "none" | undefined> => {
    const key = keyOf(source);
    if (key === undefined) return "none";
    const store = source === undefined ? undefined : tomlValueAt(source, "mcp_oauth_credentials_store");
    if (store !== '"keyring"' && heldInFile(source)) return "file";
    if (store === '"file"' || process.platform !== "darwin") return "none";
    if (keychainSeen?.key !== key || Date.now() - keychainSeen.at > 30_000) {
      const found = await itemPresent("Codex MCP Credentials", key).catch(() => undefined);
      if (found === undefined) return undefined;
      keychainSeen = { key, held: found, at: Date.now() };
    }
    return keychainSeen.held ? "keychain" : "none";
  };
  const heldToolLogin = async (_installation: AgentInstallationV1, source: string | undefined): Promise<AgentRepairNeedV1 | undefined> => {
    const kept = await keptLogin(source);
    return kept === "file" || kept === "keychain" ? { reason: "stale_tool_login", cause: "Codex keeps an earlier sign in for Connect's tools. Codex sends it instead of the pass Connect gives it, so Connect's tools fail in Codex.", fix: "Choose Repair. Connect clears that sign in, then checks the tools again." } : undefined;
  };

  // Codex reads a keychain sign in before it clears it. macOS lets any Codex
  // that OpenAI signed read an item a Codex made, but asks the owner about an
  // item another program made. So the plan says so before the owner confirms.
  const clearsEarlierLogin = async (bytes: string | undefined): Promise<string | undefined> => {
    if (!await clearsLogin(bytes)) return undefined;
    const line = "Clears any earlier Connect sign in that Codex kept.";
    return await keptLogin(bytes) === "keychain" ? `${line} That sign in is in your keychain, so macOS may ask you to let Codex use it. Allow it so Codex can clear it.` : line;
  };

  /**
   * These exact earlier OAuth lines with the tool server moved to the helper the
   * model already uses, for the same generation, and nothing else changed. The
   * owner's approval for each tool stays as it was.
   */
  const migrateLegacyHelper = (source: string | undefined, generation: number): string | undefined => {
    if (source === undefined || !holdsTomlFragment(source) || helperCommand === undefined) return undefined;
    const args = wordsOf(tomlValueAt(source, `model_providers.${ownName}.auth.args`));
    const toolUrl = tomlValueAt(source, `mcp_servers.${ownName}.url`);
    const headersHelper = headersHelperLine(helperCommand, args);
    const earlier = earlierOAuthTables(source);
    if (args[4] !== String(generation) || headersHelper === undefined || earlier === undefined || earlier.toolUrl !== toolUrl) return undefined;
    const { server, login } = earlier;
    const lines = source.split("\n");
    const rewritten = (range: { readonly from: number; readonly to: number }) => range.from === server.from ? [`[mcp_servers.${ownName}]`, `url = ${toolUrl}`, `http_headers_helper = ${headersHelper}`] : [];
    const [first, second] = server.from < login.from ? [server, login] : [login, server];
    return [...lines.slice(0, first.from), ...rewritten(first), ...lines.slice(first.to, second.from), ...rewritten(second), ...lines.slice(second.to)].join("\n");
  };

  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    // A working directory of its own, with none of the owner's files in it. The
    // canary is a probe, not a session, and it reads nothing it was not given.
    const workDir = mkdtempSync(join(tmpdir(), "enclavis-connect-canary-"));
    const codexHome = mkdtempSync(join(workDir, "codex-home-"));
    try {
      writeFileSync(join(codexHome, "config.toml"), readFileSync(request.installation.configPath), { mode: 0o600 });
    } catch {
      await removeCanaryFolder(workDir);
      return { ran: false, stop: "setup_failed", detail: "the harness configuration could not be staged for the canary" };
    }
    try {
      const exec = (effort: readonly string[], budgetMs: number) => new Promise<CanaryReportV1 & { readonly turnedDown?: boolean }>((resolve) => {
        let done = false;
        const finish = (value: CanaryReportV1 & { readonly turnedDown?: boolean }): void => { if (!done) { done = true; clearTimeout(clock); resolve(value); } };
        let stderr = "";
        const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
          ? `Use the attached Enclavis Connect MCP tool named invoke now with these exact JSON arguments: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe it. After it returns, reply with the single word ok.`
          : "Reply with the single word ok.";
        // No approval flag: the tool call has to pass on the file's own approval
        // line, the same way it does when the owner runs Codex.
        const child = spawn(
          request.installation.binaryPath,
          ["exec", ...effort, "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "-m", request.surface.modelKey, "-C", workDir, prompt],
          { stdio: ["ignore", "ignore", "pipe"], env: canaryEnvironment(codexHome, request), cwd: workDir },
        );
        child.once("spawn", () => request.started?.());
        const clock = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: failureDetail("the harness did not finish in the time allowed", stderr, request.grantToken) }); }, budgetMs);
        clock.unref?.();
        child.stderr.on("data", (chunk: Buffer | string) => {
          if (stderr.length < 4_096) stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length);
        });
        child.on("error", () => finish({ ran: false, stop: "harness_wont_start", detail: failureDetail("the harness would not start", stderr, request.grantToken) }));
        // The canary's result is still decided by what connectd witnessed. Its
        // bounded stderr is only a redacted diagnosis when the probe fails.
        child.on("close", (code) => finish({ ran: true, detail: failureDetail(`the harness ran and finished with code ${String(code ?? -1)}`, stderr, request.grantToken), turnedDown: code !== 0 && /unexpected status (400|422)\b/.test(stderr) }));
      });
      // A provider that refuses the request with the low effort (Codex prints its
      // status) gets it once more as the owner's file sets it, when the time
      // left is at least what the first try took. A timeout is not a refusal.
      const started = Date.now();
      const first = await exec(canaryEffortArguments, request.budgetMs);
      const took = Date.now() - started;
      const printed = first.turnedDown === true && request.budgetMs - took >= took ? await exec([], request.budgetMs - took) : first;
      return { ran: printed.ran, detail: printed.detail, ...(printed.stop === undefined ? {} : { stop: printed.stop }) };
    } finally {
      await removeCanaryFolder(workDir);
    }
  };

  /**
   * Whether this file sends Codex to this daemon.
   *
   * The launcher asks before it hands over a pass. A file that names some other
   * address would send the pass there, and a pass is only for Connect.
   */
  /** One file, one mark. Connect's lines are between its own markers or they are not there. */
  const holdsOwnFragment = (source: string | undefined): boolean => holdsTomlFragment(source);
  /** Connect's marked blocks. They are exact only when every line in them is one Connect writes. */
  const leftovers = (installation: AgentInstallationV1, source: string | undefined): ConnectLeftoversV1 | undefined => {
    const blocks = tomlFragmentLines(source);
    if (blocks.length === 0) return undefined;
    const bytes = stripTomlFragment(source, ours);
    return { bytes, found: blocks.map((block) => ({ what: block.aside ? "the set-aside comment on a line of yours" : "the enclavis-connect lines between Connect's markers", file: installation.configPath, from: block.from, to: block.to, exact: bytes !== undefined })) };
  };

  /**
   * Whether settings shaped like Connect's are still in this file, mark or no
   * mark.
   *
   * Read on what Codex reads, so a name inside a comment does not count. Both
   * the name Connect writes under and an address on this machine are needed: a
   * provider of the owner's own that happens to carry Connect's name, pointed
   * somewhere public, is theirs and is not reported as Connect's.
   *
   * This asks about Connect's own names. An owner who copied Connect's address
   * under a name of their own is not found here, and is not meant to be: what
   * they wrote themselves is theirs to keep.
   */
  const holdsOwnBody = (source: string | undefined): boolean => {
    if (source === undefined) return false;
    return tomlUrlOnThisMachine(tomlValueAt(source, `model_providers.${ownName}.base_url`))
      || tomlUrlOnThisMachine(tomlValueAt(source, `mcp_servers.${ownName}.url`));
  };

  const holdsConnect = (source: string | undefined, modelOrigin: string): boolean => {
    if (!holdsTomlFragment(source) || source === undefined) return false;
    // What Codex will read, not what the file happens to say somewhere. A line
    // inside a comment points nowhere, and a line written twice points where
    // the second one does.
    //
    // Every address that would carry the pass is checked, not just the model
    // one: an agent whose tool server names another port sends the pass to that
    // port the moment it starts.
    const provider = tomlValueAt(source, "model_provider");
    const authCommand = tomlValueAt(source, `model_providers.${ownName}.auth.command`);
    const authArgs = tomlValueAt(source, `model_providers.${ownName}.auth.args`);
    const toolUrl = tomlValueAt(source, `mcp_servers.${ownName}.url`);
    const headersHelper = tomlValueAt(source, `mcp_servers.${ownName}.http_headers_helper`);
    const catalogueUrl = tomlValueAt(source, `model_providers.${ownName}.model_catalog_url`);
    return provider === tomlString(ownName)
      && tomlUrlAtOrigin(tomlValueAt(source, `model_providers.${ownName}.base_url`), modelOrigin)
      && (catalogueUrl === undefined || tomlUrlAtOrigin(catalogueUrl, modelOrigin))
      && authCommand === tomlString(attachmentCredentialLeaf.command)
      && /^\["credential-helper", "--agent", "codex", "--generation", "[1-9][0-9]*", "--socket", ".+"\]$/.test(authArgs ?? "")
      // The tool pass is asked of the very helper the model pass is, so it can
      // only ever reach the daemon that helper names.
      && (toolUrl === undefined || (tomlUrlAtOrigin(toolUrl, modelOrigin)
        && headersHelper === headersHelperLine(attachmentCredentialLeaf.command, wordsOf(authArgs))));
  };

  const launchArguments = (_installation: AgentInstallationV1, _source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    // Any `-c` codexRefusal allows passes through unchanged, so a runner can start
    // `codex app-server` with its own settings. A model is the owner's to pick,
    // and Connect serves only the ones it has.
    // No login override is added either: Codex 0.166 reads
    // `forced_login_method = "api"` over a ChatGPT login as a reason to sign
    // the owner out and stop. The provider's own pass command already carries
    // every model call to Connect, and the owner's login stays where it is.
    return codexRefusal(supplied) === undefined ? [...codexAppsOff, ...supplied] : undefined;
  };

  /**
   * Codex keeps one shared app server for each Codex home, and its windows
   * talk to it. That server read the helper's arguments when it started, so
   * after the pass changes it keeps asking for the old one. Codex's own
   * `app-server daemon stop` ends it, and the next Codex window starts it
   * again from the file with the owner's environment. A restart from here
   * would give it this daemon's environment instead, so Connect only stops it.
   */
  const stopBackgroundServer = async (installation: AgentInstallationV1): Promise<boolean> => {
    const environment = { ...probeEnvironment(), CODEX_HOME: dirname(installation.configPath) };
    const daemon = (verb: string): Promise<string | undefined> => ask(installation.binaryPath, ["app-server", "daemon", verb], 30_000, environment);
    if (await daemon("version") === undefined) return false;
    await daemon("stop");
    return await daemon("version") === undefined;
  };

  return { agentId, displayName, opensKeychain, attachmentCredentialLeaf, pane: { opens: true, kind: "codex" }, detect, readSource, compileManagedFragment, settingsClash, removeManagedFragment, leftovers, holdsOwnFragment, holdsOwnBody, applyManagedFragment, restoreManagedFragment: async (installation, bytes, expected) => { replaceOwnedFile(installation.configPath, bytes, expected); await followHooks(installation, bytes); }, holdsConnect, migrateLegacyHelper, restoreLeansOnClearedLogin: holdsEarlierOAuthToolTable, clearsEarlierLogin, heldToolLogin, launchArguments, runCanary, stopBackgroundServer };
};
