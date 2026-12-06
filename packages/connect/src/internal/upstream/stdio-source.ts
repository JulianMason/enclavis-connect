import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { OutboundResponse } from "./http-request.js";

/**
 * A local MCP server that speaks over its own stdin and stdout.
 *
 * The source names one absolute program, its exact arguments and the digest
 * the owner approved. Nothing is looked up on a PATH and no shell runs it, so
 * the program that starts is the program that was imported, or none starts.
 * Its environment holds only what was imported with it. When an argument
 * names a script file, as for node or python, that file's digest is pinned
 * too, since the script is the program that really runs.
 */
export interface StdioSourceV1 {
  readonly command: string;
  readonly args: readonly string[];
  readonly sha256: string;
  readonly script?: { readonly arg: number; readonly sha256: string };
}

const prefix = "stdio:";
const maximumSourceLength = 2048;
const maximumLineBytes = 1024 * 1024;

export const stdioSource = ({ command, args, sha256, script }: StdioSourceV1): string => `${prefix}${JSON.stringify({ command, args, sha256, ...(script === undefined ? {} : { script: { arg: script.arg, sha256: script.sha256 } }) })}`;

export const parseStdioSource = (source: string): StdioSourceV1 | undefined => {
  if (!source.startsWith(prefix) || source.length > maximumSourceLength) return undefined;
  let value: unknown;
  try { value = JSON.parse(source.slice(prefix.length)); } catch { return undefined; }
  const held = value as Partial<StdioSourceV1> | null;
  if (typeof held !== "object" || held === null || typeof held.command !== "string" || !isAbsolute(held.command) || !Array.isArray(held.args) || held.args.some((arg) => typeof arg !== "string") || typeof held.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(held.sha256)) return undefined;
  const script = held.script;
  if (script !== undefined && (typeof script !== "object" || script === null || !Number.isInteger(script.arg) || script.arg < 0 || script.arg >= held.args.length || typeof script.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(script.sha256))) return undefined;
  return { command: held.command, args: held.args, sha256: held.sha256, ...(script === undefined ? {} : { script: { arg: script.arg, sha256: script.sha256 } }) };
};

export const fileSha256 = async (path: string): Promise<string> => createHash("sha256").update(await readFile(path)).digest("hex");
/** Where an argument points, from the folder the program starts in. */
const argumentPath = (arg: string): string => resolve(process.env.HOME ?? "/", arg);
/** The first argument that is a file on this Mac, with its digest, or nothing. */
export const scriptPin = async (args: readonly string[]): Promise<StdioSourceV1["script"]> => {
  for (const [arg, value] of args.entries()) if (await stat(argumentPath(value)).then((found) => found.isFile(), () => false)) return { arg, sha256: await fileSha256(argumentPath(value)) };
  return undefined;
};

/** The program and its script as they are on this Mac now, or nothing when the program is not here. */
export const pinStdio = async (command: string, args: readonly string[]): Promise<StdioSourceV1 | undefined> => {
  const sha256 = await fileSha256(command).catch(() => undefined);
  if (sha256 === undefined) return undefined;
  const script = await scriptPin(args);
  return { command, args, sha256, ...(script === undefined ? {} : { script }) };
};

/** A package runner fetches what it starts. Connect pins the runner, so only an exact version keeps the package the same.
 * ponytail: the first plain word after the runner is taken as the package; read each runner's options if that misleads. */
export const fetchesUnpinned = (program: string, args: readonly string[]): boolean => {
  const name = basename(program);
  const rest = ["npx", "bunx", "uvx"].includes(name) ? args : (name === "pipx" && args[0] === "run") || (["pnpm", "yarn"].includes(name) && args[0] === "dlx") || (name === "bun" && args[0] === "x") ? args.slice(1) : undefined;
  const spec = rest?.find((arg) => !arg.startsWith("-"));
  return rest !== undefined && (spec === undefined || !/(?:.@|==)v?\d+\.\d+\.\d+(?:[-+][\w.]+)?$/.test(spec));
};
export const UNPINNED_NOTE = "Connect cannot pin the package this downloads, so a newer release can run without a check.";

/** The imported environment. Only string values are carried, and only these. */
export const environmentOf = (secret: string | undefined): Record<string, string> => {
  if (secret === undefined) return {};
  try {
    const value = JSON.parse(secret) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch { return {}; }
};

/** True for an environment a person typed: at least one NAME, each with a string value. */
export const isStdioEnvironment = (secret: string | undefined): boolean => {
  const names = Object.keys(environmentOf(secret));
  return names.length > 0 && names.length === Object.keys(JSON.parse(secret!) as object).length && names.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
};

export interface StdioSession {
  send(payload: Record<string, unknown>, id: number | undefined, budgetMs: number): Promise<OutboundResponse>;
  /** True once the program has said its tool list changed. */
  toolsChanged(): boolean;
  close(): void;
}

/** Every running child, by the source it serves, so none outlives the daemon or its connection. */
const running = new Map<ChildProcess, string>();
process.once("exit", () => { for (const child of running.keys()) child.kill(); });

/** Stops the children still serving a source whose connection has ended. */
export const stopStdioSource = (source: string): void => { for (const [child, held] of running) if (held === source) child.kill(); };

// ponytail: one child per conversation, as HTTP opens one session per call; keep a supervised child if startup time matters.
export const openStdio = async (source: string, secret: string | undefined): Promise<StdioSession> => {
  const parsed = parseStdioSource(source);
  if (parsed === undefined) throw new Error("the local tool source is not valid");
  const digest = await fileSha256(parsed.command).catch(() => undefined);
  if (digest === undefined) throw new Error(`the local tool program ${parsed.command} is not on this Mac any more`);
  if (digest !== parsed.sha256) throw new Error("the local tool program changed after it was imported");
  if (parsed.script !== undefined) {
    const script = argumentPath(parsed.args[parsed.script.arg]!);
    const held = await fileSha256(script).catch(() => undefined);
    if (held === undefined) throw new Error(`the local tool program ${script} is not on this Mac any more`);
    if (held !== parsed.script.sha256) throw new Error("the local tool program changed after it was imported");
  }
  const child = spawn(parsed.command, [...parsed.args], {
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
    cwd: process.env.HOME ?? "/",
    env: { PATH: `${dirname(parsed.command)}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", ...environmentOf(secret) },
  });
  running.set(child, source);
  const waiting = new Map<number, { readonly resolve: (line: string) => void; readonly reject: (error: Error) => void }>();
  let failure: Error | undefined;
  const failAll = (error: Error): void => { failure ??= error; for (const entry of waiting.values()) entry.reject(failure); waiting.clear(); };
  child.on("error", failAll);
  child.stdin.on("error", failAll);
  child.on("exit", () => { running.delete(child); failAll(new Error("the local tool program stopped")); });
  let buffered = "";
  let toolsChanged = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    if (buffered.length > maximumLineBytes) { child.kill(); failAll(new Error("the local tool program answered more than this call accepts")); return; }
    let end: number;
    while ((end = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      let message: { id?: unknown; method?: unknown };
      try { message = JSON.parse(line) as typeof message; } catch { continue; }
      if (message.method === "notifications/tools/list_changed") toolsChanged = true;
      const id = message.id;
      if (typeof id !== "number") continue;
      waiting.get(id)?.resolve(line);
      waiting.delete(id);
    }
  });
  return {
    toolsChanged: () => toolsChanged,
    send: (payload, id, budgetMs) => new Promise((resolve, reject) => {
      if (failure !== undefined) { reject(failure); return; }
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      if (id === undefined) { resolve({ status: 202, headers: {}, body: "" }); return; }
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error("the local tool program did not answer in time")); }, budgetMs);
      waiting.set(id, {
        resolve: (line) => { clearTimeout(timer); resolve({ status: 200, headers: { "content-type": "application/json" }, body: line }); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
    }),
    close: () => { child.stdin.end(); child.kill(); },
  };
};
