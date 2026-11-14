import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { toolCanaryArguments, type AgentAdapter, type AgentInstallationV1, type AgentLaunchEnvironmentV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalV1, type ManagedRemovalOptionsV1 } from "../agent-adapter.js";
import { ask, atLeast, onPath, probeEnvironment, versionOf } from "./agent-binary.js";
import { readOwnedFile, replaceOwnedFile } from "./owned-file.js";
import { packagedHelperCommand } from "../attachment-credentials.js";
import { holdsTomlFragment, stripTomlFragment, tomlString, tomlUrlAtOrigin, tomlUrlOnThisMachine, tomlValueAt, writeTomlFragment } from "./toml-fragment.js";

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
const helperCommandShape = (value: string): boolean => /^\/[^\0]* credential-helper --agent codex --generation [1-9][0-9]* --socket \/[^\0]* --format http-headers$/.test(value);
/**
 * Codex otherwise gives an existing ChatGPT session transport priority over a
 * configured custom provider. These process-local overrides make its own
 * provider contract authoritative without changing the owner's login state.
 */
const providerModeArguments = ["-c", 'forced_login_method = "api"', "-c", 'preferred_auth_method = "apikey"'] as const;
/** The canary copies the owner's file, effort included. A one word test call needs no deep thought. */
const canaryEffortArguments = ["-c", 'model_reasoning_effort = "low"'] as const;
/**
 * The lines Connect writes into this file, named rather than matched.
 *
 * Detach gives back what Connect put there. Knowing that by name is what lets
 * it refuse a marked block holding anything else, instead of deleting a line
 * the owner wrote between markers they typed themselves.
 */
const ours = {
  keys: ["model_provider", "model"],
  tables: [
    { name: `model_providers.${ownName}`, keys: ["name", "base_url", "wire_api", "requires_openai_auth", "model_catalog_url"] },
    { name: `model_providers.${ownName}.auth`, keys: ["command", "args", "refresh_interval_ms"] },
    { name: `mcp_servers.${ownName}`, keys: ["url", "oauth_resource"] },
    { name: `mcp_servers.${ownName}.oauth`, keys: ["client_id", "callback_url"] },
  ],
} as const;
const legacyOurs = {
  keys: ["model_provider", "model"],
  tables: [
    { name: `model_providers.${ownName}`, keys: ["name", "base_url", "wire_api", "requires_openai_auth", "model_catalog_url"] },
    { name: `model_providers.${ownName}.auth`, keys: ["command", "args", "refresh_interval_ms"] },
    { name: `mcp_servers.${ownName}`, keys: ["url", "bearer_token_env_var", "default_tools_approval_mode"] },
  ],
} as const;
/**
 * The first version this fragment was proved against by running the real binary.
 *
 * Earlier versions read `wire_api = "chat"`, which 0.145.0 refuses outright.
 * That break is the reason a floor exists at all: a file that suits one version
 * can stop a whole agent from starting on another.
 */
const provedFrom = [0, 145, 0] as const;
/** Past this, the file format is not one Connect has run. */
const provedBelow = [1, 0, 0] as const;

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
  ...(process.env.ENCLAVIS_CONNECT_DATA_DIR === undefined ? {} : { ENCLAVIS_CONNECT_DATA_DIR: process.env.ENCLAVIS_CONNECT_DATA_DIR }),
  ...(process.env.ENCLAVIS_CONNECT_SOCKET === undefined ? {} : { ENCLAVIS_CONNECT_SOCKET: process.env.ENCLAVIS_CONNECT_SOCKET }),
  // Codex's process-local API mode consults this before it will honour a
  // command-auth custom provider. The value is Connect's short-lived local
  // pass, never an upstream OpenAI key.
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
    if (version === undefined) return { agentId, displayName, binaryPath, binaryVersion: "unknown", configPath, supported: false };
    return {
      agentId,
      displayName,
      binaryPath,
      binaryVersion: version.join("."),
      configPath,
      supported: atLeast(version, provedFrom) && !atLeast(version, provedBelow),
    };
  };

  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);

  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const modelKey = tomlString(surface.modelKey);
    const modelOrigin = tomlString(`${surface.modelOrigin}/v1`);
    const catalogueUrl = tomlString(`${surface.modelOrigin}/v1/models`);
    const toolUrl = surface.toolUrl === undefined ? undefined : tomlString(surface.toolUrl);
    if (modelKey === undefined || modelOrigin === undefined || catalogueUrl === undefined || helperCommand === undefined || surface.credentialLeaf?.command === undefined || (surface.toolUrl !== undefined && surface.mcpOAuth === undefined)) return undefined;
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
        `command = "${surface.credentialLeaf.command}"`,
        `args = [${(surface.credentialLeaf.args ?? []).map((value) => `"${value}"`).join(", ")}]`,
        "refresh_interval_ms = 0",
        ...(toolUrl === undefined ? [] : [
          "",
          `[mcp_servers.${ownName}]`,
          `url = ${toolUrl}`,
          `oauth_resource = ${toolUrl}`,
          "",
          `[mcp_servers.${ownName}.oauth]`,
          `client_id = ${tomlString(surface.mcpOAuth!.clientId)}`,
          `callback_url = ${tomlString(surface.mcpOAuth!.callbackUrl)}`,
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
        "Sends Codex to Connect for models. Every model you have on in Connect is in Codex's model list.",
        "Adds a model provider called enclavis-connect, pointing at Connect on this machine.",
        ...(toolUrl === undefined ? ["Leaves tools unconfigured until you explicitly add them."] : ["Adds a tool server called enclavis-connect, pointing at Connect on this machine."]),
        namesPick
          ? "Your own model is not one Connect serves, and Codex must name one, so Codex starts on Connect's default model. Your model line is set aside as a comment and put back when you detach."
          : ownerLine === undefined ? "Names no model. Codex starts on the first model in Connect's list until you pick another." : "Keeps your own model line, because Connect serves that model.",
        "Sets your own model provider line aside as a comment, and puts it back when you detach.",
        "Holds no key. Codex reads its active credential through Connect's native auth command.",
      ],
    };
  };

  const removeManagedFragment = (_installation: AgentInstallationV1, source: string | undefined, options: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => {
    let bytes = stripTomlFragment(source, ours);
    if (bytes === undefined) bytes = stripTomlFragment(source, legacyOurs);
    if (bytes === undefined) return undefined;
    return {
      // A file holding nothing but what Connect put there is not a file the
      // owner had, so taking Connect out takes it with them. A file they
      // already had stays, even when it is empty: an empty file of their own
      // and no file at all are not the same thing to put back.
      bytes: bytes.trim().length === 0 && !options.fileExistedBefore ? undefined : bytes,
      redactedChanges: ["Takes out the enclavis-connect provider and tool server.", "Puts back your own model lines exactly as they were."],
    };
  };

  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => {
    replaceOwnedFile(installation.configPath, bytes, expected);
  };

  const runCanary = async (request: CanaryRequestV1, kind: CanaryKindV1): Promise<CanaryReportV1> => {
    // A working directory of its own, with none of the owner's files in it. The
    // canary is a probe, not a session, and it reads nothing it was not given.
    const workDir = mkdtempSync(join(tmpdir(), "enclavis-connect-canary-"));
    const codexHome = mkdtempSync(join(workDir, "codex-home-"));
    try {
      writeFileSync(join(codexHome, "config.toml"), readFileSync(request.installation.configPath), { mode: 0o600 });
    } catch {
      rmSync(workDir, { recursive: true, force: true });
      return { ran: false, detail: "the agent configuration could not be staged for the canary" };
    }
    try {
      if (kind === "tool" && request.surface.mcpOAuth !== undefined) {
        const login = await new Promise<{ ran: boolean; detail: string }>((resolve) => {
          let stderr = "";
          const child = spawn(request.installation.binaryPath, ["mcp", "login", ownName], { stdio: ["ignore", "ignore", "pipe"], env: canaryEnvironment(codexHome, request), cwd: workDir });
          const clock = setTimeout(() => { child.kill("SIGKILL"); resolve({ ran: false, detail: failureDetail("Codex MCP login did not finish in time", stderr, request.grantToken) }); }, request.budgetMs);
          clock.unref?.();
          child.stderr.on("data", (chunk: Buffer | string) => { if (stderr.length < 4_096) stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length); });
          child.on("error", () => { clearTimeout(clock); resolve({ ran: false, detail: failureDetail("Codex MCP login would not start", stderr, request.grantToken) }); });
          child.on("close", (code) => { clearTimeout(clock); resolve({ ran: code === 0, detail: failureDetail(`Codex MCP login finished with code ${String(code ?? -1)}`, stderr, request.grantToken) }); });
        });
        if (!login.ran) return login;
      }
      const exec = (effort: readonly string[], budgetMs: number) => new Promise<{ ran: boolean; detail: string; turnedDown?: boolean }>((resolve) => {
        let done = false;
        const finish = (value: { ran: boolean; detail: string; turnedDown?: boolean }): void => { if (!done) { done = true; clearTimeout(clock); resolve(value); } };
        let stderr = "";
        const prompt = kind === "tool" && request.surface.toolInvocation !== undefined
          ? `Use the attached Enclavis Connect MCP tool named invoke now with these exact JSON arguments: ${JSON.stringify(toolCanaryArguments(request))}. Do not merely describe it. After it returns, reply with the single word ok.`
          : "Reply with the single word ok.";
        const canaryOptions = kind === "tool"
          ? [
            "--ephemeral",
            "--approve-for-me",
          ]
          : ["--ephemeral", "--sandbox", "read-only"];
        const child = spawn(
          request.installation.binaryPath,
          ["exec", ...providerModeArguments, ...effort, "--skip-git-repo-check", ...canaryOptions, "-m", request.surface.modelKey, "-C", workDir, prompt],
          { stdio: ["ignore", "ignore", "pipe"], env: canaryEnvironment(codexHome, request), cwd: workDir },
        );
        const clock = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: failureDetail("the agent did not finish in the time allowed", stderr, request.grantToken) }); }, budgetMs);
        clock.unref?.();
        child.stderr.on("data", (chunk: Buffer | string) => {
          if (stderr.length < 4_096) stderr += chunk.toString("utf8").slice(0, 4_096 - stderr.length);
        });
        child.on("error", () => finish({ ran: false, detail: failureDetail("the agent would not start", stderr, request.grantToken) }));
        // The canary's result is still decided by what connectd witnessed. Its
        // bounded stderr is only a redacted diagnosis when the probe fails.
        child.on("close", (code) => finish({ ran: true, detail: failureDetail(`the agent ran and finished with code ${String(code ?? -1)}`, stderr, request.grantToken), turnedDown: code !== 0 && /unexpected status (400|422)\b/.test(stderr) }));
      });
      // A provider that refuses the request with the low effort (Codex prints its
      // status) gets it once more as the owner's file sets it, when the time
      // left is at least what the first try took. A timeout is not a refusal.
      const started = Date.now();
      const first = await exec(canaryEffortArguments, request.budgetMs);
      const took = Date.now() - started;
      const printed = first.turnedDown === true && request.budgetMs - took >= took ? await exec([], request.budgetMs - took) : first;
      return { ran: printed.ran, detail: printed.detail };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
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
    const toolResource = tomlValueAt(source, `mcp_servers.${ownName}.oauth_resource`);
    const mcpClientId = tomlValueAt(source, `mcp_servers.${ownName}.oauth.client_id`);
    const mcpCallback = tomlValueAt(source, `mcp_servers.${ownName}.oauth.callback_url`);
    const catalogueUrl = tomlValueAt(source, `model_providers.${ownName}.model_catalog_url`);
    return provider === tomlString(ownName)
      && tomlUrlAtOrigin(tomlValueAt(source, `model_providers.${ownName}.base_url`), modelOrigin)
      && (catalogueUrl === undefined || tomlUrlAtOrigin(catalogueUrl, modelOrigin))
      && authCommand === tomlString(attachmentCredentialLeaf.command)
      && /^\["credential-helper", "--agent", "codex", "--generation", "[1-9][0-9]*", "--socket", ".+"\]$/.test(authArgs ?? "")
      && (toolUrl === undefined || (tomlUrlAtOrigin(toolUrl, modelOrigin)
        && toolResource === toolUrl
        && mcpClientId === tomlString("com.enclavis.connect.codex")
        && /^"http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/callback\/[A-Za-z0-9_-]{16,128}"$/.test(mcpCallback ?? "")));
  };

  const launchArguments = (_installation: AgentInstallationV1, _source: string | undefined, supplied: readonly string[]): readonly string[] | undefined => {
    // `-c` can replace the provider after Connect has issued the pass. Keep the
    // launch route singular rather than handing that pass to an unknown route.
    // A model is the owner's to pick, and Connect serves only the ones it has.
    if (supplied.some((value) => value === "-c" || value === "--config" || value.startsWith("--config="))) return undefined;
    return [...providerModeArguments, ...supplied];
  };

  const launchEnvironment = ({ grantToken }: { readonly grantToken: string }): AgentLaunchEnvironmentV1 => ({ OPENAI_API_KEY: grantToken });

  return { agentId, displayName, attachmentCredentialLeaf, detect, readSource, compileManagedFragment, removeManagedFragment, holdsOwnFragment, holdsOwnBody, applyManagedFragment, holdsConnect, launchArguments, launchEnvironment, runCanary };
};
