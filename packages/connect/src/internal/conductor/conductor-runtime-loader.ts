import { getAsset, isSea } from "node:sea";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ConductorHost, ConductorRequest, ConductorResult } from "@enclavis/connect-sdk/conductor";

type ConductorRuntimeManifest = {
  readonly schema: "ConductorRuntimeManifestV1"
  readonly fileName: "conductor-runtime.cjs"
  readonly sha256: string
};
type Run = { readonly host: ConductorHost; readonly settle: (result: ConductorResult) => void; readonly timer: NodeJS.Timeout | undefined };
type Runner = { readonly child: ChildProcess; readonly runs: Map<number, Run>; stderr: string; ended: boolean };
type FromRunner =
  | { readonly kind: "call"; readonly run: number; readonly call: number; readonly operation: keyof ConductorHost; readonly input: unknown }
  | { readonly kind: "result"; readonly run: number; readonly result: ConductorResult };

const runtimeFileName = "conductor-runtime.cjs";
const manifestFileName = "conductor-runtime-manifest.json";
/* The runner's heap cap. A program past it ends the runner, never connectd. */
const runnerHeapMb = 512;
/* The interpreter keeps the run's time limit itself; past this grace the runner is not answering and is killed. */
const hardStopGraceMs = 1_000;
const OUT_OF_MEMORY_TEXT = "A program used more memory than Connect allows, so Connect stopped it and the programs running with it.";
const PAST_TIME_TEXT = "The program ran past its time limit, so Connect stopped it.";
const NOT_ANSWERING_TEXT = "Connect stopped this program because its program runner stopped answering. Run it again.";
const RUNNER_STOPPED_TEXT = "Connect's program runner stopped, so this program stopped. Run it again.";
const failedWith = (message: string): ConductorResult => ({ status: "failed", message });

const runtimeDirectory = (): string => {
  const configured = process.env.ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR;
  if (configured !== undefined) return configured;
  const executableDirectory = dirname(process.env.ENCLAVIS_CONNECT_SIDECAR ?? process.execPath);
  // The packaged daemon keeps the immutable assets beside its sidecar. Source
  // execution has no sidecar, so use the repository's generated artifacts
  // rather than treating the Node binary's directory as a product runtime.
  return existsSync(join(executableDirectory, manifestFileName))
    ? executableDirectory
    : resolve(process.env.ENCLAVIS_CONNECT_SOURCE_ROOT ?? process.cwd(), "artifacts");
};

const manifest = (): ConductorRuntimeManifest => {
  const text = isSea()
    ? getAsset(manifestFileName, "utf8")
    : readFileSync(join(runtimeDirectory(), manifestFileName), "utf8");
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Conductor runtime manifest is not an object");
  const candidate = value as Partial<ConductorRuntimeManifest>;
  if (candidate.schema !== "ConductorRuntimeManifestV1" || candidate.fileName !== runtimeFileName || typeof candidate.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(candidate.sha256)) throw new Error("Conductor runtime manifest is invalid");
  return candidate as ConductorRuntimeManifest;
};

/*
 * The runner is this same program started again with one argument. The
 * packaged connectd runs itself; bundled connectd runs its entry file; source
 * runs the runner module. Node takes the heap cap as a flag, the packaged
 * binary from NODE_OPTIONS, the only variable the runner gets.
 */
const runnerCommand = (): { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv } => {
  const heap = `--max-old-space-size=${runnerHeapMb}`;
  if (isSea()) return { args: ["conductor-runner"], env: { NODE_OPTIONS: heap } };
  const own = import.meta.url;
  const source = /\/conductor-runtime-loader\.(ts|js)$/.exec(own);
  if (source === null) return { args: [heap, process.argv[1]!, "conductor-runner"], env: {} };
  const runner = new URL(`./conductor-runner.${source[1]}`, own).href;
  return { args: [heap, "--input-type=module", "-e", `import(${JSON.stringify(runner)}).then((runner) => runner.serveConductorRunner())`], env: {} };
};

let current: Runner | undefined;
let runCount = 0;

const end = (runner: Runner, outcome: (id: number) => ConductorResult): void => {
  if (current === runner) current = undefined;
  runner.ended = true;
  runner.child.kill("SIGKILL");
  for (const [id, run] of runner.runs) {
    clearTimeout(run.timer);
    run.settle(outcome(id));
  }
  runner.runs.clear();
};

const finish = (runner: Runner, id: number): Run | undefined => {
  const run = runner.runs.get(id);
  if (run === undefined) return undefined;
  clearTimeout(run.timer);
  runner.runs.delete(id);
  if (runner.runs.size === 0) { runner.child.unref(); runner.child.channel?.unref(); }
  return run;
};

const outOfMemory = (runner: Runner): boolean => /heap out of memory|Reached heap limit/.test(runner.stderr);

const answer = async (runner: Runner, message: Extract<FromRunner, { kind: "call" }>): Promise<void> => {
  const execute = runner.runs.get(message.run)?.host[message.operation];
  let reply: Record<string, unknown>;
  try {
    if (execute === undefined) throw new Error(`catalogue.${String(message.operation)} is not available to this program`);
    reply = { kind: "answer", call: message.call, value: await execute(message.input) };
  } catch (error) {
    reply = { kind: "answer", call: message.call, error: error instanceof Error ? { name: error.name, message: error.message } : { name: "Error", message: String(error) } };
  }
  if (runner.ended || !runner.runs.has(message.run)) return;
  // An answer the pipe cannot carry becomes a plain error the program can catch; a closed pipe is ended by the exit handler.
  try { runner.child.send(reply); } catch (error) {
    try { runner.child.send({ kind: "answer", call: message.call, error: { name: "Error", message: `the answer could not be passed to the program: ${error instanceof Error ? error.message : String(error)}` } }); } catch { /* the runner is gone */ }
  }
};

/* One warm runner serves every program at once, as one event loop did before; one that died is replaced on the next run. */
const runner = (): Runner => {
  if (current !== undefined) return current;
  const { args, env } = runnerCommand();
  const child = spawn(process.execPath, args, { env, cwd: "/", stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "advanced" });
  const started: Runner = { child, runs: new Map(), stderr: "", ended: false };
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (text: string) => {
    if (started.stderr.length < 8_192) started.stderr += text;
    // V8 reports the heap limit before it aborts; macOS may hold an aborting process while it writes a crash report, so do not wait for the exit.
    if (!started.ended && outOfMemory(started)) end(started, () => failedWith(OUT_OF_MEMORY_TEXT));
  });
  child.on("message", (message: FromRunner) => {
    if (message.kind === "call") { void answer(started, message); return; }
    finish(started, message.run)?.settle(message.result);
  });
  const stopped = (): void => {
    if (started.ended) return;
    // The runner's own failure, such as runtime bytes that do not match, is one line it writes before it exits.
    const reason = /^conductor runner failed: (.*)$/m.exec(started.stderr)?.[1];
    end(started, () => failedWith(outOfMemory(started) ? OUT_OF_MEMORY_TEXT : reason === undefined ? RUNNER_STOPPED_TEXT : `Connect's program runner failed: ${reason}`));
  };
  child.on("error", stopped);
  child.on("exit", stopped);
  child.send({ kind: "start", directory: runtimeDirectory(), sha256: manifest().sha256 });
  current = started;
  return started;
};

// A runner left behind by connectd would have nobody to answer it.
process.on("exit", () => { current?.child.kill("SIGKILL"); });

/** Runs one program in the shared runner; a runner that dies or stops answering ends every run in it with a plain refusal. */
export const runConductor = (request: ConductorRequest, host: ConductorHost): Promise<ConductorResult> => new Promise((settle, fail) => {
  const active = runner();
  const id = ++runCount;
  const timer = request.timeoutMs === undefined ? undefined : setTimeout(() => {
    end(active, (each) => failedWith(each === id ? PAST_TIME_TEXT : NOT_ANSWERING_TEXT));
  }, request.timeoutMs + hardStopGraceMs);
  active.runs.set(id, { host, settle, timer });
  active.child.ref();
  active.child.channel?.ref();
  const operations = Object.entries(host).filter(([, value]) => typeof value === "function").map(([operation]) => operation);
  try { active.child.send({ kind: "run", run: id, request, operations }); } catch (error) {
    finish(active, id);
    fail(error instanceof Error ? error : new Error(String(error)));
  }
});
