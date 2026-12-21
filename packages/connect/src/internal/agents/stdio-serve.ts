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

// Split only on LF (U+2028 can occur inside JSON). Buffer fragments instead of
// repeatedly flattening and rescanning a large Codex thread on every pipe read.
export const readJsonLines = (child: ChildProcess, heard: (value: JsonRecord) => void): void => {
  const fragments: Buffer[] = [];
  let bytes = 0;
  const output = child.stdout!;
  const receive = (chunk: Buffer): void => {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start);
      const part = chunk.subarray(start, lf === -1 ? chunk.length : lf);
      bytes += part.length;
      if (bytes > 32 * 1024 * 1024 || fragments.length >= 8192) {
        // A partial RPC record cannot be dispatched or matched safely.
        fragments.length = 0;
        output.off("data", receive);
        void end(child);
        return;
      }
      if (lf === -1) { fragments.push(part); return; }
      start = lf + 1;
      const line = fragments.length ? Buffer.concat([...fragments, part], bytes) : part;
      fragments.length = 0;
      bytes = 0;
      let record: unknown;
      try { record = JSON.parse(line.toString("utf8")); } catch { continue; }
      if (typeof record === "object" && record !== null && !Array.isArray(record)) heard(record as JsonRecord);
    }
  };
  output.on("data", receive);
};

/** One running child: send a record, or ask and wait for the answer that names the same id. */
export interface StdioLink {
  /** Keep this child for a running turn, without starting a new one during shutdown. */
  retain(): () => void;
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

const startChild = async (options: StdioOptions, retain: StdioLink["retain"]): Promise<{ readonly link: StdioLink; readonly child: ChildProcess } | undefined> => {
  await stopLeftOver(options.file);
  const launch = await options.launch();
  if (launch === undefined) return undefined;
  const environment = probeEnvironment();
  // Its own process group, so stopping it also stops what it started.
  const child = spawn(launch.binary, [...launch.args], { cwd: launch.cwd, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"], env: { ...environment, ...launch.env, PATH: [dirname(launch.binary), environment.PATH].join(delimiter) } });
  const started = new Promise<boolean>((resolve) => { child.once("spawn", () => resolve(true)); child.once("error", () => resolve(false)); child.once("exit", () => resolve(false)); });
  const pid = child.pid;
  const asked = new Map<string, { resolve(record: JsonRecord): void; reject(error: Error): void }>();
  let gone = false;
  const link: StdioLink = {
    retain,
    send: (record) => { if (!gone) child.stdin!.write(`${JSON.stringify(record)}\n`); },
    ask: (record, signal) => new Promise((resolve, reject) => {
      if (gone) { reject(new Error("ended")); return; }
      if (signal?.aborted) { reject(new Error("stopped")); return; }
      const id = randomUUID();
      const release = (): void => { asked.delete(id); signal?.removeEventListener("abort", stop); };
      const stop = (): void => { release(); reject(new Error("stopped")); };
      signal?.addEventListener("abort", stop, { once: true });
      asked.set(id, {
        resolve: (answer) => { release(); resolve(answer); },
        reject: (error) => { release(); reject(error); },
      });
      try { link.send({ ...record, id }); } catch (error) { release(); reject(error); }
    }),
  };
  const forget = (): void => {
    void readFile(options.file, "utf8").then((text) => (JSON.parse(text) as { pid?: number }).pid === pid ? rm(options.file, { force: true }) : undefined).catch(() => undefined);
  };
  child.once("exit", () => {
    gone = true;
    for (const waiting of asked.values()) waiting.reject(new Error("ended"));
    options.ended(link);
    forget();
  });
  child.stdin!.on("error", () => { if (!gone && pid !== undefined) void end(child); });
  readJsonLines(child, (record) => {
    if (gone) return;
    const id = typeof record.id === "string" ? record.id : undefined;
    const waiting = id === undefined ? undefined : asked.get(id);
    if (id !== undefined && waiting !== undefined && options.answers(record, id)) { waiting.resolve(record); return; }
    options.heard(record, link);
  });
  // Watch for exit before the asynchronous process inspection and PID file write.
  if (!await started || gone || pid === undefined) return undefined;
  try {
    const identity = await seen(pid);
    if (gone) return undefined;
    if (identity !== undefined) await writeFile(options.file, JSON.stringify({ pid, ...identity }), { mode: 0o600 });
    if (gone) { forget(); return undefined; }
    await options.ready?.(link);
  } catch { await end(child); return undefined; }
  return gone ? undefined : { link, child };
};

export const createStdioServe = (options: StdioOptions): StdioServe => {
  let running: ReturnType<typeof startChild> | undefined;
  let idle: NodeJS.Timeout | undefined;
  let failedAt = 0;
  let ending: Promise<unknown> = Promise.resolve();
  const stop = async (): Promise<void> => {
    clearTimeout(idle);
    const was = running;
    running = undefined;
    ending = Promise.all([ending, was?.then((held) => held === undefined ? undefined : end(held.child)).catch(() => undefined)]).then(() => undefined);
    await ending;
  };
  const start = (): ReturnType<typeof startChild> => {
    let holders = 0;
    const retain = (): (() => void) => {
      holders++;
      if (running === started) clearTimeout(idle);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--holders || running !== started) return;
        idle = setTimeout(stop, idleMs);
        idle.unref();
      };
    };
    const started = ending.then(() => startChild(options, retain)).catch(() => undefined);
    void started.then(held => held?.child.once("exit", () => {
      if (running !== started) return;
      clearTimeout(idle);
      running = undefined;
    }));
    return started;
  };
  return {
    hold: async () => {
      // A harness that would not start is not tried again for a minute, so a phone that listens does not start it every two seconds.
      if (running === undefined && Date.now() - failedAt < retryMs) return undefined;
      running ??= start();
      const started = running;
      const held = await started;
      if (running !== started) return undefined;
      if (held === undefined) { failedAt = Date.now(); running = undefined; return undefined; }
      return { link: held.link, release: held.link.retain() };
    },
    stop,
  };
};
