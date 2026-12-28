import { createHash } from "node:crypto";
import { getAsset, isSea } from "node:sea";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { connectProductControlCompatibilityV1 } from "@enclavis/connect-sdk";
import type { RuntimeIdentityBindingV1, RuntimeIdentityV1 } from "../../contracts/types.js";
import { canonicalJson } from "../canonical-json.js";

const bindingEnvironment = "ENCLAVIS_CONNECT_RUNTIME_BINDING";
const browserPortEnvironment = "ENCLAVIS_CONNECT_BROWSER_PORT";
const buildIdentityAsset = "runtime-build-identity.json";
const maximumBindingBytes = 64 * 1024;
const digest = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");
const configuredPort = (): number | undefined => {
  const raw = process.env[browserPortEnvironment];
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${browserPortEnvironment} must be an integer loopback port`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) throw new Error(`${browserPortEnvironment} must be an integer loopback port`);
  return value;
};

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);
const absolutePathSchema = z.string().min(1).max(4096).refine((value) => value.startsWith("/") && !value.includes("\0"));
const entrypointSchema = z.object({
  kind: z.enum(["http", "https", "cli", "product_control"]),
  value: z.string().min(1).refine((value) => !value.includes("\n")),
}).strict();
const bindingSchema = z.object({
  schema: z.literal("EnclavisRuntimeBindingV1"),
  repo_path: absolutePathSchema,
  commit: commitSchema,
  executable_digest: digestSchema,
  executable_sha256: digestSchema,
  browser_port: z.number().int().min(1).max(65_535),
  control_socket: absolutePathSchema,
  public_entrypoints: z.array(entrypointSchema).min(1),
  launch_config_digest: digestSchema,
}).strict();
const buildIdentitySchema = z.object({
  schema: z.literal("EnclavisBuildIdentityV1"),
  source_commit: commitSchema,
  executable_digest: digestSchema.optional(),
}).strict();
type RuntimeBindingManifest = z.infer<typeof bindingSchema>;
type BuildIdentity = z.infer<typeof buildIdentitySchema>;
type RuntimeLaunchConfig = Pick<RuntimeBindingManifest, "repo_path" | "commit" | "executable_digest" | "executable_sha256" | "browser_port" | "control_socket" | "public_entrypoints">;
type RuntimeBindingRead = { readonly manifest: RuntimeBindingManifest; readonly bytes: Buffer; readonly digest: string };

const canonicalDigest = (value: RuntimeBindingManifest["public_entrypoints"]): string => {
  const encoded = canonicalJson(value);
  if (encoded === undefined) throw new Error("runtime identity public entrypoints cannot be canonicalized");
  return digest(encoded);
};

const launchConfigDigest = (value: RuntimeLaunchConfig): string => {
  const encoded = canonicalJson({
    schema: "EnclavisRuntimeLaunchConfigV1",
    repo_path: value.repo_path,
    commit: value.commit,
    executable_digest: value.executable_digest,
    executable_sha256: value.executable_sha256,
    browser_port: value.browser_port,
    control_socket: value.control_socket,
    public_entrypoints: value.public_entrypoints,
  });
  if (encoded === undefined) throw new Error("runtime identity launch configuration cannot be canonicalized");
  return digest(encoded);
};

const readBuildIdentity = (): BuildIdentity => {
  let text: string;
  try {
    text = isSea()
      ? getAsset(buildIdentityAsset, "utf8")
      : readFileSync(join(dirname(process.env.ENCLAVIS_CONNECT_SIDECAR ?? process.execPath), buildIdentityAsset), "utf8");
  } catch {
    throw new Error("packaged runtime identity build asset is unavailable");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("packaged runtime identity build asset is invalid JSON"); }
  const decoded = buildIdentitySchema.safeParse(parsed);
  if (!decoded.success) throw new Error("packaged runtime identity build asset is invalid");
  return decoded.data;
};

const readBinding = (path: string): RuntimeBindingRead => {
  let stat;
  try { stat = lstatSync(path); } catch { throw new Error("runtime identity binding is unavailable"); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximumBindingBytes) throw new Error("runtime identity binding must be a bounded regular file");
  const bytes = readFileSync(path);
  if (bytes.byteLength > maximumBindingBytes) throw new Error("runtime identity binding exceeds 64 KiB");
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("runtime identity binding is invalid JSON"); }
  const decoded = bindingSchema.safeParse(parsed);
  if (!decoded.success) throw new Error("runtime identity binding has an invalid schema");
  const publicEntrypoints = decoded.data.public_entrypoints;
  if (new Set(publicEntrypoints.map((entry) => `${entry.kind}\0${entry.value}`)).size !== publicEntrypoints.length) throw new Error("runtime identity public entrypoints contain duplicates");
  if (publicEntrypoints.filter((entry) => entry.kind === "http").length !== 1) throw new Error("runtime identity must declare exactly one browser origin");
  const productControlEntrypoint = publicEntrypoints.find((entry) => entry.kind === "product_control");
  if (productControlEntrypoint === undefined || productControlEntrypoint.value !== decoded.data.control_socket) throw new Error("runtime identity product control entrypoint does not match the control socket");
  const browserEntrypoint = publicEntrypoints.find((entry) => entry.kind === "http");
  if (browserEntrypoint === undefined || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(browserEntrypoint.value)) throw new Error("runtime identity browser origin is invalid");
  const manifest = decoded.data;
  if (launchConfigDigest(manifest) !== manifest.launch_config_digest) throw new Error("runtime identity launch configuration digest is invalid");
  const originPort = Number(browserEntrypoint.value.slice("http://127.0.0.1:".length));
  if (originPort !== manifest.browser_port) throw new Error("runtime identity browser port does not match its public origin");
  return { manifest, bytes, digest: digest(bytes) };
};

export interface RuntimeIdentitySource {
  readonly port: number;
  setBrowserOrigin(origin: string): void;
  status(): RuntimeIdentityBindingV1;
}

/** The Connect version this process runs: the one the installed service names, else this build's release. */
export const connectVersion = (): string => process.env.ENCLAVIS_CONNECT_RUNTIME_VERSION ?? connectProductControlCompatibilityV1.releaseId;

/** This build's source commit and executable digest. A run from source has no identity asset and gives neither. */
export const connectBuild = (): { readonly sourceCommit?: string; readonly executableDigest?: string } => {
  try { const build = readBuildIdentity(); return { sourceCommit: build.source_commit, ...(build.executable_digest === undefined ? {} : { executableDigest: build.executable_digest }) }; } catch { return {}; }
};

/** The commit this build came from, or "unknown" for a build with no identity asset. */
export const connectCommit = (): string => connectBuild().sourceCommit ?? "unknown";

export const createRuntimeIdentity = (controlSocket: string): RuntimeIdentitySource => {
  const portOverride = configuredPort();
  const bindingPath = process.env[bindingEnvironment];
  if (bindingPath === undefined) {
    if (portOverride !== undefined) throw new Error("runtime identity browser port requires runtime binding");
    // An ordinary install has no binding; the installed service still names the product version it installed.
    const version = process.env.ENCLAVIS_CONNECT_RUNTIME_VERSION;
    return {
      port: 0,
      setBrowserOrigin: () => undefined,
      status: () => ({ status: "unavailable", reason: "unconfigured", version }),
    };
  }
  const decodedPath = absolutePathSchema.safeParse(bindingPath);
  if (!decodedPath.success) throw new Error("runtime identity binding path is invalid");
  const path = decodedPath.data;
  const initial = readBinding(path);
  const build = readBuildIdentity();
  const executableSha = digest(readFileSync(process.execPath));
  if (initial.manifest.commit !== build.source_commit) throw new Error("runtime identity source commit does not match the shipped build");
  if (build.executable_digest === undefined) throw new Error("packaged runtime identity executable inventory digest is unavailable");
  if (initial.manifest.executable_digest !== build.executable_digest) throw new Error("runtime identity executable digest does not match the shipped inventory");
  if (initial.manifest.executable_sha256 !== executableSha) throw new Error("runtime identity executable SHA-256 does not match the running executable");
  if (initial.manifest.control_socket !== controlSocket) throw new Error("runtime identity control socket does not match the launch");
  if (portOverride !== undefined && initial.manifest.browser_port !== portOverride) throw new Error("runtime identity browser port does not match the launch");
  const expectedOrigin = initial.manifest.public_entrypoints.find((entry) => entry.kind === "http")!.value;
  let actualOrigin: string | undefined;
  return {
    port: initial.manifest.browser_port,
    setBrowserOrigin(origin) {
      if (origin !== expectedOrigin) throw new Error("runtime identity browser origin does not match the launch");
      actualOrigin = origin;
    },
    status() {
      try {
        const current = readBinding(path);
        if (current.digest !== initial.digest || actualOrigin !== expectedOrigin) return { status: "unavailable", reason: "binding_changed" };
      } catch { return { status: "unavailable", reason: "binding_changed" }; }
      const identity: RuntimeIdentityV1 = {
        schema_version: "enclavis-runtime-identity.v1",
        repo_path: initial.manifest.repo_path,
        commit: initial.manifest.commit,
        launch_config_digest: initial.manifest.launch_config_digest,
        public_entrypoints_digest: canonicalDigest(initial.manifest.public_entrypoints),
        executable_digest: initial.manifest.executable_digest,
        process_identity: { kind: "pid", value: String(process.pid) },
      };
      return { status: "verified", identity };
    },
  };
};
