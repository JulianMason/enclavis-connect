/**
 * Finding and asking an agent's own command line binary.
 *
 * Every adapter has to answer the same two questions before it touches a file:
 * where the binary is, and which version it is. The answers are the same shape
 * for all of them, so they are written once here rather than once per agent.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * What a binary gets to see when Connect only wants its version.
 *
 * The daemon holds the owner's keys in its own environment. A binary Connect
 * merely found on this machine is not one it trusts, so it is asked in an
 * environment of three plain values and nothing else.
 */
export const probeEnvironment = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: homedir(),
  TMPDIR: tmpdir(),
});

export const versionOf = (text: string): readonly number[] | undefined => {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return found === null ? undefined : [Number(found[1]), Number(found[2]), Number(found[3])];
};

export const atLeast = (version: readonly number[], floor: readonly number[]): boolean => {
  for (let part = 0; part < 3; part += 1) {
    const left = version[part] ?? 0;
    const right = floor[part] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
};

/** The first runnable file of this name on a search path. */
export const onPath = (name: string, searchPath: string): string | undefined => {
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
export const ask = (binaryPath: string, args: readonly string[], budgetMs: number, environment?: NodeJS.ProcessEnv): Promise<string | undefined> =>
  new Promise((resolve) => {
    let printed = "";
    let done = false;
    const finish = (value: string | undefined): void => { if (!done) { done = true; clearTimeout(clock); resolve(value); } };
    const child = spawn(binaryPath, [...args], { stdio: ["ignore", "pipe", "pipe"], ...(environment === undefined ? {} : { env: environment }) });
    const clock = setTimeout(() => { child.kill("SIGKILL"); finish(undefined); }, budgetMs);
    clock.unref();
    child.stdout.on("data", (chunk: Buffer) => { if (printed.length < 4096) printed += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { if (printed.length < 4096) printed += chunk.toString("utf8"); });
    child.on("error", () => finish(undefined));
    child.on("close", (code) => finish(code === 0 ? printed : undefined));
  });
