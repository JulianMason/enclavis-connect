import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { connectTokenEnvName, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryReportV1, type CanaryRequestV1, type ConnectSurfaceV1, type ManagedFragmentV1, type ManagedRemovalV1, type ManagedRemovalOptionsV1 } from "../agent-adapter.js";
import { holdsTomlFragment, stripTomlFragment, tomlString, tomlUrlAtOrigin, tomlValueAt, writeTomlFragment } from "./toml-fragment.js";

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
    { name: `model_providers.${ownName}`, keys: ["name", "base_url", "wire_api", "env_key"] },
    { name: `mcp_servers.${ownName}`, keys: ["url", "bearer_token_env_var"] },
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
  /** The Codex home directory. `CODEX_HOME` by default, then the owner's `~/.codex`. */
  readonly home?: string;
}

const versionOf = (text: string): readonly number[] | undefined => {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return found === null ? undefined : [Number(found[1]), Number(found[2]), Number(found[3])];
};

const atLeast = (version: readonly number[], floor: readonly number[]): boolean => {
  for (let part = 0; part < 3; part += 1) {
    const left = version[part] ?? 0;
    const right = floor[part] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
};

/** The first runnable file of this name on a search path. */
const onPath = (name: string, searchPath: string): string | undefined => {
  for (const folder of searchPath.split(delimiter)) {
    if (folder.length === 0) continue;
    const candidate = join(folder, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { continue; }
  }
  return undefined;
};

/** Runs a command and gives back what it printed, or nothing when it would not run. */
const ask = (binaryPath: string, args: readonly string[], budgetMs: number): Promise<string | undefined> =>
  new Promise((resolve) => {
    let printed = "";
    let done = false;
    const finish = (value: string | undefined): void => { if (!done) { done = true; clearTimeout(clock); resolve(value); } };
    const child = spawn(binaryPath, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    const clock = setTimeout(() => { child.kill("SIGKILL"); finish(undefined); }, budgetMs);
    clock.unref?.();
    child.stdout.on("data", (chunk: Buffer) => { if (printed.length < 4096) printed += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { if (printed.length < 4096) printed += chunk.toString("utf8"); });
    child.on("error", () => finish(undefined));
    child.on("close", (code) => finish(code === 0 ? printed : undefined));
  });

/**
 * The pass, and nothing else the daemon happens to be holding.
 *
 * A child started here gets a plain environment rather than the daemon's own.
 * The daemon's environment is not an agent's business, and an agent that never
 * sees it cannot pass it on.
 */
const canaryEnvironment = (installation: AgentInstallationV1, request: CanaryRequestV1): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: homedir(),
  TMPDIR: tmpdir(),
  // Points the binary at the exact file Connect changed, so the canary proves
  // that file and not whichever one the environment would otherwise choose.
  CODEX_HOME: dirname(installation.configPath),
  [request.surface.tokenEnvName]: request.grantToken,
});

export const createCodexAdapter = (options: CodexAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const configPath = join(home, "config.toml");

  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("codex", searchPath);
    if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000);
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

  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> =>
    existsSync(installation.configPath) ? readFileSync(installation.configPath, "utf8") : undefined;

  const compileManagedFragment = (installation: AgentInstallationV1, source: string | undefined, surface: ConnectSurfaceV1): ManagedFragmentV1 | undefined => {
    if (!installation.supported) return undefined;
    const modelKey = tomlString(surface.modelKey);
    const modelOrigin = tomlString(`${surface.modelOrigin}/v1`);
    const toolUrl = tomlString(surface.toolUrl);
    const tokenEnvName = tomlString(surface.tokenEnvName);
    if (modelKey === undefined || modelOrigin === undefined || toolUrl === undefined || tokenEnvName === undefined) return undefined;
    const bytes = writeTomlFragment(source, {
      preamble: [`model_provider = "${ownName}"`, `model = ${modelKey}`],
      tables: [
        `[model_providers.${ownName}]`,
        `name = "Enclavis Connect"`,
        `base_url = ${modelOrigin}`,
        // Codex 0.145 refuses the older chat wire, so this is the only dialect
        // that starts. Connect serves it at the same address.
        `wire_api = "responses"`,
        `env_key = ${tokenEnvName}`,
        "",
        `[mcp_servers.${ownName}]`,
        `url = ${toolUrl}`,
        `bearer_token_env_var = ${tokenEnvName}`,
      ],
      ownedTables: ours.tables,
      ownedKeys: ours.keys,
    });
    if (bytes === undefined) return undefined;
    return {
      bytes,
      // Connect's own changes, in the owner's language. No value of theirs is
      // repeated back here, because this text is shown and stored.
      redactedChanges: [
        "Sends Codex to Connect for models, and names the model you chose.",
        "Adds a model provider called enclavis-connect, pointing at Connect on this machine.",
        "Adds a tool server called enclavis-connect, pointing at Connect on this machine.",
        "Sets your own model lines aside as comments, and puts them back when you detach.",
        "Holds no key. Codex reads its pass from its environment when you start it.",
      ],
    };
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
      redactedChanges: ["Takes out the enclavis-connect provider and tool server.", "Puts back your own model lines exactly as they were."],
    };
  };

  const applyManagedFragment = async (installation: AgentInstallationV1, bytes: string | undefined, expected: string | undefined): Promise<void> => {
    // Many owners keep their dotfiles somewhere else and link to them. Renaming
    // over the link would replace the link with a plain file and quietly take
    // the file out of the set they keep, so the real file is what is written.
    //
    // A link whose file is not there points into a set this machine cannot see
    // at the moment. Connect writes nothing rather than turning the owner's
    // link into a plain file of its own and losing where it pointed.
    if (lstatSync(installation.configPath, { throwIfNoEntry: false })?.isSymbolicLink() === true && !existsSync(installation.configPath)) {
      throw new Error("the configuration file is a link to something that is not there");
    }
    const target = existsSync(installation.configPath) ? realpathSync(installation.configPath) : installation.configPath;
    // Where the file lives can be changed as well as what is in it. Both are
    // read again as late as they can be, so a link the owner points somewhere
    // else while Connect is writing is a conflict, not a file overwritten in
    // the wrong place.
    const stillTheSource = (): boolean => (existsSync(installation.configPath) ? realpathSync(installation.configPath) : installation.configPath) === target;
    const read = (): string | undefined => (existsSync(target) ? readFileSync(target, "utf8") : undefined);
    // The owner may have saved this file in the moment since Connect read it.
    // Their work is not Connect's to discard.
    if (read() !== expected) throw new Error("the file changed underneath this write");
    if (bytes === undefined) {
      if (read() !== expected) throw new Error("the file changed underneath this write");
      rmSync(target, { force: true });
      return;
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    // Written beside the target and renamed over it, so an interrupted write
    // leaves the old file whole rather than half of a new one. The bytes are
    // flushed first: a rename that arrives before its contents would leave an
    // empty configuration behind a power cut.
    const beside = `${target}.enclavis-connect.${String(process.pid)}.tmp`;
    const handle = openSync(beside, "w", 0o600);
    try {
      const whole = Buffer.from(bytes, "utf8");
      let written = 0;
      // A filesystem with little room left can take part of a write and say so
      // by the count it returns rather than by failing. A part of a
      // configuration renamed into place is a broken configuration, so every
      // byte is accounted for before anything is put back.
      while (written < whole.byteLength) {
        const wrote = writeSync(handle, whole, written, whole.byteLength - written);
        if (wrote <= 0) throw new Error("this file could not be written whole");
        written += wrote;
      }
      fsyncSync(handle);
    } catch (error) {
      closeSync(handle);
      rmSync(beside, { force: true });
      throw error;
    }
    closeSync(handle);
    // Read once more, as late as this can be read. The owner may have saved
    // their file while Connect was writing its own, and the moment between this
    // and the rename is the whole of the remaining window.
    try {
      if (read() !== expected) throw new Error("the file changed underneath this write");
      if (!stillTheSource()) throw new Error("the file moved underneath this write");
    } catch (error) { rmSync(beside, { force: true }); throw error; }
    try { renameSync(beside, target); }
    catch (error) { rmSync(beside, { force: true }); throw error; }
  };

  const runCanary = async (request: CanaryRequestV1, _kind: CanaryKindV1): Promise<CanaryReportV1> => {
    // A working directory of its own, with none of the owner's files in it. The
    // canary is a probe, not a session, and it reads nothing it was not given.
    const workDir = mkdtempSync(join(tmpdir(), "enclavis-connect-canary-"));
    try {
      const printed = await new Promise<{ ran: boolean; detail: string }>((resolve) => {
        let done = false;
        const finish = (value: { ran: boolean; detail: string }): void => { if (!done) { done = true; clearTimeout(clock); resolve(value); } };
        const child = spawn(
          request.installation.binaryPath,
          ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-C", workDir, "Reply with the single word ok."],
          { stdio: ["ignore", "ignore", "ignore"], env: canaryEnvironment(request.installation, request), cwd: workDir },
        );
        const clock = setTimeout(() => { child.kill("SIGKILL"); finish({ ran: false, detail: "the agent did not finish in the time allowed" }); }, request.budgetMs);
        clock.unref?.();
        child.on("error", () => finish({ ran: false, detail: "the agent would not start" }));
        // What the agent printed is deliberately not read and not reported. It
        // is the owner's content, and it is not evidence: whether this canary
        // passed is decided by what connectd saw arrive.
        child.on("close", (code) => finish({ ran: true, detail: `the agent ran and finished with code ${String(code ?? -1)}` }));
      });
      return printed;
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
    const envKey = tomlValueAt(source, `model_providers.${ownName}.env_key`);
    const bearerEnv = tomlValueAt(source, `mcp_servers.${ownName}.bearer_token_env_var`);
    return provider === tomlString(ownName)
      && tomlUrlAtOrigin(tomlValueAt(source, `model_providers.${ownName}.base_url`), modelOrigin)
      && tomlUrlAtOrigin(tomlValueAt(source, `mcp_servers.${ownName}.url`), modelOrigin)
      && envKey === tomlString(connectTokenEnvName)
      && bearerEnv === tomlString(connectTokenEnvName);
  };

  return { agentId, displayName, detect, readSource, compileManagedFragment, removeManagedFragment, applyManagedFragment, holdsConnect, runCanary };
};
