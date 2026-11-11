import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { access, chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import JSON5 from "json5";
import type { HerdrProvenanceV1, WorkbenchSnapshotV1, WorkbenchUpdatePlanV1, WorkbenchUpdateResultV1 } from "../../contracts/types.js";
import type { AgentAttachmentLeafV1 } from "../../agent-access/index.js";
import { sendOutbound } from "../upstream/http-request.js";

const execFileAsync = promisify(execFile);
const HERDR_MANIFEST_URL = "https://herdr.dev/latest.json";
const PRODUCTION_LAUNCH_AGENT_LABEL = "com.enclavis.connect.connectd";
const TEST_LAUNCH_AGENT_LABEL = /^com\.enclavis\.connect\.test\.[a-z0-9-]+$/;
const MINIMUM_HERDR_PROTOCOL = 22;
const MINIMUM_ENDPOINT_GENERATION = 1;
const UPDATE_INSPECTION_TTL_MS = 15_000;
const FOLDER_HANDLE_TTL_MS = 10 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 30_000;
const AGENT_START_TIMEOUT_MS = 30_000;
const AGENT_START_PROCESS_TIMEOUT_MS = AGENT_START_TIMEOUT_MS + 5_000;
const SERVER_START_TIMEOUT_MS = 5_000;
const SYSTEM_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
const HERDR_API_RESPONSE_LIMIT = 256 * 1024;
const HERDR_OPENCODE_INTEGRATION_V12 = [
  { path: "plugins/herdr-agent-state.js", sha256: "1a6aebf6632324fec63d1de226737b9fa6b35f3ddb51ce687439e66b6c7cb475", marker: "// HERDR_INTEGRATION_ID=opencode\n// HERDR_INTEGRATION_VERSION=12\n" },
  { path: "herdr-tui-session.js", sha256: "f9b5c2db169b0f0c38a78bc2c8341178673bc0d00e5f7057765aea73ddc57f95", marker: "// HERDR_INTEGRATION_ID=opencode-tui\n// HERDR_INTEGRATION_VERSION=12\n" },
] as const;
const HERDR_KINDS = { opencode: "opencode" } as const;
const HERDR_PROVENANCE: HerdrProvenanceV1 = { source: "herdr", expectedRevision: "065ef9d6a531c49fb8bee7e818ef837065b21ee9", update: "direct_handoff" };
const herdrKindFor = (agentId: string): string | undefined => agentId === "opencode" ? HERDR_KINDS.opencode : undefined;
type FolderHandle = { readonly path: string; readonly device: bigint; readonly inode: bigint; readonly expiresAt: number };
export type HerdrOpenOutcome = { readonly status: "focused" | "started" | "resumed" | "fresh_start"; readonly paneId: string } | { readonly status: "unavailable"; readonly reason: "focus_failed" | string } | { readonly status: "unsupported" | "unknown"; readonly reason: string };
export type HerdrFolderHandleResult = { readonly status: "issued"; readonly folderHandle: string } | { readonly status: "unavailable"; readonly reason: "folder_missing_or_replaced" | "folder_not_directory" | "folder_access_denied" };
export type HerdrUpdatePlan = WorkbenchUpdatePlanV1;
export type HerdrUpdateResult = WorkbenchUpdateResultV1;
type HerdrAttachmentLeaf = AgentAttachmentLeafV1;

export interface HerdrHost {
  snapshot(): Promise<WorkbenchSnapshotV1>;
  prepareUpdate(): Promise<HerdrUpdatePlan>;
  applyUpdate(planId: string, confirmation: { readonly planId: string; readonly planDigest: string; readonly decision: "approve" | "deny" }): Promise<HerdrUpdateResult>;
  issueFolderHandle(folderPath: string): Promise<HerdrFolderHandleResult>;
  openAgentPane(input: { readonly folderHandle: string; readonly agentKind: string }): Promise<HerdrOpenOutcome>;
}

type HerdrRelease = { readonly version: string; readonly protocol: number; readonly endpointGeneration: number; readonly assets: { readonly platform: string; readonly architecture: string; readonly url: string; readonly sha256: string } };
type HerdrManifest = HerdrRelease & { readonly releases: readonly HerdrRelease[] };
let cachedManifest: { readonly at: number; readonly value: HerdrManifest | undefined } | undefined;
const stableManifest = async (): Promise<HerdrManifest | undefined> => {
  if (cachedManifest !== undefined && Date.now() - cachedManifest.at < UPDATE_INSPECTION_TTL_MS) return cachedManifest.value;
  const value = await (async (): Promise<HerdrManifest | undefined> => {
  try {
    const response = await sendOutbound({ url: HERDR_MANIFEST_URL, method: "GET", headers: { accept: "application/json" }, timeoutMs: 5_000, overallTimeoutMs: 10_000, maximumBytes: 256 * 1024 });
    if (response.status !== 200) return undefined;
    const value: unknown = JSON.parse(response.body);
    if (!isRecord(value)) return undefined;
    const latest = herdrRelease(value.version, value);
    if (latest === undefined) return undefined;
    const releases = isRecord(value.releases)
      ? Object.entries(value.releases).flatMap(([version, release]) => {
        const parsed = herdrRelease(version, release);
        return parsed === undefined ? [] : [parsed];
      })
      : [];
    const cataloguedLatest = releases.find((release) => release.version === latest.version);
    if (cataloguedLatest !== undefined && (cataloguedLatest.protocol !== latest.protocol || cataloguedLatest.endpointGeneration !== latest.endpointGeneration || cataloguedLatest.assets.url !== latest.assets.url || cataloguedLatest.assets.sha256 !== latest.assets.sha256)) return undefined;
    return { ...latest, releases };
  } catch { return undefined; }
  })();
  cachedManifest = { at: Date.now(), value };
  return value;
};

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const herdrRelease = (version: unknown, value: unknown): HerdrRelease | undefined => {
  if (!text(version) || !/^\d+\.\d+\.\d+$/.test(version) || !isRecord(value) || typeof value.protocol !== "number" || !Number.isSafeInteger(value.protocol) || typeof value.endpoint_generation !== "number" || !Number.isSafeInteger(value.endpoint_generation) || !isRecord(value.assets) || !isRecord(value.sha256)) return undefined;
  const url = value.assets["macos-aarch64"];
  const sha256 = value.sha256["macos-aarch64"];
  if (!text(url) || !text(sha256) || url !== `https://github.com/herdrdev/herdr/releases/download/v${version}/herdr-macos-aarch64` || !/^[a-f0-9]{64}$/.test(sha256)) return undefined;
  return { version, protocol: value.protocol, endpointGeneration: value.endpoint_generation, assets: { platform: "darwin", architecture: "arm64", url, sha256 } };
};
const compareVersions = (left: string, right: string): number => {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};
const responseResult = (value: unknown): JsonRecord | undefined => isRecord(value) && isRecord(value.result) ? value.result : undefined;
const responseErrorCode = (value: unknown): string | undefined => isRecord(value) && isRecord(value.error) && text(value.error.code) ? value.error.code : undefined;
const responseError = (value: unknown): string | undefined => isRecord(value) && isRecord(value.error) && text(value.error.message) ? value.error.message : undefined;
const commandErrorCode = (error: unknown): string | undefined => {
  if (!(error instanceof HerdrCommandError)) return undefined;
  for (const source of [error.stdout, error.stderr]) {
    try { const code = responseErrorCode(JSON.parse(source) as unknown); if (code !== undefined) return code; }
    catch { /* Herdr may include a non-JSON diagnostic on the other stream. */ }
  }
  return undefined;
};

const isolatedHerdrHome = (): string | undefined => {
  const label = process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL;
  const candidate = process.env.ENCLAVIS_CONNECT_TEST_HERDR_HOME;
  return label !== undefined && TEST_LAUNCH_AGENT_LABEL.test(label) && candidate !== undefined && isAbsolute(candidate) ? candidate : undefined;
};

class HerdrCommandError extends Error {
  constructor(readonly stdout: string, readonly stderr: string, readonly exitCode: number | undefined, message: string) { super(message); }
}

const commandEnvironment = (additional: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = {
    HOME: isolatedHerdrHome() ?? homedir(),
    PATH: SYSTEM_PATH,
    LANG: "en_US.UTF-8",
  };
  // OpenCode's explicit config path is part of the certified attachment leaf,
  // not a credential. Preserve it across the Herdr server boundary so native
  // launch resolves the same profile that direct launch and repair verified.
  for (const key of ["HERDR_SOCKET_PATH", "HERDR_CONFIG_PATH", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"]) {
    const value = process.env[key];
    if (value) environment[key] = value;
  }
  return { ...environment, ...additional };
};
const runHerdr = async (binaryPath: string, args: readonly string[], environment: Readonly<Record<string, string>> = {}, timeout = COMMAND_TIMEOUT_MS): Promise<unknown> => {
  try {
    const { stdout } = await execFileAsync(binaryPath, [...args], { cwd: homedir(), env: commandEnvironment(environment), timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    return JSON.parse(stdout);
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number; message?: string };
    throw new HerdrCommandError(typeof failure.stdout === "string" ? failure.stdout : "", typeof failure.stderr === "string" ? failure.stderr : "", typeof failure.code === "number" ? failure.code : undefined, failure.message ?? "Herdr command failed");
  }
};

const herdrSocketPath = (): string => process.env.HERDR_SOCKET_PATH ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "herdr", "herdr.sock");
const runHerdrApi = (method: string, params: Readonly<Record<string, unknown>>, timeout = COMMAND_TIMEOUT_MS): Promise<unknown> => new Promise((resolvePromise, rejectPromise) => {
  const id = `connect:${randomUUID()}`;
  const socket = createConnection({ path: herdrSocketPath() });
  let settled = false;
  let response = "";
  const finish = (error?: Error, value?: unknown): void => {
    if (settled) return;
    settled = true;
    socket.destroy();
    error === undefined ? resolvePromise(value) : rejectPromise(error);
  };
  socket.setTimeout(timeout, () => finish(new Error("Herdr API request timed out")));
  socket.on("error", () => finish(new Error("Herdr API request failed")));
  socket.on("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
  socket.on("data", (chunk: Buffer) => {
    response += chunk.toString("utf8");
    if (Buffer.byteLength(response) > HERDR_API_RESPONSE_LIMIT) { finish(new Error("Herdr API response exceeded limit")); return; }
    const newline = response.indexOf("\n");
    if (newline < 0) return;
    try {
      const parsed: unknown = JSON.parse(response.slice(0, newline));
      if (!isRecord(parsed) || parsed.id !== id || parsed.error !== undefined) throw new Error();
      finish(undefined, parsed);
    } catch { finish(new Error("Herdr API returned an invalid response")); }
  });
});

const expectedCanonicalPath = (path: string): string => {
  const absolute = resolve(path);
  if (process.platform !== "darwin") return absolute;
  return absolute === "/var" || absolute.startsWith("/var/") || absolute === "/tmp" || absolute.startsWith("/tmp/") ? `/private${absolute}` : absolute;
};
const hasExpectedCanonicalPath = async (path: string): Promise<boolean> => await realpath(path) === expectedCanonicalPath(path);

const certifiedIntegrationFile = async (path: string, sha256: string, marker: string): Promise<boolean> => {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.isSymbolicLink() || !await hasExpectedCanonicalPath(path)) return false;
    const bytes = await readFile(path);
    return createHash("sha256").update(bytes).digest("hex") === sha256 && bytes.toString("utf8").includes(marker);
  } catch { return false; }
};

const hasCurrentOpenCodeIntegration = async (leaf: HerdrAttachmentLeaf): Promise<boolean> => {
  try {
    const effectiveRoot = dirname(leaf.configPath);
    const root = await lstat(effectiveRoot);
    if (!root.isDirectory() || root.isSymbolicLink() || !await hasExpectedCanonicalPath(effectiveRoot)) return false;
    const certified = await Promise.all(HERDR_OPENCODE_INTEGRATION_V12.map((file) => certifiedIntegrationFile(join(effectiveRoot, file.path), file.sha256, file.marker)));
    if (!certified.every(Boolean)) return false;
    const configPath = join(effectiveRoot, "tui.jsonc");
    const configFile = await lstat(configPath);
    if (!configFile.isFile() || configFile.isSymbolicLink() || !await hasExpectedCanonicalPath(configPath)) return false;
    const config: unknown = JSON5.parse(await readFile(configPath, "utf8"));
    return isRecord(config) && Array.isArray(config.plugin) && config.plugin.includes("./herdr-tui-session.js");
  } catch { return false; }
};

const installCurrentOpenCodeIntegration = async (binaryPath: string, leaf: HerdrAttachmentLeaf): Promise<void> => {
  const effectiveRoot = dirname(leaf.configPath);
  const [root, config] = await Promise.all([lstat(effectiveRoot), lstat(leaf.configPath)]);
  if (!root.isDirectory() || root.isSymbolicLink() || !config.isFile() || config.isSymbolicLink() || !await hasExpectedCanonicalPath(effectiveRoot) || !await hasExpectedCanonicalPath(leaf.configPath)) throw new Error("OpenCode integration target is not canonical");
  const canonicalEffectiveRoot = expectedCanonicalPath(effectiveRoot);
  const temporaryHome = await mkdtemp(join(tmpdir(), "enclavis-herdr-integration-"));
  try {
    await chmod(temporaryHome, 0o700);
    const configParent = join(temporaryHome, ".config");
    const relocatedRoot = join(configParent, "opencode");
    await mkdir(configParent, { mode: 0o700 });
    await symlink(effectiveRoot, relocatedRoot, "dir");
    const relocation = await lstat(relocatedRoot);
    if (!relocation.isSymbolicLink() || await realpath(relocatedRoot) !== canonicalEffectiveRoot) throw new Error("OpenCode integration relocation changed before apply");
    await execFileAsync(binaryPath, ["integration", "install", "opencode"], {
      cwd: temporaryHome,
      env: { HOME: temporaryHome, PATH: SYSTEM_PATH, LANG: "en_US.UTF-8", OPENCODE_CONFIG: leaf.configPath, OPENCODE_CONFIG_DIR: effectiveRoot },
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    });
    const [settledRoot, settledConfig, settledRelocation] = await Promise.all([lstat(effectiveRoot), lstat(leaf.configPath), lstat(relocatedRoot)]);
    if (!settledRoot.isDirectory() || settledRoot.isSymbolicLink() || !settledConfig.isFile() || settledConfig.isSymbolicLink() || !settledRelocation.isSymbolicLink() || await realpath(relocatedRoot) !== canonicalEffectiveRoot || !await hasExpectedCanonicalPath(effectiveRoot) || !await hasExpectedCanonicalPath(leaf.configPath) || !await hasCurrentOpenCodeIntegration(leaf)) throw new Error("OpenCode integration did not settle exactly");
  } finally {
    await rm(temporaryHome, { recursive: true, force: true });
  }
};

const startIsolatedServer = (binaryPath: string, environment: Readonly<Record<string, string>>): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn(binaryPath, ["server"], {
    cwd: homedir(),
    env: commandEnvironment(environment),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  child.once("spawn", resolve);
  child.once("error", reject);
});

type ServerState = "running" | "absent" | "stale" | "incompatible" | "unknown";
const serverState = async (binaryPath: string, expectedVersion: string, timeout: number = COMMAND_TIMEOUT_MS, environment: Readonly<Record<string, string>> = {}): Promise<ServerState> => {
  try {
    const status = await execFileAsync(binaryPath, ["status", "server", "--json"], { cwd: homedir(), env: commandEnvironment(environment), timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    const parsed = JSON.parse(status.stdout) as unknown;
    if (isRecord(parsed) && parsed.running === true) {
      const capabilities = isRecord(parsed.capabilities) ? parsed.capabilities : undefined;
      const generation = capabilities?.endpoint_protocol_generation;
      if (!text(parsed.version) || typeof parsed.server_binary_stale !== "boolean") return "unknown";
      if (parsed.server_binary_stale || parsed.version !== expectedVersion) return "stale";
      const capable = Number.isSafeInteger(generation) && Number(generation) >= MINIMUM_ENDPOINT_GENERATION && capabilities?.health_check === true && capabilities?.live_handoff === true && capabilities?.surface_interest === true;
      return parsed.compatible === true && parsed.endpoint_compatible === true && capable ? "running" : "incompatible";
    }
    if (isRecord(parsed) && parsed.running === false) return "absent";
    return "unknown";
  } catch {
    return "unknown";
  }
};

type ServerReadiness = "already_running" | "started" | "incompatible" | "unknown";
const ensureServer = async (binaryPath: string, expectedVersion: string, environment: Readonly<Record<string, string>>): Promise<ServerReadiness> => {
  const state = await serverState(binaryPath, expectedVersion, COMMAND_TIMEOUT_MS, environment);
  if (state === "running") return "already_running";
  if (state === "incompatible") return "incompatible";
  if (state === "unknown") return "unknown";
  if (state === "stale") {
    const configured = configuredIsolatedHerdrPath();
    const socket = process.env.HERDR_SOCKET_PATH;
    if (launchEnvironment() !== "isolated" || configured === undefined || socket === undefined || !isAbsolute(socket)) return "incompatible";
    try {
      if (await realpath(configured) !== binaryPath) return "incompatible";
    } catch { return "unknown"; }
    try { await runHerdrApi("server.stop", {}); } catch { /* A successful stop may close the socket before replying. */ }
    const stopDeadline = Date.now() + SERVER_START_TIMEOUT_MS;
    while (Date.now() < stopDeadline && await serverState(binaryPath, expectedVersion, 500, environment) !== "absent") await new Promise((resolve) => setTimeout(resolve, 100));
    if (await serverState(binaryPath, expectedVersion, 500, environment) !== "absent") return "unknown";
  }
  try { await startIsolatedServer(binaryPath, environment); } catch { return "unknown"; }
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await serverState(binaryPath, expectedVersion, 500, environment) === "running") return "started";
  }
  return "unknown";
};

const launchVisibleHerdr = async (binaryPath: string, additional: Readonly<Record<string, string>>): Promise<boolean> => {
  try {
    const environment = commandEnvironment(additional);
    const args = ["-n", "-b", "com.apple.Terminal", ...Object.entries(environment).flatMap(([key, value]) => value === undefined ? [] : ["--env", `${key}=${value}`]), binaryPath];
    await execFileAsync("/usr/bin/open", args, { cwd: homedir(), env: environment, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
};

const launchEnvironment = (): "production" | "isolated" | "invalid" => {
  const label = process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL;
  if (label === undefined || label === PRODUCTION_LAUNCH_AGENT_LABEL) return "production";
  return TEST_LAUNCH_AGENT_LABEL.test(label) ? "isolated" : "invalid";
};
const configuredIsolatedHerdrPath = (): string | undefined => {
  const candidate = process.env.ENCLAVIS_CONNECT_TEST_HERDR_PATH;
  return launchEnvironment() === "isolated" && candidate !== undefined && isAbsolute(candidate) ? candidate : undefined;
};
const knownExecutables = (): readonly string[] => {
  const launch = launchEnvironment();
  if (launch === "isolated") return [configuredIsolatedHerdrPath() ?? `${homedir()}/.local/bin/herdr`];
  return launch === "production" ? ["/opt/homebrew/bin/herdr", "/usr/local/bin/herdr", `${homedir()}/.local/bin/herdr`] : [];
};
const findBinaries = async (): Promise<readonly string[]> => {
  const binaries: string[] = [];
  const seen = new Set<string>();
  for (const candidate of knownExecutables()) {
    try {
      const resolved = await realpath(candidate);
      if ((await stat(resolved)).isFile() && !seen.has(resolved)) {
        seen.add(resolved);
        binaries.push(resolved);
      }
    } catch {
      // A missing candidate is normal on machines using another package manager.
    }
  }
  return binaries;
};
const digest = async (path: string): Promise<string> => createHash("sha256").update(await readFile(path)).digest("hex");

const hasCertifiedTestHerdrDigest = async (path: string, actualDigest: string): Promise<boolean> => {
  const configuredPath = configuredIsolatedHerdrPath();
  const configuredDigest = process.env.ENCLAVIS_CONNECT_TEST_HERDR_SHA256;
  if (configuredPath === undefined || configuredDigest === undefined || !/^[a-f0-9]{64}$/.test(configuredDigest) || configuredDigest !== actualDigest) return false;
  try {
    return await realpath(configuredPath) === path;
  } catch {
    return false;
  }
};

type Inspection = { readonly path: string; readonly version: string; readonly protocol: number } | { readonly reason: "herdr_not_installed" | "herdr_incompatible" | "herdr_protocol_unsupported" | "herdr_response_unknown" | "herdr_update_available"; readonly path?: string; readonly version?: string };
type InspectionFailure = Extract<Inspection, { readonly reason: string }>;
const inspectCandidate = async (path: string, manifest: HerdrManifest | undefined): Promise<Inspection> => {
  try {
    const actualDigest = await digest(path);
    const manifestDigestMatches = manifest !== undefined && actualDigest === manifest.assets.sha256;
    const historicalDigestMatches = manifest?.releases.some((release) => release.assets.sha256 === actualDigest) === true;
    const testDigestMatches = await hasCertifiedTestHerdrDigest(path, actualDigest);
    if (manifest === undefined || (!manifestDigestMatches && !historicalDigestMatches && !testDigestMatches)) return { reason: "herdr_incompatible" };
    const [versionOutput, schemaOutput] = await Promise.all([
      execFileAsync(path, ["--version"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, encoding: "utf8" }),
      execFileAsync(path, ["api", "schema", "--json"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }),
    ]);
    const version = /herdr\s+(\d+\.\d+\.\d+)/i.exec(versionOutput.stdout)?.[1];
    let schema: unknown;
    try { schema = JSON.parse(schemaOutput.stdout) as unknown; } catch { return { reason: "herdr_response_unknown" }; }
    const protocol = isRecord(schema) && typeof schema.protocol === "number" ? schema.protocol : undefined;
    if (version === undefined) return { reason: "herdr_response_unknown" };
    const versionComparison = compareVersions(version, manifest.version);
    const releaseDigestMatches = manifest.releases.some((release) => release.version === version && release.assets.sha256 === actualDigest);
    if (versionComparison < 0 && (releaseDigestMatches || testDigestMatches)) return { reason: "herdr_update_available", path, version };
    if (versionComparison !== 0 || (!manifestDigestMatches && !testDigestMatches)) return { reason: "herdr_incompatible" };
    if (protocol === undefined) return { reason: "herdr_response_unknown" };
    if (protocol < MINIMUM_HERDR_PROTOCOL || protocol < manifest.protocol) return { reason: "herdr_protocol_unsupported" };
    return { path, version, protocol };
  } catch (error) {
    const failure = error as { stdout?: string };
    if (typeof failure.stdout === "string") {
      try {
        if (responseErrorCode(JSON.parse(failure.stdout) as unknown) === "protocol_mismatch") return { reason: "herdr_protocol_unsupported" };
      } catch {
        // The command did not return a structured response.
      }
    }
    return { reason: "herdr_incompatible" };
  }
};
const inspectBinary = async (): Promise<Inspection> => {
  const manifest = await stableManifest();
  const paths = await findBinaries();
  if (paths.length === 0) return { reason: "herdr_not_installed" };
  const failures: InspectionFailure[] = [];
  for (const path of paths) {
    const inspection = await inspectCandidate(path, manifest);
    if (!("reason" in inspection)) return inspection;
    failures.push(inspection);
  }
  return failures.find((failure) => failure.reason === "herdr_update_available")
    ?? failures.find((failure) => failure.reason === "herdr_protocol_unsupported")
    ?? failures.find((failure) => failure.reason === "herdr_response_unknown")
    ?? { reason: "herdr_incompatible" };
};
const managedHerdrPath = async (): Promise<string> => {
  const configured = configuredIsolatedHerdrPath();
  return expectedCanonicalPath(configured === undefined ? resolve(await realpath(homedir()), ".local", "bin", "herdr") : configured);
};
type HerdrUpdateCandidate =
  | { readonly operation: "install"; readonly path: string; readonly strategy: "direct_install" }
  | { readonly operation: "update"; readonly path: string; readonly version: string; readonly digest: string; readonly strategy: "direct_handoff" | "homebrew"; readonly command?: readonly string[] };
const inspectUpdateCandidate = async (manifest: HerdrManifest): Promise<HerdrUpdateCandidate | { readonly reason: string }> => {
  const managed = await managedHerdrPath();
  try {
    const candidate = managed;
    if (await realpath(candidate) !== candidate || !(await stat(candidate)).isFile()) throw new Error("not direct");
    const inspection = await inspectCandidate(candidate, manifest);
    if (!("reason" in inspection)) return { operation: "update", path: candidate, version: inspection.version, digest: await digest(candidate), strategy: "direct_handoff" };
    if (inspection.reason === "herdr_update_available" && inspection.version !== undefined) return { operation: "update", path: candidate, version: inspection.version, digest: await digest(candidate), strategy: "direct_handoff" };
    return { reason: inspection.reason };
  } catch {
    if (launchEnvironment() === "production") {
      for (const [path, brew] of [["/opt/homebrew/bin/herdr", "/opt/homebrew/bin/brew"], ["/usr/local/bin/herdr", "/usr/local/bin/brew"]] as const) try {
        if (!(await stat(path)).isFile() || !(await stat(brew)).isFile()) continue;
        const inspection = await inspectCandidate(path, manifest);
        if (!("reason" in inspection)) return { operation: "update", path, version: inspection.version, digest: await digest(path), strategy: "homebrew", command: [brew, "upgrade", "herdr"] };
        if (inspection.reason === "herdr_update_available" && inspection.version !== undefined) return { operation: "update", path, version: inspection.version, digest: await digest(path), strategy: "homebrew", command: [brew, "upgrade", "herdr"] };
      } catch { /* try the other managed prefix */ }
    }
    return { operation: "install", path: managed, strategy: "direct_install" };
  }
};
const releaseDownloadUrl = (base: string, location: string): string => {
  const target = new URL(location, base);
  const allowed = target.protocol === "https:" && target.username === "" && target.password === "" && ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"].includes(target.hostname);
  if (!allowed) throw new Error("Herdr release redirected outside the approved vendor hosts");
  return target.toString();
};
const downloadHerdrRelease = async (url: string, remainingRedirects = 2): Promise<Buffer> => {
  let status = 0;
  let headers: Readonly<Record<string, string>> = {};
  const chunks: Buffer[] = [];
  const response = await sendOutbound({
    url,
    method: "GET",
    headers: { accept: "application/octet-stream" },
    timeoutMs: 15_000,
    overallTimeoutMs: 60_000,
    maximumBytes: 128 * 1024 * 1024,
    incremental: {
      head: (nextStatus, nextHeaders) => { status = nextStatus; headers = nextHeaders; },
      chunk: (bytes) => { if (status >= 200 && status < 300) chunks.push(Buffer.from(bytes)); return true; },
    },
  });
  if (status >= 200 && status < 300) return Buffer.concat(chunks);
  if ([301, 302, 303, 307, 308].includes(response.status) && remainingRedirects > 0 && typeof headers.location === "string") return downloadHerdrRelease(releaseDownloadUrl(url, headers.location), remainingRedirects - 1);
  throw new Error(`Herdr release download failed with status ${response.status}`);
};
const installHerdrRelease = async (plan: Extract<HerdrUpdatePlan, { readonly status: "ready" }>, manifest: HerdrManifest): Promise<void> => {
  if (plan.operation !== "install" || plan.strategy !== "direct_install" || plan.targetVersion !== manifest.version || plan.targetDigest !== manifest.assets.sha256 || plan.targetUrl !== manifest.assets.url) throw new Error("Herdr install plan no longer matches the vendor manifest");
  const target = await managedHerdrPath();
  if (plan.targetPath !== target) throw new Error("Herdr install target changed");
  const parent = dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await realpath(parent) !== expectedCanonicalPath(parent)) throw new Error("Herdr install directory is not canonical");
  try { await lstat(target); throw new Error("Herdr appeared before installation completed"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const bytes = await downloadHerdrRelease(plan.targetUrl);
  if (createHash("sha256").update(bytes).digest("hex") !== plan.targetDigest) throw new Error("Herdr release digest did not match the vendor manifest");
  const temporary = join(parent, `.herdr-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, bytes, { mode: 0o700, flag: "wx" });
    await chmod(temporary, 0o700);
    const inspection = await inspectCandidate(temporary, manifest);
    if ("reason" in inspection || inspection.version !== plan.targetVersion) throw new Error("Herdr release did not pass compatibility inspection");
    await link(temporary, target);
  } finally {
    try { await unlink(temporary); } catch { /* The temporary may not have been created. */ }
  }
};
const recordsFrom = (value: unknown, key: string): readonly JsonRecord[] => {
  const result = responseResult(value);
  if (result === undefined || !Array.isArray(result[key]) || !result[key].every(isRecord)) throw new Error(`invalid Herdr response: ${key}`);
  return result[key];
};
const panesFrom = (value: unknown): readonly JsonRecord[] => recordsFrom(value, "panes");
const workspacesFrom = (value: unknown): readonly JsonRecord[] => recordsFrom(value, "workspaces");
const paneId = (pane: JsonRecord): string | undefined => text(pane.pane_id) ? pane.pane_id : undefined;
const paneAgent = (pane: JsonRecord): string | undefined => { const value = pane.agent ?? pane.display_agent; return text(value) ? value.toLowerCase() : undefined; };
const attachmentAgentName = (generation: number): string => `connect-g${generation}-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const paneAttachmentGeneration = (pane: JsonRecord): number | undefined => {
  if (!text(pane.name)) return undefined;
  const match = /^connect-g([1-9][0-9]*)-[a-f0-9]{12}$/.exec(pane.name);
  if (match === null) return undefined;
  const generation = Number(match[1]);
  return Number.isSafeInteger(generation) ? generation : undefined;
};
const paneHasCurrentAttachmentGeneration = (pane: JsonRecord, leaf: HerdrAttachmentLeaf): boolean => paneAttachmentGeneration(pane) === leaf.attachmentGeneration;
type PaneAttachmentGenerationState = "current" | "stale" | "unknown";
const paneAttachmentGenerationState = async (binaryPath: string, pane: JsonRecord, kind: string, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>): Promise<PaneAttachmentGenerationState> => {
  const target = paneId(pane);
  if (target === undefined) return "unknown";
  try {
    const agents = recordsFrom(await runHerdr(binaryPath, ["agent", "list"], environment), "agents").filter((agent) => paneId(agent) === target);
    if (agents.length !== 1 || paneAgent(agents[0]) !== kind) return "unknown";
    const generation = paneAttachmentGeneration(agents[0]);
    return generation === undefined ? "unknown" : generation === leaf.attachmentGeneration ? "current" : "stale";
  } catch { return "unknown"; }
};
type PaneSession = { readonly status: "absent" } | { readonly status: "invalid" } | { readonly status: "valid"; readonly id: string };
const paneSession = (pane: JsonRecord): PaneSession => {
  const session = pane.agent_session;
  if (session === undefined || session === null) return { status: "absent" };
  return isRecord(session) && session.source === "herdr:opencode" && session.agent === "opencode" && session.kind === "id" && text(session.value) ? { status: "valid", id: session.value } : { status: "invalid" };
};
const paneSessionId = (pane: JsonRecord): string | undefined => { const session = paneSession(pane); return session.status === "valid" ? session.id : undefined; };
const hasValidAgentMetadata = (pane: JsonRecord): boolean => ["agent", "display_agent"].every((key) => {
  const value = pane[key];
  return value === undefined || value === null || text(value);
}) && (pane.agent === undefined || pane.display_agent === undefined || pane.agent === null || pane.display_agent === null || String(pane.agent).toLowerCase() === String(pane.display_agent).toLowerCase());
type ForegroundProcess = { readonly pid: number; readonly name: string; readonly argv?: readonly string[]; readonly cwd?: string };
const decodeForegroundProcesses = (value: unknown): readonly ForegroundProcess[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const result = value.map((entry): ForegroundProcess | undefined => {
    if (!isRecord(entry) || typeof entry.pid !== "number" || !Number.isSafeInteger(entry.pid) || entry.pid <= 0 || !text(entry.name)) return undefined;
    return {
      pid: entry.pid,
      name: entry.name.toLowerCase(),
      argv: Array.isArray(entry.argv) && entry.argv.every(text) ? entry.argv : undefined,
      cwd: text(entry.cwd) ? entry.cwd : undefined,
    };
  });
  return result.every((entry): entry is ForegroundProcess => entry !== undefined) ? result : undefined;
};
const processInfoIsShell = async (binaryPath: string, pane: JsonRecord, environment: Readonly<Record<string, string>> = {}): Promise<boolean | undefined> => {
  const target = paneId(pane);
  if (target === undefined) return undefined;
  try {
    const processInfo = responseResult(await runHerdr(binaryPath, ["pane", "process-info", "--pane", target], environment))?.process_info;
    const processes = isRecord(processInfo) && processInfo.pane_id === target && typeof processInfo.shell_pid === "number" ? decodeForegroundProcesses(processInfo.foreground_processes) : undefined;
    if (processes === undefined || processes.length === 0) return undefined;
    const shells = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "login"]);
    return processes.every((process) => shells.has(process.name));
  } catch {
    return undefined;
  }
};
const processInfo = async (binaryPath: string, pane: JsonRecord, environment: Readonly<Record<string, string>> = {}): Promise<readonly ForegroundProcess[] | undefined> => {
  const target = paneId(pane);
  if (target === undefined) return undefined;
  try {
    const info = responseResult(await runHerdr(binaryPath, ["pane", "process-info", "--pane", target], environment))?.process_info;
    return isRecord(info) && info.pane_id === target ? decodeForegroundProcesses(info.foreground_processes) : undefined;
  } catch { return undefined; }
};
const textExecutable = async (pid: number): Promise<string | undefined> => {
  try {
    const { stdout } = await execFileAsync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
    let textRecord = false;
    for (const line of stdout.split(/\r?\n/)) {
      if (line.toLowerCase() === "ftxt") { textRecord = true; continue; }
      if (textRecord && line.startsWith("n") && line.length > 1) return await realpath(line.slice(1));
    }
  } catch {
    // The process may exit while the pane is being reconciled.
  }
  return undefined;
};
const sameArguments = (actual: readonly string[] | undefined, expected: readonly string[]): boolean => actual !== undefined && actual.length === expected.length && actual.every((value, index) => value === expected[index]);
const processIsAttachment = async (process: ForegroundProcess, leaf: HerdrAttachmentLeaf, folder: string, expectedTail: readonly string[]): Promise<boolean> => {
  if (process.cwd === undefined || !sameArguments(process.argv?.slice(1), expectedTail)) return false;
  try { return await realpath(process.cwd) === folder && await textExecutable(process.pid) === leaf.executablePath; } catch { return false; }
};
type ProcessState = "live" | "resumed" | "shell" | "unknown";
const processState = async (binaryPath: string, pane: JsonRecord, leaf: HerdrAttachmentLeaf, folder: string, sessionId?: string, environment: Readonly<Record<string, string>> = {}): Promise<ProcessState> => {
  const processes = await processInfo(binaryPath, pane, environment);
  if (processes === undefined || processes.length === 0) return "unknown";
  const ordinaryTail = leaf.argv.slice(1);
  const resumeTail = sessionId === undefined ? undefined : ["--session", sessionId];
  const agents: ProcessState[] = [];
  for (const process of processes) {
    const ordinary = await processIsAttachment(process, leaf, folder, ordinaryTail);
    const resumed = resumeTail !== undefined && await processIsAttachment(process, leaf, folder, resumeTail);
    if (ordinary && resumed) return "unknown";
    if (ordinary) agents.push("live");
    if (resumed) agents.push("resumed");
  }
  if (agents.length > 1) return "unknown";
  if (agents.length === 1) return agents[0];
  const shells = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "login"]);
  return processes.every((process) => shells.has(process.name)) ? "shell" : "unknown";
};
const sameFolder = async (pane: JsonRecord, folder: string): Promise<boolean> => {
  const candidate = pane.foreground_cwd ?? pane.cwd;
  if (!text(candidate)) return false;
  try { return await realpath(candidate) === folder; } catch { return false; }
};

const agentLaunchEnvironment = async (kind: string, leaf: HerdrAttachmentLeaf): Promise<Readonly<Record<string, string>> | undefined> => {
  const direct = basename(leaf.executablePath) === kind ? [dirname(leaf.executablePath)] : [];
  const configured = (process.env.PATH ?? "").split(delimiter).filter((value) => value.length > 0);
  for (const directory of new Set([...direct, ...configured, ...SYSTEM_PATH.split(delimiter)])) {
    try {
      if (await realpath(join(directory, kind)) === leaf.executablePath) return {
        PATH: `${directory}:${SYSTEM_PATH}`,
        ...(kind === HERDR_KINDS.opencode ? {
          OPENCODE_CONFIG: leaf.configPath,
          OPENCODE_CONFIG_DIR: dirname(leaf.configPath),
        } : {}),
      };
    }
    catch { /* This search path entry does not own the certified executable. */ }
  }
  return undefined;
};

const paneEnvironmentArguments = (environment: Readonly<Record<string, string>>): readonly string[] =>
  ["PATH", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"].flatMap((key) => {
    const value = environment[key];
    return value === undefined ? [] : ["--env", `${key}=${value}`];
  });

const startedAgent = (value: unknown): JsonRecord | undefined => {
  const result = responseResult(value);
  return result?.type === "agent_started" && isRecord(result.agent) ? result.agent : undefined;
};

const freshPaneRemainsAvailable = async (binaryPath: string, target: string, folder: string, environment: Readonly<Record<string, string>>): Promise<boolean> => {
  try {
    const pane = responseResult(await runHerdr(binaryPath, ["pane", "get", target], environment))?.pane;
    return isRecord(pane)
      && paneId(pane) === target
      && paneAgent(pane) === undefined
      && paneSession(pane).status === "absent"
      && await sameFolder(pane, folder)
      && await processInfoIsShell(binaryPath, pane, environment) === true;
  } catch { return false; }
};

const startFreshAgent = async (binaryPath: string, target: string, folder: string, kind: string, name: string, argv: readonly string[], environment: Readonly<Record<string, string>>): Promise<JsonRecord | undefined> => {
  const args = ["agent", "start", name, "--kind", kind, "--pane", target, "--timeout", String(AGENT_START_TIMEOUT_MS), "--", ...argv];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { return startedAgent(await runHerdr(binaryPath, args, environment, AGENT_START_PROCESS_TIMEOUT_MS)); }
    catch (error) {
      const retryable = new Set(["timeout", "agent_start_failed", "agent_name_not_found"]).has(commandErrorCode(error) ?? "");
      if (attempt !== 0 || !retryable || !await freshPaneRemainsAvailable(binaryPath, target, folder, environment)) throw error;
    }
  }
  return undefined;
};

const waitForAutoResume = async (binaryPath: string, target: string, folder: string, kind: string, leaf: HerdrAttachmentLeaf, sessionId: string, environment: Readonly<Record<string, string>>): Promise<"resumed" | "stale" | "unknown"> => {
  const deadline = Date.now() + COMMAND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const pane = responseResult(await runHerdr(binaryPath, ["pane", "get", target], environment))?.pane;
      if (!isRecord(pane) || paneId(pane) !== target || paneSessionId(pane) !== sessionId || (paneAgent(pane) !== undefined && paneAgent(pane) !== kind) || !(await sameFolder(pane, folder))) return "unknown";
      const state = await processState(binaryPath, pane, leaf, folder, sessionId, environment);
      if (state === "resumed") {
        const generation = await paneAttachmentGenerationState(binaryPath, pane, kind, leaf, environment);
        return generation === "current" ? "resumed" : generation;
      }
    } catch { /* bounded retry while Herdr restores the client */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return "unknown";
};

const openInPane = async (binaryPath: string, folder: string, kind: string, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, ensureReady: () => Promise<ServerReadiness>): Promise<HerdrOpenOutcome> => {
  const readiness = await ensureReady();
  if (readiness === "incompatible") return { status: "unavailable", reason: "agent_or_herdr_version_drift" };
  if (readiness === "unknown") return { status: "unknown", reason: "herdr_server_start_unknown" };
  let workspaces: readonly JsonRecord[];
  try { workspaces = workspacesFrom(await runHerdr(binaryPath, ["workspace", "list"], environment)); }
  catch (error) {
    if (error instanceof HerdrCommandError && error.stdout) {
      try { if (responseErrorCode(JSON.parse(error.stdout) as unknown) === "protocol_mismatch") return { status: "unavailable", reason: "herdr_protocol_unsupported" }; } catch { /* bounded fallback */ }
    }
    return { status: "unknown", reason: "open_outcome_unknown" };
  }
  const matchingPanes: JsonRecord[] = [];
  for (const workspace of workspaces) {
    const workspaceId = text(workspace.workspace_id) ? workspace.workspace_id : undefined;
    if (workspaceId === undefined) continue;
    let panes: readonly JsonRecord[];
    try { panes = panesFrom(await runHerdr(binaryPath, ["pane", "list", "--workspace", workspaceId], environment)); } catch { return { status: "unknown", reason: "open_outcome_unknown" }; }
    for (const pane of panes) if (await sameFolder(pane, folder)) matchingPanes.push(pane);
  }
  if (matchingPanes.some((pane) => !hasValidAgentMetadata(pane))) return { status: "unknown", reason: "open_outcome_unknown" };
  const sessionCandidates: Array<{ readonly pane: JsonRecord; readonly id: string }> = [];
  for (const pane of matchingPanes) {
    const session = paneSession(pane);
    if (session.status === "invalid") return { status: "unknown", reason: "open_outcome_unknown" };
    if (session.status === "valid") {
      if (paneAgent(pane) !== undefined && paneAgent(pane) !== kind) return { status: "unknown", reason: "open_outcome_unknown" };
      sessionCandidates.push({ pane, id: session.id });
    }
  }
  if (sessionCandidates.length > 1) return { status: "unavailable", reason: "native_session_ambiguous" };
  const compatiblePanes = matchingPanes.filter((pane) => paneSession(pane).status === "valid" || paneAgent(pane) === kind);
  if (compatiblePanes.length > 1) return { status: "unavailable", reason: "workspace_or_pane_ambiguous" };
  const sessionCandidate = sessionCandidates[0];
  if (sessionCandidate !== undefined) {
    const target = paneId(sessionCandidate.pane);
    if (target === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
    let state = await processState(binaryPath, sessionCandidate.pane, leaf, folder, sessionCandidate.id, environment);
    if (readiness === "started") {
      const resumed = await waitForAutoResume(binaryPath, target, folder, kind, leaf, sessionCandidate.id, environment);
      if (resumed === "stale") return { status: "unavailable", reason: "attachment_generation_stale" };
      state = resumed;
    }
    if (state === "resumed" || (state === "live" && readiness === "already_running")) {
      const generation = await paneAttachmentGenerationState(binaryPath, sessionCandidate.pane, kind, leaf, environment);
      if (generation === "stale") return { status: "unavailable", reason: "attachment_generation_stale" };
      if (generation === "unknown") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
      const reconciled = await focusAndReconcileWithRetry(binaryPath, target, folder, kind, leaf, environment, sessionCandidate.id);
      return reconciled === "live" ? { status: readiness === "started" ? "resumed" : "focused", paneId: target } : reconciled === "focus_failed" ? { status: "unavailable", reason: "focus_failed" } : { status: "unknown", reason: reconciled };
    }
    if (state === "live") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
    if (state === "unknown") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
    try {
      const resumed = await runHerdr(binaryPath, ["agent", "start", attachmentAgentName(leaf.attachmentGeneration), "--kind", kind, "--pane", target, "--timeout", String(AGENT_START_TIMEOUT_MS), "--", "--session", sessionCandidate.id], environment, AGENT_START_PROCESS_TIMEOUT_MS);
      const agent = startedAgent(resumed);
      if (!isRecord(agent) || agent.agent !== kind || agent.pane_id !== target || !paneHasCurrentAttachmentGeneration(agent, leaf)) return { status: "unknown", reason: "open_outcome_unknown" };
      const reconciled = await focusAndReconcileWithRetry(binaryPath, target, folder, kind, leaf, environment, sessionCandidate.id);
      return reconciled === "live" ? { status: "resumed", paneId: target } : reconciled === "focus_failed" ? { status: "unavailable", reason: "focus_failed" } : { status: "unknown", reason: reconciled };
    } catch { return { status: "unknown", reason: "open_outcome_unknown" }; }
  }
  const existing = matchingPanes.filter((pane) => paneAgent(pane) === kind);
  if (existing.length === 1) {
    const target = paneId(existing[0]);
    if (target === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
    const state = await processState(binaryPath, existing[0], leaf, folder, undefined, environment);
    if (state === "unknown" || state === "resumed") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
    if (state === "live") {
      const generation = await paneAttachmentGenerationState(binaryPath, existing[0], kind, leaf, environment);
      if (generation === "stale") return { status: "unavailable", reason: "attachment_generation_stale" };
      if (generation === "unknown") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
      const reconciled = await focusAndReconcileWithRetry(binaryPath, target, folder, kind, leaf, environment);
      return reconciled === "live" ? { status: "focused", paneId: target } : reconciled === "focus_failed" ? { status: "unavailable", reason: "focus_failed" } : { status: "unknown", reason: reconciled };
    }
    return { status: "unavailable", reason: "native_session_absent" };
  }
  const shells: JsonRecord[] = [];
  for (const pane of matchingPanes) {
    if (paneAgent(pane) !== undefined) continue;
    const isShell = await processInfoIsShell(binaryPath, pane, environment);
    if (isShell === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
    if (isShell) shells.push(pane);
  }
  if (shells.length > 1) return { status: "unavailable", reason: "workspace_or_pane_ambiguous" };
  let targetPane: JsonRecord | undefined;
  try {
    const created = responseResult(await runHerdr(binaryPath, ["workspace", "create", "--cwd", folder, "--label", "Enclavis Connect", ...paneEnvironmentArguments(environment), "--no-focus"], environment));
    targetPane = created?.type === "workspace_created" && isRecord(created.root_pane) ? created.root_pane : undefined;
  } catch { return { status: "unknown", reason: "open_outcome_unknown" }; }
  const target = targetPane === undefined ? undefined : paneId(targetPane);
  if (target === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
  const name = attachmentAgentName(leaf.attachmentGeneration);
  try {
    const agent = await startFreshAgent(binaryPath, target, folder, kind, name, leaf.argv.slice(1), environment);
    if (!isRecord(agent) || agent.agent !== kind || agent.pane_id !== target || !paneHasCurrentAttachmentGeneration(agent, leaf)) return { status: "unknown", reason: "open_outcome_unknown" };
    const reconciled = await focusAndReconcileWithRetry(binaryPath, target, folder, kind, leaf, environment);
    return reconciled === "live" ? { status: "fresh_start", paneId: target } : reconciled === "focus_failed" ? { status: "unavailable", reason: "focus_failed" } : { status: "unknown", reason: reconciled };
  } catch (error) {
    if (error instanceof HerdrCommandError && error.stdout) {
      try { const response = JSON.parse(error.stdout) as unknown; if (responseErrorCode(response) === "protocol_mismatch") return { status: "unavailable", reason: "herdr_protocol_unsupported" }; if (responseError(response)?.includes("ambiguous") === true) return { status: "unavailable", reason: "workspace_or_pane_ambiguous" }; } catch { /* bounded fallback */ }
    }
    return { status: "unknown", reason: "open_outcome_unknown" };
  }
};

const reconcilePane = async (binaryPath: string, target: string, folder: string, kind: string, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, sessionId?: string): Promise<"live" | "focus_failed" | "unknown"> => {
  try {
    const process = await runHerdr(binaryPath, ["pane", "get", target], environment);
    const pane = responseResult(process)?.pane;
    if (!isRecord(pane)) return "unknown";
    const agentMatches = paneAgent(pane) === kind;
    const sessionMatches = sessionId !== undefined && paneSessionId(pane) === sessionId && (paneAgent(pane) === undefined || agentMatches);
    if (paneId(pane) !== target || !(sessionId === undefined ? agentMatches : sessionMatches) || !(await sameFolder(pane, folder))) return "unknown";
    if (pane.focused !== true) return "focus_failed";
    const state = await processState(binaryPath, pane, leaf, folder, sessionId, environment);
    return (state === "live" || state === "resumed") && await paneAttachmentGenerationState(binaryPath, pane, kind, leaf, environment) === "current" ? "live" : "unknown";
  } catch { return "unknown"; }
};

const focusVisibleSurface = async (binaryPath: string, environment: Readonly<Record<string, string>>): Promise<"live" | "focus_failed"> =>
  await launchVisibleHerdr(binaryPath, environment) ? "live" : "focus_failed";
type FocusReconciliation = "live" | "focus_failed" | "open_outcome_unknown";
const focusAndReconcile = async (binaryPath: string, target: string, folder: string, kind: string, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, sessionId?: string): Promise<FocusReconciliation> => {
  try {
    const current = responseResult(await runHerdr(binaryPath, ["pane", "get", target], environment))?.pane;
    if (!isRecord(current) || await paneAttachmentGenerationState(binaryPath, current, kind, leaf, environment) !== "current") return "open_outcome_unknown";
    const focused = await runHerdr(binaryPath, ["agent", "focus", target], environment);
    const agent = responseResult(focused)?.agent;
    if (!isRecord(agent) || agent.agent !== kind || agent.pane_id !== target || !paneHasCurrentAttachmentGeneration(agent, leaf)) return "open_outcome_unknown";
    if (agent.focused !== true) return "focus_failed";
    const paneState = await reconcilePane(binaryPath, target, folder, kind, leaf, environment, sessionId);
    if (paneState === "focus_failed") return "focus_failed";
    if (paneState === "unknown") return "open_outcome_unknown";
    return await focusVisibleSurface(binaryPath, environment);
  } catch { return "open_outcome_unknown"; }
};
const focusAndReconcileWithRetry = async (binaryPath: string, target: string, folder: string, kind: string, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, sessionId?: string): Promise<FocusReconciliation> => {
  const first = await focusAndReconcile(binaryPath, target, folder, kind, leaf, environment, sessionId);
  if (first !== "focus_failed") return first;
  await new Promise((resolve) => setTimeout(resolve, 100));
  return focusAndReconcile(binaryPath, target, folder, kind, leaf, environment, sessionId);
};

const isAttachmentLeaf = async (leaf: HerdrAttachmentLeaf | undefined, agentId: string, folder?: string): Promise<boolean> => {
  const expectedKind = herdrKindFor(agentId);
  if (leaf === undefined || expectedKind === undefined || (leaf.environment !== undefined && Object.keys(leaf.environment).length > 0) || leaf.grantTokenEnvironmentVariable !== undefined || !Number.isSafeInteger(leaf.attachmentGeneration) || leaf.attachmentGeneration < 1 || !text(leaf.installationVersion) || leaf.herdrKind !== expectedKind || !isAbsolute(leaf.executablePath) || !isAbsolute(leaf.configPath) || !Array.isArray(leaf.argv) || leaf.argv.length === 0 || !leaf.argv.every(text) || leaf.argv[0] !== leaf.executablePath || !isAbsolute(leaf.cwd)) return false;
  try {
    if (!(await stat(leaf.executablePath)).isFile() || await realpath(leaf.executablePath) !== leaf.executablePath) return false;
    return folder === undefined || await realpath(leaf.cwd) === folder;
  } catch {
    return false;
  }
};
const sameAttachmentLeaf = (left: HerdrAttachmentLeaf, right: HerdrAttachmentLeaf): boolean => left.attachmentGeneration === right.attachmentGeneration
  && left.installationVersion === right.installationVersion
  && left.herdrKind === right.herdrKind
  && left.executablePath === right.executablePath
  && left.configPath === right.configPath
  && left.cwd === right.cwd
  && JSON.stringify(left.argv) === JSON.stringify(right.argv);

export const createHerdrHost = (options: { readonly attachmentLeaf?: (agentId: string, cwd?: string) => Promise<HerdrAttachmentLeaf | undefined> } = {}): HerdrHost => {
  const handles = new Map<string, FolderHandle>();
  const updates = new Map<string, Extract<HerdrUpdatePlan, { readonly status: "ready" }> & { readonly targetProtocol: number; readonly integrationLeaf?: HerdrAttachmentLeaf }>();
  let snapshotCache: { readonly at: number; readonly value: WorkbenchSnapshotV1 } | undefined;
  let serverStartAttempt: Promise<ServerReadiness> | undefined;
  const ensureInstanceServer = (binaryPath: string, expectedVersion: string, environment: Readonly<Record<string, string>>): Promise<ServerReadiness> => {
    serverStartAttempt ??= ensureServer(binaryPath, expectedVersion, environment).finally(() => { serverStartAttempt = undefined; });
    return serverStartAttempt;
  };
  const purgeExpiredHandles = () => { const now = Date.now(); for (const [key, handle] of handles) if (handle.expiresAt <= now) handles.delete(key); };
  return {
    snapshot: async () => {
      if (snapshotCache !== undefined && Date.now() - snapshotCache.at < UPDATE_INSPECTION_TTL_MS) return snapshotCache.value;
      const manifest = await stableManifest();
      const found = await inspectBinary();
      // A Workbench Connect cannot use, with no managed copy beside it, is fixed
      // by installing the verified release, so it is reported as not installed.
      const unusable = "reason" in found && found.reason !== "herdr_not_installed" && found.reason !== "herdr_update_available";
      const candidate = unusable && manifest !== undefined ? await inspectUpdateCandidate(manifest) : undefined;
      const inspection: Inspection = candidate !== undefined && "operation" in candidate && candidate.operation === "install" ? { reason: "herdr_not_installed" } : found;
      const leaf = "reason" in inspection ? undefined : await options.attachmentLeaf?.("opencode");
      const leafCurrent = leaf !== undefined && await isAttachmentLeaf(leaf, "opencode");
      const server = "reason" in inspection ? undefined : await serverState(inspection.path, inspection.version, 1_000);
      const integrationCurrent = leafCurrent ? await hasCurrentOpenCodeIntegration(leaf) : undefined;
      const value: WorkbenchSnapshotV1 = "reason" in inspection
        ? { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: inspection.reason === "herdr_response_unknown" ? "herdr_incompatible" : inspection.reason, desktopOnly: true, provenance: HERDR_PROVENANCE, observedVersion: inspection.version, targetVersion: manifest?.version, ...(inspection.reason === "herdr_update_available" ? { updateAvailable: true as const } : {}) }
        : leafCurrent && integrationCurrent === false
          ? { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_integration_unavailable", desktopOnly: true, provenance: HERDR_PROVENANCE, observedVersion: inspection.version, targetVersion: manifest?.version }
          : server === "absent" || server === "running"
              ? { schema: "WorkbenchSnapshotV1", status: "ready", desktopOnly: true, compatibleAgentIds: ["opencode"], provenance: HERDR_PROVENANCE, observedVersion: inspection.version, targetVersion: manifest?.version, ...(inspection.version !== manifest?.version ? { updateAvailable: true as const } : {}) }
              : { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_incompatible", desktopOnly: true, provenance: HERDR_PROVENANCE, observedVersion: inspection.version, targetVersion: manifest?.version };
      snapshotCache = { at: Date.now(), value };
      return value;
    },
    prepareUpdate: async () => {
      const manifest = await stableManifest();
      const now = Date.now();
      for (const [id, update] of updates) if (Date.parse(update.expiresAt) <= now) updates.delete(id);
      if (manifest === undefined) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: "herdr_manifest_unavailable" };
      const inspection = await inspectUpdateCandidate(manifest);
      if ("reason" in inspection) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: inspection.reason };
      const target = manifest.assets;
      if (target === undefined) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: "herdr_platform_asset_unavailable" };
      const attachmentLeaf = await options.attachmentLeaf?.("opencode");
      const integrationLeaf = await isAttachmentLeaf(attachmentLeaf, "opencode") && attachmentLeaf !== undefined && !await hasCurrentOpenCodeIntegration(attachmentLeaf) ? attachmentLeaf : undefined;
      const operation = inspection.operation === "update" && inspection.version === manifest.version ? "repair" as const : inspection.operation;
      if (operation === "repair" && integrationLeaf === undefined) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: "herdr_already_current" };
      const planId = randomUUID(); const expiresAt = new Date(Date.now() + 30_000).toISOString();
      const integration = integrationLeaf === undefined ? undefined : { agentId: "opencode" as const, attachmentGeneration: integrationLeaf.attachmentGeneration, configPathDigest: createHash("sha256").update(integrationLeaf.configPath).digest("hex") };
      const strategy = operation === "repair" ? "integration_repair" as const : inspection.strategy;
      const planBase = { operation, planId, expiresAt, targetPath: inspection.path, targetVersion: manifest.version, targetDigest: target.sha256, targetUrl: target.url, strategy, provenance: HERDR_PROVENANCE, ...(integration === undefined ? {} : { integration }), ...(inspection.operation === "update" ? { observedPath: inspection.path, observedVersion: inspection.version, observedDigest: inspection.digest, ...(inspection.command === undefined ? {} : { command: inspection.command }) } : {}) } as const;
      const planDigest = createHash("sha256").update(JSON.stringify(planBase)).digest("hex");
      const plan = { schema: "WorkbenchUpdatePlanV1" as const, status: "ready" as const, ...planBase, planDigest };
      updates.set(planId, { ...plan, targetProtocol: manifest.protocol, ...(integrationLeaf === undefined ? {} : { integrationLeaf }) });
      return plan;
    },
    applyUpdate: async (planId, confirmation) => {
      try {
        const plan = updates.get(planId); updates.delete(planId);
        if (plan === undefined || plan.planDigest !== confirmation.planDigest || plan.planId !== confirmation.planId || Date.parse(plan.expiresAt) <= Date.now()) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_or_expired_update_plan" };
        if (confirmation.decision === "deny") return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "owner_denied" };
        const manifest = await stableManifest();
        if (manifest === undefined) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "herdr_manifest_unavailable" };
        let settledPath: string;
        let serverBefore: ServerState = "absent";
        if (plan.operation === "install") {
          await installHerdrRelease(plan, manifest);
          settledPath = plan.targetPath;
        } else if (plan.observedPath === undefined || plan.observedVersion === undefined || plan.observedDigest === undefined) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_update_plan" };
        else {
          settledPath = plan.observedPath;
          if (plan.strategy === "direct_handoff" || plan.strategy === "integration_repair") {
            const managed = await managedHerdrPath();
            if (plan.observedPath !== managed || await realpath(plan.observedPath) !== managed || !(await stat(plan.observedPath)).isFile() || await digest(plan.observedPath) !== plan.observedDigest) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "herdr_observed_bytes_changed" };
          } else if (plan.strategy === "homebrew") {
            if (await digest(plan.observedPath) !== plan.observedDigest) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "herdr_observed_bytes_changed" };
          } else return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_update_strategy" };
          if (plan.operation !== "repair") {
            serverBefore = await serverState(plan.observedPath, plan.observedVersion, 1_000);
            if (plan.strategy === "direct_handoff") await execFileAsync(plan.observedPath, ["update", "--handoff"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
            else if (plan.command?.length === 3 && plan.command[1] === "upgrade" && plan.command[2] === "herdr") await execFileAsync(plan.command[0], [plan.command[1], plan.command[2]], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
            else return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_update_strategy" };
          }
        }
        const settledDigest = await digest(settledPath);
        const { stdout: settledVersionOutput } = await execFileAsync(settledPath, ["--version"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, encoding: "utf8" });
        const settledVersion = /herdr\s+(\d+\.\d+\.\d+)/i.exec(settledVersionOutput)?.[1];
        if (settledVersion !== plan.targetVersion || settledDigest !== plan.targetDigest) return { schema: "WorkbenchUpdateResultV1", status: "pending", reason: "herdr_update_not_yet_settled" };
        if (plan.integration !== undefined) {
          const plannedLeaf = plan.integrationLeaf;
          const currentLeaf = await options.attachmentLeaf?.("opencode");
          if (plannedLeaf === undefined || currentLeaf === undefined || !sameAttachmentLeaf(plannedLeaf, currentLeaf) || !await isAttachmentLeaf(currentLeaf, "opencode") || currentLeaf.attachmentGeneration !== plan.integration.attachmentGeneration || createHash("sha256").update(currentLeaf.configPath).digest("hex") !== plan.integration.configPathDigest) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "opencode_attachment_changed" };
          await installCurrentOpenCodeIntegration(settledPath, currentLeaf);
          const settledLeaf = await options.attachmentLeaf?.("opencode");
          if (settledLeaf === undefined || !sameAttachmentLeaf(currentLeaf, settledLeaf) || !await isAttachmentLeaf(settledLeaf, "opencode") || !await hasCurrentOpenCodeIntegration(settledLeaf)) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "opencode_integration_not_settled" };
        }
        if (serverBefore !== "absent") {
          let runtimeState = await serverState(settledPath, plan.targetVersion, 1_000);
          if (runtimeState !== "running") {
            try { await runHerdrApi("server.live_handoff", { expected_protocol: plan.targetProtocol, expected_version: plan.targetVersion, import_exe: settledPath }); } catch { /* Poll the postcondition because handoff can close the old socket before replying. */ }
            const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
            while (Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              runtimeState = await serverState(settledPath, plan.targetVersion, 500);
              if (runtimeState === "running") break;
            }
          }
          if (runtimeState !== "running" && launchEnvironment() === "isolated") {
            const leaf = await options.attachmentLeaf?.("opencode");
            const environment = leaf !== undefined && await isAttachmentLeaf(leaf, "opencode") ? await agentLaunchEnvironment(HERDR_KINDS.opencode, leaf) : undefined;
            if (environment !== undefined) {
              const recovery = await ensureServer(settledPath, plan.targetVersion, environment);
              if (recovery === "already_running" || recovery === "started") runtimeState = "running";
            }
          }
          if (runtimeState !== "running") return { schema: "WorkbenchUpdateResultV1", status: "pending", reason: "herdr_server_handoff_not_settled" };
        }
        return { schema: "WorkbenchUpdateResultV1", status: "settled", version: settledVersion, digest: plan.targetDigest };
      } catch (error) { return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: error instanceof Error ? error.message.slice(0, 512) : "herdr_update_failed" }; }
      finally { snapshotCache = undefined; }
    },
    issueFolderHandle: async (folderPath) => {
      purgeExpiredHandles();
      if (!isAbsolute(folderPath)) return { status: "unavailable", reason: "folder_missing_or_replaced" };
      let folder: string;
      try {
        folder = await realpath(resolve(folderPath));
        const details = await stat(folder, { bigint: true });
        if (!details.isDirectory()) return { status: "unavailable", reason: "folder_not_directory" };
        await access(folder, constants.R_OK | constants.X_OK);
        const handle = randomUUID();
        handles.set(handle, { path: folder, device: details.dev, inode: details.ino, expiresAt: Date.now() + FOLDER_HANDLE_TTL_MS });
        return { status: "issued", folderHandle: handle };
      } catch (error) {
        const code = (error as { code?: string }).code;
        return { status: "unavailable", reason: code === "EACCES" || code === "EPERM" ? "folder_access_denied" : "folder_missing_or_replaced" };
      }
    },
    openAgentPane: async ({ folderHandle, agentKind }) => {
      purgeExpiredHandles();
      const handle = handles.get(folderHandle);
      if (handle === undefined || handle.expiresAt <= Date.now()) return { status: "unavailable", reason: "folder_handle_expired" };
      handles.delete(folderHandle);
      try {
        const [folder, details] = await Promise.all([realpath(handle.path), stat(handle.path, { bigint: true })]);
        if (!details.isDirectory() || folder !== handle.path || details.dev !== handle.device || details.ino !== handle.inode) return { status: "unavailable", reason: "folder_missing_or_replaced" };
        await access(handle.path, constants.R_OK | constants.X_OK);
      }
      catch (error) { const code = (error as { code?: string }).code; return { status: "unavailable", reason: code === "EACCES" || code === "EPERM" ? "folder_access_denied" : "folder_missing_or_replaced" }; }
      const herdrKind = herdrKindFor(agentKind);
      if (herdrKind === undefined) return { status: "unsupported", reason: "native_session_incompatible" };
      const leaf = await options.attachmentLeaf?.(agentKind, handle.path);
      if (!await isAttachmentLeaf(leaf, agentKind, handle.path) || leaf === undefined) return { status: "unavailable", reason: "attachment_not_active" };
      const environment = await agentLaunchEnvironment(herdrKind, leaf);
      if (environment === undefined) return { status: "unavailable", reason: "agent_or_herdr_version_drift" };
      const inspection = await inspectBinary();
      if ("reason" in inspection) return inspection.reason === "herdr_response_unknown" ? { status: "unknown", reason: "open_outcome_unknown" } : { status: "unavailable", reason: inspection.reason };
      const readiness = await ensureInstanceServer(inspection.path, inspection.version, environment);
      if (readiness === "already_running" || readiness === "started") {
        if (!await hasCurrentOpenCodeIntegration(leaf)) return { status: "unavailable", reason: "native_session_incompatible" };
      }
      return openInPane(inspection.path, handle.path, herdrKind, leaf, environment, async () => readiness);
    },
  };
};
