import { createHash } from "node:crypto";
import { getAsset, isSea } from "node:sea";
import { createRequire } from "node:module";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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

const verifiedRuntimePath = (): string => {
  const root = realpathSync(resolve(runtimeDirectory()));
  if (!lstatSync(root).isDirectory()) throw new Error("Conductor runtime directory is not a directory");
  const expected = join(root, runtimeFileName);
  if (!existsSync(expected) || !lstatSync(expected).isFile()) throw new Error("Conductor runtime asset is missing or not a regular file");
  const real = realpathSync(expected);
  if (real !== expected || dirname(real) !== root) throw new Error("Conductor runtime asset escapes its runtime directory");
  return real;
};

const load = (): ConductorRuntime => {
  const expected = manifest();
  const assetPath = verifiedRuntimePath();
  const actual = createHash("sha256").update(readFileSync(assetPath)).digest("hex");
  if (actual !== expected.sha256) throw new Error("Conductor runtime asset digest does not match its embedded manifest");
  const loaded = createRequire(assetPath)(assetPath) as Partial<ConductorRuntime>;
  if (typeof loaded.runConductor !== "function") throw new Error("Conductor runtime asset does not expose runConductor");
  return loaded as ConductorRuntime;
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
    throw error;
  });
  return loading;
};
