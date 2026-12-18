import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { getAsset, isSea } from "node:sea";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { availableParallelism, homedir, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getHeapStatistics } from "node:v8";
import { spawn, type ChildProcess } from "node:child_process";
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
 * Each program runs in its own process with its own heap, so one that keeps
 * too much memory ends alone and every other run, and the daemon, go on. The
 * process gets the checked runtime over its own channel, so it reads no file,
 * and only the three Node modules the bundled TypeScript loads as it starts;
 * it reaches Connect only through the host calls, answered here in the daemon.
 */
const inChild = (text: string, filename: string): string => `
const builtins = new Set(["fs", "path", "os"]);
const require = (id) => { const found = builtins.has(id) ? process.getBuiltinModule(id) : undefined; if (found === undefined) throw Object.assign(new Error("Cannot find module " + id), { code: "MODULE_NOT_FOUND" }); return found; };
const module = { exports: {} };
(function (exports, require, module, __filename, __dirname) {
${text}
})(module.exports, require, module, ${JSON.stringify(filename)}, ${JSON.stringify(dirname(filename))});
const waiting = new Map();
let next = 0;
process.on("disconnect", () => process.exit());
process.on("message", (message) => {
  if (message.run === undefined) {
    const call = waiting.get(message.answer);
    waiting.delete(message.answer);
    if (message.error === undefined) call.resolve(message.value); else call.reject(Object.assign(new Error(message.error.message), { name: message.error.name }));
    return;
  }
  const host = Object.fromEntries(message.run.operations.map((operation) => [operation, (input) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    process.send({ call: id, operation, input });
  })]));
  module.exports.runConductor(message.run.request, host).then((result) => process.send({ result }));
});
process.send({ ready: true });
`;
/* The whole of the code runner process before it is sent its source. The packaged connectd runs the same line in its code-runner mode (bootstrap.ts). */
const runnerStub = "process.once(\"message\", (source) => { new Function(String(source))(); });";

/*
 * A program may keep up to half the daemon's own heap limit. Several at once
 * may together keep more than the daemon could; each is still bounded alone.
 * A runner takes a moment to start, so one waits ready for the next program
 * and goes after 30 s with none.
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

/*
 * The runner starts with the least power Node 24 gives: its permission model
 * refuses every file read and write through node:fs, new processes, workers,
 * native addons, WASI and the inspector. Node says the model is a seat belt
 * for trusted code, not a wall against hostile code, and it does not limit
 * the network at all in Node 24. node:sqlite opens files past it, so the
 * runner starts without that module. The runner also gets no environment
 * and no secret. The system then holds it as well. On a Mac the sandbox, as
 * for executable Packages, keeps it off the network, off the disk, out of the
 * person's home folder and from signalling any other process. On Linux and
 * Windows connectd-runner, beside the daemon, holds it at the strongest level
 * the system allows (apps/daemon/runner/connectd-runner.rs). A level the
 * system refuses falls to the next, and status says which one holds. With no
 * level left the runner still runs, and status says it has no sandbox. The
 * daemon starts with --disable-sigusr1, so even then a signal cannot open
 * its inspector.
 */
const realOr = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
const macSandbox = (): string => [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  "(deny file-write*)",
  `(deny file-read* (subpath ${JSON.stringify(realOr(homedir()))}))`,
  `(allow file-read* (literal ${JSON.stringify(realOr(process.execPath))}))`,
  "(deny signal)",
  "(allow signal (target self))",
  "(deny mach-lookup (global-name \"com.apple.SecurityServer\") (global-name \"com.apple.securityd.xpc\"))",
].join("\n");

type Containment = "sandbox-exec" | "namespaces" | "seccomp" | "pdeathsig" | "appcontainer" | "low-integrity" | "none";
const containmentSaid: Record<Containment, string> = {
  "sandbox-exec": "The macOS sandbox holds the code runner: no network, no home folder, no signal to Connect.",
  namespaces: "Linux namespaces and a system call filter hold the code runner: no network, no signal to Connect, and it ends with Connect.",
  seccomp: "A Linux system call filter holds the code runner: no network, no signal to Connect, and it ends with Connect. This system does not allow namespaces, so the runner still sees the other processes.",
  appcontainer: "A Windows AppContainer and a job object hold the code runner: no network, no access to Connect, and it ends with Connect.",
  pdeathsig: "No system sandbox holds the code runner. Only Node's permission model limits it, so it could reach the network and signal Connect. This system refuses the Linux system call filter, so only the end with Connect holds.",
  "low-integrity": "A Windows low integrity token and a job object hold the code runner: no access to Connect, and it ends with Connect. This system did not allow an AppContainer, so the network is still open to it.",
  none: "No system sandbox holds the code runner. Only Node's permission model limits it, so it could reach the network and signal Connect. Connect ends its runners when it stops, and a runner ends when its link to Connect closes. A runner busy in one long step when Connect is killed lives until that step ends.",
};
const helperPath = (): string => join(runtimeDirectory(), process.platform === "win32" ? "connectd-runner.exe" : "connectd-runner");
/* Strongest first. A Mac has one level and nothing weaker. */
const containmentLevels = (): readonly Containment[] => {
  if (process.platform === "darwin") return ["sandbox-exec"];
  const levels: Containment[] = process.platform === "linux" ? ["namespaces", "seccomp", "pdeathsig"] : process.platform === "win32" ? ["appcontainer", "low-integrity"] : [];
  return existsSync(helperPath()) ? [...levels, "none"] : ["none"];
};
let containment: { readonly level: Containment; readonly refused: readonly { readonly level: Containment; readonly reason: string }[] } | undefined;

/** `program` held at `level`: the command line and its environment. */
const heldCommand = (level: Containment, program: readonly string[]) => {
  const held = level === "sandbox-exec" ? ["/usr/bin/sandbox-exec", "-p", macSandbox(), ...program] : program;
  // On a Mac connectd-runner, where it ships, adds only that the runner ends with the daemon; launchd already ends it with the service.
  const [file, ...args] = level === "none" || level === "sandbox-exec" && !existsSync(helperPath()) ? held : [helperPath(), level, String(process.pid), ...held];
  const env: Record<string, string> = { NODE_OPTIONS: `--permission --no-experimental-sqlite --jitless --max-old-space-size=${programHeapMb}` };
  // Windows looks up its own system folder through this name; it is no secret.
  if (process.platform === "win32" && process.env.SystemRoot !== undefined) env.SystemRoot = process.env.SystemRoot;
  return { file: file!, args, env };
};
/* connectd-runner's last line on why the system refused a level, else a short reason. */
const refusal = (said: string): string => said.split("\n").find((line) => line.startsWith("connectd-runner:"))?.slice(0, 200) ?? "start_failed";
/* Every runner alive now. Connect ends them all as it exits, so even with no helper none outlives a stop. */
const liveRunners = new Set<ChildProcess>();
process.once("exit", () => { for (const child of liveRunners) child.kill("SIGKILL"); });

const runners = (source: string, level: Containment) => {
  // The packaged connectd is a single executable that runs its own code; its code-runner mode is the stub above. --jitless comes with it, and is added for a source run.
  const { file, args, env } = heldCommand(level, isSea() ? [process.execPath, "code-runner"] : [process.execPath, "-e", runnerStub]);
  const start = (): ChildProcess => {
    const child = spawn(file, args, { env, cwd: tmpdir(), stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "advanced", windowsHide: true });
    liveRunners.add(child);
    child.once("exit", () => liveRunners.delete(child));
    child.on("error", () => undefined);
    // V8 says why it stopped only on standard error; nothing else there is kept.
    child.stderr?.on("data", (chunk: Buffer) => { if (chunk.includes("heap out of memory")) outOfMemory.add(child); });
    child.send?.(source, () => undefined);
    return child;
  };
  let spare: ChildProcess | undefined;
  let idle: NodeJS.Timeout | undefined;
  const retireIdle = (): void => {
    clearTimeout(idle);
    const retired = spare;
    idle = setTimeout(() => { if (spare !== retired) return; spare = undefined; retired?.kill("SIGKILL"); }, spareIdleMs).unref();
  };
  return {
    /** The first runner: true when it starts, else connectd-runner's one line on why the system refused this level. */
    ready: (): Promise<true | string> => {
      spare = start();
      const child = spare;
      let said = "";
      child.stderr?.on("data", (chunk: Buffer) => { said = `${said}${chunk.toString("utf8")}`.slice(0, 400); });
      return new Promise((settle) => {
        child.once("message", () => { retireIdle(); settle(true); });
        child.once("error", () => settle("start_failed"));
        child.once("close", () => { if (spare === child) spare = undefined; settle(refusal(said)); });
      });
    },
    take: (): ChildProcess => {
      const child = spare ?? start();
      spare = start();
      retireIdle();
      return child;
    },
  };
};
const outOfMemory = new WeakSet<ChildProcess>();

const runIn = (take: () => ChildProcess): ConductorRuntime["runConductor"] => ({ signal, ...request }, host) => new Promise((resolve) => {
  let child: ChildProcess | undefined;
  let settled = false;
  let holding = false;
  const finish = (result: Awaited<ReturnType<ConductorRuntime["runConductor"]>>): void => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", stop);
    clearTimeout(deadline);
    child?.kill("SIGKILL");
    if (holding) releaseSlot();
    else if (waitingPrograms.indexOf(admitted) >= 0) waitingPrograms.splice(waitingPrograms.indexOf(admitted), 1);
    resolve(result);
  };
  const stop = (): void => finish({ status: "failed", message: errorMessage(signal!.reason) });
  const deadline = request.timeoutMs === undefined ? undefined : setTimeout(() => finish({ status: "failed", message: `Execution timed out after ${request.timeoutMs}ms.` }), request.timeoutMs + deadlineGraceMs);
  const begin = (): void => {
    const running = take();
    child = running;
    const answer = (message: Record<string, unknown>): void => {
      if (settled) return;
      try { running.send(message); } catch (error) { running.send({ answer: message.answer, error: { name: "Error", message: errorMessage(error) } }); }
    };
    running.on("message", (message: { readonly result?: Awaited<ReturnType<ConductorRuntime["runConductor"]>>; readonly call?: number; readonly operation?: keyof typeof host; readonly input?: unknown }) => {
      if (settled) return; // An IPC callback queued before Stop is no longer authorised.
      if (message.result !== undefined) { finish(message.result); return; }
      if (message.call === undefined || message.operation === undefined) return;
      const operation = host[message.operation];
      if (operation === undefined) { answer({ answer: message.call, error: { name: "Error", message: "That operation is not offered here." } }); return; }
      insideProgram.run(true, () => operation(message.input)).then((value) => answer({ answer: message.call, value }), (error: unknown) => answer({ answer: message.call, error: { name: error instanceof Error ? error.name : "Error", message: errorMessage(error) } }));
    });
    running.once("error", () => finish({ status: "failed", message: RUNNER_STOPPED_TEXT }));
    // Close comes once standard error is read to its end, so a heap limit is known by then.
    running.once("close", () => finish({ status: "failed", message: outOfMemory.has(running) ? SHORT_OF_MEMORY_TEXT : RUNNER_STOPPED_TEXT }));
    running.send({ run: { request, operations: Object.keys(host).filter((operation) => typeof host[operation as keyof typeof host] === "function") } });
  };
  const admitted = (): void => { holding = true; begin(); };
  if (signal?.aborted === true) { stop(); return; }
  signal?.addEventListener("abort", stop, { once: true });
  if (insideProgram.getStore() === true) begin();
  else if (runningPrograms < programSlots) { runningPrograms += 1; admitted(); }
  else waitingPrograms.push(admitted);
});

/** The runner's source, built from the checked runtime. It throws when the runtime is missing or changed. */
const checkedSource = (): string => {
  const expected = manifest();
  const assetPath = verifiedRuntimePath();
  const text = readFileSync(assetPath);
  if (createHash("sha256").update(text).digest("hex") !== expected.sha256) throw new Unavailable("digest_mismatch");
  // The verified bytes themselves go to each runner, so nothing read later can differ from what was checked.
  return inChild(text.toString("utf8"), assetPath);
};

const load = async (): Promise<ConductorRuntime> => {
  const source = checkedSource();
  const refused: { level: Containment; reason: string }[] = [];
  for (const level of containmentLevels()) {
    const pool = runners(source, level);
    const started = await pool.ready();
    if (started !== true) { refused.push({ level, reason: started }); continue; }
    containment = { level, refused };
    console.error(JSON.stringify({ event: "code_runner_containment", level, refused }));
    return { runConductor: runIn(pool.take) } as ConductorRuntime;
  }
  throw new Unavailable("start_failed");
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

/*
 * Whether the system lets the helper build `level`, without a code runner: the helper holds a
 * program that only exits. A Mac's sandbox holds /usr/bin/true, which its profile lets it read.
 */
const canHold = (level: Containment): Promise<boolean> => {
  if (level === "none") return Promise.resolve(true);
  const { file, args, env } = heldCommand(level, process.platform === "darwin" ? ["/usr/bin/true"] : [helperPath(), "ready"]);
  return new Promise((settle) => {
    const child = spawn(file, args, { env, cwd: tmpdir(), stdio: "ignore", windowsHide: true });
    child.once("error", () => settle(false));
    child.once("close", (code) => settle(code === 0));
  });
};
let probed: Promise<Containment | undefined> | undefined;
const probe = async (): Promise<Containment | undefined> => {
  checkedSource();
  for (const level of containmentLevels()) if (await canHold(level)) return level;
  return undefined;
};
/**
 * Which system sandbox holds the code runner, in plain words. Before the first program no runner
 * runs, so this names the level one would start at, found once and kept, and starts none.
 */
export const codeRunnerContainment = async (): Promise<{ readonly containment: Containment | "unavailable"; readonly said: string; readonly started: boolean }> => {
  const level = containment?.level ?? await (probed ??= probe().catch(() => undefined));
  if (containment !== undefined) return { containment: containment.level, said: containmentSaid[containment.level], started: true };
  return level === undefined ? { containment: "unavailable", said: CODE_RUNNER_UNAVAILABLE, started: false } : { containment: level, said: `${containmentSaid[level]} The runner starts with the first program.`, started: false };
};
