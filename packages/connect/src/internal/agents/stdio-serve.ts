/*
 * A harness Connect runs for the phone remote as a child that speaks JSON lines on stdin and
 * stdout: Codex's app-server, Pi's RPC mode. It starts on first use and stops after ten idle
 * minutes or when the switch goes off. Its process is written down in the data folder, so a
 * Connect that crashed stops it on the next start.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { end, seen, stopLeftOver } from "./opencode-serve.js";
import { probeEnvironment } from "./adapters/agent-binary.js";

const idleMs = 10 * 60_000;
const retryMs = 60_000;

export type JsonRecord = Record<string, any>;

/** One running child: send a record, or ask and wait for the answer that names the same id. */
export interface StdioLink {
  send(record: JsonRecord): void;
  ask(record: JsonRecord, signal?: AbortSignal): Promise<JsonRecord>;
}

export interface StdioServe {
  /** The running child, started when needed, held until release. Undefined when the harness is missing or will not start. */
  hold(): Promise<{ readonly link: StdioLink; readonly release: () => void } | undefined>;
  /** Stops the child; done once its process has ended. */
  stop(): Promise<void>;
}

export interface StdioOptions {
  /** Where the child's process is written down. */
  readonly file: string;
  /** The program, its arguments and folder, or undefined when this Mac cannot run it. */
  launch(): Promise<{ readonly binary: string; readonly args: readonly string[]; readonly cwd: string; readonly env?: Record<string, string> } | undefined>;
  /** Whether a record from the child answers the ask with this id. */
  answers(record: JsonRecord, id: string): boolean;
  /** The handshake after the start, when the harness needs one. */
  ready?(link: StdioLink): Promise<void>;
  /** Every record from the child that answers no ask. */
  heard(record: JsonRecord, link: StdioLink): void;
  /** The child ended; asks still waiting fail. */
  ended(link: StdioLink): void;
}

/** Stops every child a crashed Connect left whose file starts with this name. */
export const sweepLeftOver = async (folder: string, prefix: string): Promise<void> => {
  const names = await readdir(folder).catch(() => [] as string[]);
  await Promise.all(names.filter((name) => name.startsWith(prefix) && name.endsWith(".json")).map((name) => stopLeftOver(join(folder, name))));
};

const startChild = async (options: StdioOptions): Promise<{ readonly link: StdioLink; readonly child: ChildProcess } | undefined> => {
  await stopLeftOver(options.file);
  const launch = await options.launch();
  if (launch === undefined) return undefined;
  const environment = probeEnvironment();
  const child = spawn(launch.binary, [...launch.args], { cwd: launch.cwd, stdio: ["pipe", "pipe", "ignore"], env: { ...environment, ...launch.env, PATH: [dirname(launch.binary), environment.PATH].join(delimiter) } });
  const started = new Promise<boolean>((resolve) => { child.once("spawn", () => resolve(true)); child.once("error", () => resolve(false)); child.once("exit", () => resolve(false)); });
  const pid = child.pid;
  const identity = pid === undefined ? undefined : await seen(pid);
  if (pid !== undefined && identity !== undefined) await writeFile(options.file, JSON.stringify({ pid, ...identity }), { mode: 0o600 });
  const asked = new Map<string, { resolve(record: JsonRecord): void; reject(error: Error): void }>();
  let gone = false;
  const link: StdioLink = {
    send: (record) => { if (!gone) child.stdin!.write(`${JSON.stringify(record)}\n`); },
    ask: (record, signal) => new Promise((resolve, reject) => {
      if (gone) { reject(new Error("ended")); return; }
      const id = randomUUID();
      const stop = (): void => { asked.delete(id); reject(new Error("stopped")); };
      signal?.addEventListener("abort", stop, { once: true });
      asked.set(id, { resolve: (answer) => { signal?.removeEventListener("abort", stop); resolve(answer); }, reject });
      link.send({ ...record, id });
    }),
  };
  child.once("exit", () => {
    gone = true;
    for (const waiting of asked.values()) waiting.reject(new Error("ended"));
    asked.clear();
    options.ended(link);
    void readFile(options.file, "utf8").then((text) => (JSON.parse(text) as { pid?: number }).pid === pid ? rm(options.file, { force: true }) : undefined).catch(() => undefined);
  });
  child.stdin!.on("error", () => undefined);
  // Lines end at LF only: a JSON string may hold U+2028, which a line reader would split on.
  let pending = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    for (let at = pending.indexOf("\n"); at !== -1; at = pending.indexOf("\n")) {
      const line = pending.slice(0, at).replace(/\r$/, "");
      pending = pending.slice(at + 1);
      let record: JsonRecord;
      try { record = JSON.parse(line) as JsonRecord; } catch { continue; }
      const id = typeof record.id === "string" ? record.id : undefined;
      const waiting = id === undefined ? undefined : asked.get(id);
      if (id !== undefined && waiting !== undefined && options.answers(record, id)) { asked.delete(id); waiting.resolve(record); continue; }
      options.heard(record, link);
    }
  });
  if (!await started) return undefined;
  try { await options.ready?.(link); } catch { await end(child); return undefined; }
  return { link, child };
};

export const createStdioServe = (options: StdioOptions): StdioServe => {
  let running: ReturnType<typeof startChild> | undefined;
  let holders = 0;
  let idle: NodeJS.Timeout | undefined;
  let failedAt = 0;
  let ending: Promise<unknown> = Promise.resolve();
  const stop = async (): Promise<void> => {
    clearTimeout(idle);
    const was = running;
    running = undefined;
    ending = Promise.all([ending, was?.then((held) => held === undefined ? undefined : end(held.child)).catch(() => undefined)]);
    await ending;
  };
  return {
    hold: async () => {
      // A harness that would not start is not tried again for a minute, so a phone that listens does not start it every two seconds.
      if (running === undefined && Date.now() - failedAt < retryMs) return undefined;
      running ??= ending.then(() => startChild(options)).then((held) => { held?.child.once("exit", () => { if (running === started) running = undefined; }); return held; });
      const started = running;
      const held = await started;
      if (held === undefined) { failedAt = Date.now(); if (running === started) running = undefined; return undefined; }
      holders += 1;
      clearTimeout(idle);
      let released = false;
      return { link: held.link, release: () => { if (released) return; released = true; holders -= 1; if (holders === 0) { idle = setTimeout(stop, idleMs); idle.unref(); } } };
    },
    stop,
  };
};
