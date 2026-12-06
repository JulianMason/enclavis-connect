import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { getAsset, isSea } from "node:sea";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getHeapStatistics } from "node:v8";
import { Worker } from "node:worker_threads";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

type ConductorRuntime = typeof import("@enclavis/connect-sdk/conductor");
type ConductorRuntimeManifest = {
  readonly schema: "ConductorRuntimeManifestV1"
  readonly fileName: "conductor-runtime.cjs"
  readonly sha256: string
};

const runtimeFileName = "conductor-runtime.cjs";
const manifestFileName = "conductor-runtime-manifest.json";
let runtime: ConductorRuntime | undefined;
let loading: Promise<ConductorRuntime> | undefined;

export const CODE_RUNNER_UNAVAILABLE = "Connect could not start its code runner. Reinstall Connect.";
/** A short reason for the daemon log; it never carries a path. */
class Unavailable extends Error { constructor(readonly reason: string) { super(reason); } }

const runtimeDirectory = (): string => {
  const configured = process.env.ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR;
  if (configured !== undefined) return configured;
  const executableDirectory = dirname(process.env.ENCLAVIS_CONNECT_SIDECAR ?? process.execPath);
  // The packaged daemon keeps the immutable assets beside its sidecar. Source
  // execution has no sidecar, so use the repository's generated artifacts
  // rather than treating the Node binary's directory as a product runtime.
  return existsSync(join(executableDirectory, manifestFileName))
    ? executableDirectory
    : resolve(connectEnvironment.sourceRoot() ?? process.cwd(), "artifacts");
};

const manifest = (): ConductorRuntimeManifest => {
  let text: string;
  try { text = isSea() ? getAsset(manifestFileName, "utf8") : readFileSync(join(runtimeDirectory(), manifestFileName), "utf8"); } catch { throw new Unavailable("manifest_missing"); }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Unavailable("manifest_invalid"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Unavailable("manifest_invalid");
  const candidate = value as Partial<ConductorRuntimeManifest>;
  if (candidate.schema !== "ConductorRuntimeManifestV1" || candidate.fileName !== runtimeFileName || typeof candidate.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(candidate.sha256)) throw new Unavailable("manifest_invalid");
  return candidate as ConductorRuntimeManifest;
};

const verifiedRuntimePath = (): string => {
  let root: string;
  try { root = realpathSync(resolve(runtimeDirectory())); } catch { throw new Unavailable("runtime_missing"); }
  if (!lstatSync(root).isDirectory()) throw new Unavailable("runtime_missing");
  const expected = join(root, runtimeFileName);
  if (!existsSync(expected) || !lstatSync(expected).isFile()) throw new Unavailable("runtime_missing");
  const real = realpathSync(expected);
  if (real !== expected || dirname(real) !== root) throw new Unavailable("runtime_escapes");
  return real;
};

const SHORT_OF_MEMORY_TEXT = "Connect ran short of memory for this program, so it stopped it. Keep less in memory at once.";
const RUNNER_STOPPED_TEXT = "Connect's code runner stopped, so this program did not finish.";
const errorMessage = (error: unknown): string => error instanceof Error ? error.message.slice(0, 1_024) : String(error).slice(0, 1_024);

/*
 * Each program runs in its own worker with its own heap, so one that keeps
 * too much memory ends alone and every other run, and the daemon, go on. The
 * worker gets no environment and only the three Node modules the bundled
 * TypeScript loads as it starts; it reaches Connect
 * only through the host calls, answered here on the daemon's thread.
 */
const inWorker = (text: string, filename: string): string => `
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
const builtins = new Set(["fs", "path", "os"]);
const require = (id) => { const found = builtins.has(id) ? process.getBuiltinModule(id) : undefined; if (found === undefined) throw Object.assign(new Error("Cannot find module " + id), { code: "MODULE_NOT_FOUND" }); return found; };
const module = { exports: {} };
(function (exports, require, module, __filename, __dirname) {
${text}
})(module.exports, require, module, ${JSON.stringify(filename)}, ${JSON.stringify(dirname(filename))});
const waiting = new Map();
let next = 0;
parentPort.on("message", (message) => {
  if (message.run === undefined) {
    const call = waiting.get(message.answer);
    waiting.delete(message.answer);
    if (message.error === undefined) call.resolve(message.value); else call.reject(Object.assign(new Error(message.error.message), { name: message.error.name }));
    return;
  }
  const host = Object.fromEntries(message.run.operations.map((operation) => [operation, (input) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    parentPort.postMessage({ call: id, operation, input });
  })]));
  module.exports.runConductor(message.run.request, host).then((result) => parentPort.postMessage({ result }));
});
parentPort.postMessage({ ready: true });
`;

/*
 * A program may keep up to half the daemon's own heap limit. Several at once
 * may together keep more than the daemon could; each is still bounded alone.
 * A worker takes about 200 ms to start, so one waits ready for the next
 * program and goes after 30 s with none.
 */
const programHeapMb = Math.max(64, Math.floor(getHeapStatistics().heap_size_limit / 2 / 1024 / 1024));
const spareIdleMs = 30_000;

/*
 * Programs run at once up to one per core, and only as many as half the
 * memory Connect may use could hold at their heap limit; the rest wait their
 * turn. A program a running program starts through a host call goes at once,
 * so a parent never waits on a child queued behind it.
 */
const programSlots = Math.max(1, Math.min(availableParallelism(), Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / 2 / (programHeapMb * 1024 * 1024))));
let runningPrograms = 0;
const waitingPrograms: (() => void)[] = [];
const insideProgram = new AsyncLocalStorage<true>();
const releaseSlot = (): void => { const next = waitingPrograms.shift(); if (next === undefined) runningPrograms -= 1; else next(); };
/* The interpreter ends a program at its time limit. One stuck in native work, like a runaway regular expression, ends here. */
const deadlineGraceMs = 1_000;
const workers = (source: string) => {
  const start = (): Worker => {
    const worker = new Worker(source, { eval: true, env: {}, resourceLimits: { maxOldGenerationSizeMb: programHeapMb } });
    worker.on("error", () => undefined);
    worker.unref();
    return worker;
  };
  let spare: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  return {
    /** The first worker: whether the runtime starts at all. */
    ready: (): Promise<boolean> => {
      spare = start();
      const worker = spare;
      return new Promise((settle) => { worker.once("message", () => settle(true)); worker.once("error", () => settle(false)); worker.once("exit", () => settle(false)); });
    },
    take: (): Worker => {
      const worker = spare ?? start();
      clearTimeout(idle);
      spare = start();
      const retired = spare;
      idle = setTimeout(() => { if (spare !== retired) return; spare = undefined; void retired.terminate(); }, spareIdleMs).unref();
      return worker;
    },
  };
};

const runIn = (take: () => Worker): ConductorRuntime["runConductor"] => ({ signal, ...request }, host) => new Promise((resolve) => {
  let worker: Worker | undefined;
  let settled = false;
  let holding = false;
  const finish = (result: Awaited<ReturnType<ConductorRuntime["runConductor"]>>): void => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", stop);
    clearTimeout(deadline);
    if (worker !== undefined) void worker.terminate();
    if (holding) releaseSlot();
    else if (waitingPrograms.indexOf(admitted) >= 0) waitingPrograms.splice(waitingPrograms.indexOf(admitted), 1);
    resolve(result);
  };
  const stop = (): void => finish({ status: "failed", message: errorMessage(signal!.reason) });
  const deadline = request.timeoutMs === undefined ? undefined : setTimeout(() => finish({ status: "failed", message: `Execution timed out after ${request.timeoutMs}ms.` }), request.timeoutMs + deadlineGraceMs);
  const begin = (): void => {
    const running = take();
    worker = running;
    const answer = (message: Record<string, unknown>): void => {
      if (settled) return;
      try { running.postMessage(message); } catch (error) { running.postMessage({ answer: message.answer, error: { name: "Error", message: errorMessage(error) } }); }
    };
    running.on("message", (message: { readonly result?: Awaited<ReturnType<ConductorRuntime["runConductor"]>>; readonly call?: number; readonly operation?: keyof typeof host; readonly input?: unknown }) => {
      if (message.result !== undefined) { finish(message.result); return; }
      if (message.call === undefined || message.operation === undefined) return;
      const operation = host[message.operation];
      if (operation === undefined) { answer({ answer: message.call, error: { name: "Error", message: "That operation is not offered here." } }); return; }
      insideProgram.run(true, () => operation(message.input)).then((value) => answer({ answer: message.call, value }), (error: unknown) => answer({ answer: message.call, error: { name: error instanceof Error ? error.name : "Error", message: errorMessage(error) } }));
    });
    running.once("error", (error: Error & { readonly code?: string }) => finish({ status: "failed", message: error.code === "ERR_WORKER_OUT_OF_MEMORY" ? SHORT_OF_MEMORY_TEXT : RUNNER_STOPPED_TEXT }));
    running.once("exit", () => finish({ status: "failed", message: RUNNER_STOPPED_TEXT }));
    running.postMessage({ run: { request, operations: Object.keys(host).filter((operation) => typeof host[operation as keyof typeof host] === "function") } });
  };
  const admitted = (): void => { holding = true; begin(); };
  if (signal?.aborted === true) { stop(); return; }
  signal?.addEventListener("abort", stop, { once: true });
  if (insideProgram.getStore() === true) begin();
  else if (runningPrograms < programSlots) { runningPrograms += 1; admitted(); }
  else waitingPrograms.push(admitted);
});

const load = async (): Promise<ConductorRuntime> => {
  const expected = manifest();
  const assetPath = verifiedRuntimePath();
  const text = readFileSync(assetPath);
  if (createHash("sha256").update(text).digest("hex") !== expected.sha256) throw new Unavailable("digest_mismatch");
  // The verified bytes themselves run in each worker, so nothing read later can differ from what was checked.
  const pool = workers(inWorker(text.toString("utf8"), assetPath));
  if (!await pool.ready()) throw new Unavailable("start_failed");
  return { runConductor: runIn(pool.take) } as ConductorRuntime;
};

export const loadConductorRuntime = (): Promise<ConductorRuntime> => {
  if (runtime !== undefined) return Promise.resolve(runtime);
  if (loading !== undefined) return loading;
  loading = Promise.resolve().then(load).then((loaded) => {
    runtime = loaded;
    loading = undefined;
    return loaded;
  }, (error) => {
    loading = undefined;
    console.error(JSON.stringify({ event: "code_runner_unavailable", reason: error instanceof Unavailable ? error.reason : "start_failed" }));
    throw new Error(CODE_RUNNER_UNAVAILABLE);
  });
  return loading;
};
