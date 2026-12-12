/**
 * Finding and asking an agent's own command line binary.
 *
 * Every adapter has to answer the same two questions before it touches a file:
 * where the binary is, and which version it is. The answers are the same shape
 * for all of them, so they are written once here rather than once per agent.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";

/**
 * What a binary gets to see when Connect only wants its version.
 *
 * The daemon holds the owner's keys in its own environment. A binary Connect
 * merely found on this machine is not one it trusts, so it is asked in an
 * environment of three plain values and nothing else.
 */
export const probeEnvironment = (): NodeJS.ProcessEnv => ({
  // launchd does not inherit the owner's shell PATH. Keep the executable
  // search and the probe's interpreter lookup aligned: Homebrew's Node-backed
  // shims commonly use `#!/usr/bin/env node` and cannot report a version
  // unless their bin directory is also visible to `env`.
  PATH: [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter((value): value is string => value !== undefined && value.length > 0).join(delimiter),
  HOME: homedir(),
  TMPDIR: tmpdir(),
  // Windows programs need their system folder to start, and read the home folder from USERPROFILE.
  ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", USERPROFILE: homedir() } : {}),
});

export const versionOf = (text: string): readonly number[] | undefined => {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return found === null ? undefined : [Number(found[1]), Number(found[2]), Number(found[3])];
};

/** The versions Connect has run, said as the owner reads them. */
export const provedWindow = (from: readonly number[], below: readonly number[]): string => `${from.join(".")} or later, below ${below.join(".")}`;
/** The versions in a proved window, read back from the words provedWindow wrote. */
export const provedBounds = (range: string): { readonly from: readonly number[]; readonly below: readonly number[] } | undefined => {
  const [from, below] = range.split(" or later, below ").map(versionOf);
  return from === undefined || below === undefined ? undefined : { from, below };
};
export const atLeast = (version: readonly number[], floor: readonly number[]): boolean => {
  for (let part = 0; part < 3; part += 1) {
    const left = version[part] ?? 0;
    const right = floor[part] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
};

/** Newest first, so the Node a person uses today wins over an old one. */
const nvmBins = (home: string): string[] => {
  const root = join(home, ".nvm", "versions", "node");
  try { return readdirSync(root).sort((left, right) => right.localeCompare(left, undefined, { numeric: true })).map((version) => join(root, version, "bin")); } catch { return []; }
};

/** Where version managers and package managers put a person's command line tools. */
const homeBins = (home: string): string[] => [
  join(home, ".local", "bin"), join(home, ".cargo", "bin"), join(home, ".bun", "bin"), join(home, ".npm-global", "bin"),
  join(home, ".volta", "bin"), join(home, "Library", "pnpm"), join(home, ".local", "share", "pnpm"), ...nvmBins(home),
  join(home, ".asdf", "shims"), join(home, ".local", "share", "mise", "shims"),
];

/** A HOME that is not the account's own, as a scratch or test service runs under. */
const disposableHome = (): boolean => { try { return homedir() !== userInfo().homedir; } catch { return false; } };

/** The first runnable file of this name on a search path. */
export const onPath = (name: string, searchPath: string, isolated = process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH !== undefined): string | undefined => {
  // Production launchd does not read the owner's shell profile, so it searches
  // ordinary user and package-manager bins after its configured PATH. A test
  // service must not escape its disposable PATH and discover user agents: it
  // reads the home folders only when its home is a disposable one.
  const folders = isolated
    ? [...searchPath.split(delimiter), ...(disposableHome() ? homeBins(homedir()) : [])]
    : [...searchPath.split(delimiter), ...(process.env.PNPM_HOME ? [process.env.PNPM_HOME] : []), ...homeBins(homedir()), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  for (const folder of new Set(folders)) {
    if (folder.length === 0) continue;
    // ponytail: on Windows only the program itself (name.exe) is run. An npm .cmd shim needs a shell, which Connect never starts.
    const candidate = join(folder, process.platform === "win32" ? `${name}.exe` : name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { continue; }
  }
  return undefined;
};

/**
 * Stops a program Connect started in its own process group, and every program it started.
 * An npm launcher such as Grok's runs the real program as its child, which outlives the launcher otherwise.
 */
export const stopAll = (child: ChildProcess): void => {
  // ponytail: on Windows only the program itself stops; `taskkill /T` would reach its children too.
  if (process.platform !== "win32" && child.pid !== undefined) { try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* the group has ended */ } }
  child.kill("SIGKILL");
};

/** Probes still running. Each has its own process group, so neither the daemon's exit nor launchd ends them. */
const running = new Set<ChildProcess>();

/** Ends every probe still running, as the daemon exits. A probe a stop gave up on would otherwise keep writing in HOME after Connect is gone. */
export const stopProbes = (): void => { for (const child of running) stopAll(child); };

/** Runs a command and gives back what it printed, or nothing when it would not run. */
export const ask = (binaryPath: string, args: readonly string[], budgetMs: number, environment?: NodeJS.ProcessEnv): Promise<string | undefined> =>
  new Promise((resolve) => {
    let printed = "";
    let done = false;
    const finish = (value: string | undefined): void => { if (!done) { done = true; clearTimeout(clock); resolve(value); } };
    // A tool from nvm or volta starts with `#!/usr/bin/env node`, so its own folder goes first on PATH.
    const env = environment === undefined ? undefined : { ...environment, PATH: [dirname(binaryPath), environment.PATH].filter(Boolean).join(delimiter) };
    // Its own process group, so a time limit stops the launcher and the program it started together.
    const child = spawn(binaryPath, [...args], { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", ...(env === undefined ? {} : { env }) });
    running.add(child);
    const clock = setTimeout(() => { stopAll(child); finish(undefined); }, budgetMs);
    clock.unref();
    child.stdout.on("data", (chunk: Buffer) => { if (printed.length < 4096) printed += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { if (printed.length < 4096) printed += chunk.toString("utf8"); });
    child.on("error", () => { running.delete(child); finish(undefined); });
    child.on("close", (code) => { running.delete(child); finish(code === 0 ? printed : undefined); });
  });

/** Removes a canary's own folder. A harness stopped at its time limit can still hold the folder on
 *  Windows for a moment after the kill, so the removal retries without blocking the daemon, and a
 *  folder it still cannot remove stays in the temporary folder rather than replacing the report. */
export const removeCanaryFolder = (folder: string): Promise<void> =>
  rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
