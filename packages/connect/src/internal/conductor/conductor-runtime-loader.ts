import { createHash } from "node:crypto";
import { getAsset, isSea } from "node:sea";
import { createRequire } from "node:module";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { constants, PerformanceObserver } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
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

const load = (): ConductorRuntime => {
  const expected = manifest();
  const assetPath = verifiedRuntimePath();
  const actual = createHash("sha256").update(readFileSync(assetPath)).digest("hex");
  if (actual !== expected.sha256) throw new Unavailable("digest_mismatch");
  let loaded: Partial<ConductorRuntime>;
  try { loaded = createRequire(assetPath)(assetPath) as Partial<ConductorRuntime>; } catch { throw new Unavailable("start_failed"); }
  if (typeof loaded.runConductor !== "function") throw new Unavailable("start_failed");
  return { ...loaded, runConductor: withinMemory(loaded.runConductor) } as ConductorRuntime;
};

const SHORT_OF_MEMORY_TEXT = "Connect ran short of memory, so it stopped this program. Keep less in memory at once.";
/*
 * A program may make as many calls as it needs, so what bounds it is time,
 * the person's Stop and memory. One that keeps memory could fill the daemon's
 * heap and take every run down with it; a stepped run would then start again
 * after the restart. When a full collection leaves more than 60% of the heap
 * limit in use, every running program ends. Garbage does not count, since the
 * check runs right after a full collection. The limit includes room kept for
 * new objects, so V8 gives out sooner than the whole limit: measured under
 * --jitless with a 704 MB limit, it failed at 491 MB and the guard ended the
 * program at 421 MB.
 */
const withinMemory = (run: ConductorRuntime["runConductor"]): ConductorRuntime["runConductor"] => async (request, host) => {
  const guard = new AbortController();
  const observer = new PerformanceObserver((list) => {
    const heap = getHeapStatistics();
    if (list.getEntries().some((entry) => (entry as PerformanceEntry & { readonly detail?: { readonly kind?: number } }).detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR) && heap.used_heap_size > heap.heap_size_limit * 0.6) guard.abort(new Error(SHORT_OF_MEMORY_TEXT));
  });
  observer.observe({ entryTypes: ["gc"] });
  try {
    return await run({ ...request, signal: request.signal === undefined ? guard.signal : AbortSignal.any([request.signal, guard.signal]) }, host);
  } finally {
    observer.disconnect();
  }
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
