import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { readFile, realpath, stat } from "node:fs/promises";
import type { WorkbenchSnapshotV1 } from "../../contracts/types.js";
import type { AgentAttachmentLeafV1 } from "../../agent-access/index.js";

const execFileAsync = promisify(execFile);
const HERDR_VERSION = "0.8.2";
const HERDR_PROTOCOL = 20;
const HERDR_SHA256 = "3e0f0c2d5edc41f592963ef90f5d872db801cc7dbd0e01731023897ee428904a";
const FOLDER_HANDLE_TTL_MS = 10 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 30_000;
const SERVER_START_TIMEOUT_MS = 5_000;
const COMPATIBLE_AGENTS = ["pi", "hermes", "claude-code", "codex", "opencode", "grok-build", "kimi-code", "kilo-code", "cursor-cli", "droid"] as const;
const HERDR_KINDS: Readonly<Record<string, string>> = { pi: "pi", hermes: "hermes", "claude-code": "claude", codex: "codex", opencode: "opencode", "grok-build": "grok", "kimi-code": "kimi", "kilo-code": "kilo", "cursor-cli": "cursor", droid: "droid" };
type FolderHandle = { readonly path: string; readonly expiresAt: number };
export type HerdrOpenOutcome = { readonly status: "focused" | "started"; readonly paneId: string } | { readonly status: "unavailable" | "unsupported" | "unknown"; readonly reason: string };
export type HerdrFolderHandleResult = { readonly status: "issued"; readonly folderHandle: string } | { readonly status: "unavailable"; readonly reason: "folder_missing_or_replaced" | "folder_not_directory" | "folder_access_denied" };
type HerdrAttachmentLeaf = AgentAttachmentLeafV1;

export interface HerdrHost {
  snapshot(): Promise<WorkbenchSnapshotV1>;
  issueFolderHandle(folderPath: string): Promise<HerdrFolderHandleResult>;
  openAgentPane(input: { readonly folderHandle: string; readonly agentKind: string }): Promise<HerdrOpenOutcome>;
}

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const responseResult = (value: unknown): JsonRecord | undefined => isRecord(value) && isRecord(value.result) ? value.result : undefined;
const responseErrorCode = (value: unknown): string | undefined => isRecord(value) && isRecord(value.error) && text(value.error.code) ? value.error.code : undefined;
const responseError = (value: unknown): string | undefined => isRecord(value) && isRecord(value.error) && text(value.error.message) ? value.error.message : undefined;

class HerdrCommandError extends Error {
  constructor(readonly stdout: string, readonly stderr: string, readonly exitCode: number | undefined, message: string) { super(message); }
}

const commandEnvironment = (): NodeJS.ProcessEnv => ({
  HOME: homedir(),
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  LANG: "en_US.UTF-8",
});
const runHerdr = async (binaryPath: string, args: readonly string[], environment?: Readonly<Record<string, string>>): Promise<unknown> => {
  try {
    const { stdout } = await execFileAsync(binaryPath, [...args], { cwd: homedir(), env: { ...commandEnvironment(), ...(environment ?? {}) }, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    return JSON.parse(stdout);
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number; message?: string };
    throw new HerdrCommandError(typeof failure.stdout === "string" ? failure.stdout : "", typeof failure.stderr === "string" ? failure.stderr : "", typeof failure.code === "number" ? failure.code : undefined, failure.message ?? "Herdr command failed");
  }
};

const startIsolatedServer = (binaryPath: string): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn(binaryPath, ["server"], {
    cwd: homedir(),
    env: commandEnvironment(),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  child.once("spawn", resolve);
  child.once("error", reject);
});

const serverState = async (binaryPath: string, timeout: number = COMMAND_TIMEOUT_MS): Promise<"running" | "absent" | "unknown"> => {
  try {
    const status = await execFileAsync(binaryPath, ["status", "server", "--json"], { cwd: homedir(), env: commandEnvironment(), timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    const parsed = JSON.parse(status.stdout) as unknown;
    if (isRecord(parsed) && parsed.running === true) return "running";
    if (isRecord(parsed) && parsed.running === false) return "absent";
    return "unknown";
  } catch {
    return "unknown";
  }
};

const ensureServer = async (binaryPath: string): Promise<boolean> => {
  const state = await serverState(binaryPath);
  if (state === "running") return true;
  if (state === "unknown") return false;
  try { await startIsolatedServer(binaryPath); } catch { return false; }
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await serverState(binaryPath, 500) === "running") return true;
  }
  return false;
};

const knownExecutables = (): readonly string[] => ["/opt/homebrew/bin/herdr"];
const findBinary = async (): Promise<string | undefined> => {
  for (const candidate of knownExecutables()) {
    try {
      const resolved = await realpath(candidate);
      if ((await stat(resolved)).isFile()) return resolved;
    } catch {
      // A missing candidate is normal on machines using another package manager.
    }
  }
  return undefined;
};
const digest = async (path: string): Promise<string> => createHash("sha256").update(await readFile(path)).digest("hex");

type Inspection = { readonly path: string; readonly version: string; readonly protocol: number } | { readonly reason: "herdr_not_installed" | "herdr_incompatible" | "herdr_protocol_unsupported" | "herdr_response_unknown" };
const inspectBinary = async (): Promise<Inspection> => {
  const path = await findBinary();
  if (path === undefined) return { reason: "herdr_not_installed" };
  try {
    const [versionOutput, schemaOutput, binaryDigest] = await Promise.all([
      execFileAsync(path, ["--version"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, encoding: "utf8" }),
      execFileAsync(path, ["api", "schema", "--json"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }),
      digest(path),
    ]);
    const version = /herdr\s+(\d+\.\d+\.\d+)/i.exec(versionOutput.stdout)?.[1];
    let schema: unknown;
    try { schema = JSON.parse(schemaOutput.stdout) as unknown; } catch { return { reason: "herdr_response_unknown" }; }
    const protocol = isRecord(schema) && typeof schema.protocol === "number" ? schema.protocol : undefined;
    if (protocol === undefined) return { reason: "herdr_response_unknown" };
    if (version !== HERDR_VERSION || binaryDigest !== HERDR_SHA256) return { reason: "herdr_incompatible" };
    if (protocol !== HERDR_PROTOCOL) return { reason: "herdr_protocol_unsupported" };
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
const unavailable = (reason: "herdr_not_installed" | "herdr_incompatible" | "herdr_protocol_unsupported"): WorkbenchSnapshotV1 => ({ schema: "WorkbenchSnapshotV1", status: "unavailable", reason, desktopOnly: true });

const recordsFrom = (value: unknown, key: string): readonly JsonRecord[] => {
  const result = responseResult(value);
  if (result === undefined || !Array.isArray(result[key]) || !result[key].every(isRecord)) throw new Error(`invalid Herdr response: ${key}`);
  return result[key];
};
const panesFrom = (value: unknown): readonly JsonRecord[] => recordsFrom(value, "panes");
const workspacesFrom = (value: unknown): readonly JsonRecord[] => recordsFrom(value, "workspaces");
const paneId = (pane: JsonRecord): string | undefined => text(pane.pane_id) ? pane.pane_id : undefined;
const paneAgent = (pane: JsonRecord): string | undefined => { const value = pane.agent ?? pane.display_agent; return text(value) ? value.toLowerCase() : undefined; };
const hasValidAgentMetadata = (pane: JsonRecord): boolean => ["agent", "display_agent"].every((key) => {
  const value = pane[key];
  return value === undefined || value === null || text(value);
});
const processInfoIsShell = async (binaryPath: string, pane: JsonRecord): Promise<boolean | undefined> => {
  const target = paneId(pane);
  if (target === undefined) return undefined;
  try {
    const processInfo = responseResult(await runHerdr(binaryPath, ["pane", "process-info", "--pane", target]))?.process_info;
    if (!isRecord(processInfo) || processInfo.pane_id !== target || typeof processInfo.shell_pid !== "number" || !Array.isArray(processInfo.foreground_processes) || processInfo.foreground_processes.length === 0 || !processInfo.foreground_processes.every(isRecord)) return undefined;
    const shells = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "login"]);
    return processInfo.foreground_processes.every((process) => text(process.name) && shells.has(process.name.toLowerCase()));
  } catch {
    return undefined;
  }
};
const sameFolder = async (pane: JsonRecord, folder: string): Promise<boolean> => {
  const candidate = pane.foreground_cwd ?? pane.cwd;
  if (!text(candidate)) return false;
  try { return await realpath(candidate) === folder; } catch { return false; }
};

const openInPane = async (binaryPath: string, folder: string, kind: string, leaf: HerdrAttachmentLeaf, ensureReady: () => Promise<boolean>): Promise<HerdrOpenOutcome> => {
  if (!await ensureReady()) return { status: "unknown", reason: "herdr_server_start_unknown" };
  let workspaces: readonly JsonRecord[];
  try { workspaces = workspacesFrom(await runHerdr(binaryPath, ["workspace", "list"])); }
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
    try { panes = panesFrom(await runHerdr(binaryPath, ["pane", "list", "--workspace", workspaceId])); } catch { return { status: "unknown", reason: "open_outcome_unknown" }; }
    for (const pane of panes) if (await sameFolder(pane, folder)) matchingPanes.push(pane);
  }
  if (matchingPanes.some((pane) => !hasValidAgentMetadata(pane))) return { status: "unknown", reason: "open_outcome_unknown" };
  const existing = matchingPanes.filter((pane) => paneAgent(pane) === kind);
  if (existing.length > 1) return { status: "unavailable", reason: "workspace_or_pane_ambiguous" };
  if (existing.length === 1) {
    const target = paneId(existing[0]);
    if (target === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
    try {
      const focused = await runHerdr(binaryPath, ["agent", "focus", target]);
      const agent = responseResult(focused)?.agent;
      return isRecord(agent) && agent.agent === kind && agent.pane_id === target && agent.focused === true ? { status: "focused", paneId: target } : { status: "unknown", reason: "focus_failed" };
    }
    catch { return { status: "unknown", reason: "focus_failed" }; }
  }
  const shells: JsonRecord[] = [];
  for (const pane of matchingPanes) {
    if (paneAgent(pane) !== undefined) continue;
    const isShell = await processInfoIsShell(binaryPath, pane);
    if (isShell === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
    if (isShell) shells.push(pane);
  }
  if (shells.length > 1) return { status: "unavailable", reason: "workspace_or_pane_ambiguous" };
  let targetPane: JsonRecord | undefined = shells[0];
  if (targetPane === undefined) {
    try { const created = responseResult(await runHerdr(binaryPath, ["workspace", "create", "--cwd", folder, "--label", "Enclavis Connect", "--no-focus"])); targetPane = created && isRecord(created.root_pane) ? created.root_pane : undefined; }
    catch { return { status: "unknown", reason: "open_outcome_unknown" }; }
  }
  const target = targetPane === undefined ? undefined : paneId(targetPane);
  if (target === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
  const name = `connect-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  try {
    const started = await runHerdr(binaryPath, ["agent", "start", name, "--kind", kind, "--pane", target, "--timeout", "30000", "--", ...leaf.argv.slice(1)], leaf.environment);
    const agent = responseResult(started)?.agent;
    if (!isRecord(agent) || agent.agent !== kind || agent.pane_id !== target) return { status: "unknown", reason: "open_outcome_unknown" };
    return { status: "started", paneId: target };
  } catch (error) {
    if (error instanceof HerdrCommandError && error.stdout) {
      try { const response = JSON.parse(error.stdout) as unknown; if (responseErrorCode(response) === "protocol_mismatch") return { status: "unavailable", reason: "herdr_protocol_unsupported" }; if (responseError(response)?.includes("ambiguous") === true) return { status: "unavailable", reason: "workspace_or_pane_ambiguous" }; } catch { /* bounded fallback */ }
    }
    return { status: "unknown", reason: "open_outcome_unknown" };
  }
};

const isAttachmentLeaf = async (leaf: HerdrAttachmentLeaf | undefined, agentId: string, folder?: string): Promise<boolean> => {
  const expectedKind = HERDR_KINDS[agentId];
  if (leaf === undefined || expectedKind === undefined || (leaf.environment !== undefined && Object.keys(leaf.environment).length > 0) || leaf.grantTokenEnvironmentVariable !== undefined || !Number.isSafeInteger(leaf.attachmentGeneration) || leaf.attachmentGeneration < 1 || !text(leaf.installationVersion) || leaf.herdrKind !== expectedKind || !isAbsolute(leaf.executablePath) || !Array.isArray(leaf.argv) || leaf.argv.length === 0 || !leaf.argv.every(text) || leaf.argv[0] !== leaf.executablePath || !isAbsolute(leaf.cwd)) return false;
  try {
    if (!(await stat(leaf.executablePath)).isFile() || await realpath(leaf.executablePath) !== leaf.executablePath) return false;
    return folder === undefined || await realpath(leaf.cwd) === folder;
  } catch {
    return false;
  }
};

export const createHerdrHost = (options: { readonly attachmentLeaf?: (agentId: string, cwd?: string) => Promise<HerdrAttachmentLeaf | undefined> } = {}): HerdrHost => {
  const handles = new Map<string, FolderHandle>();
  let serverStartAttempt: Promise<boolean> | undefined;
  const ensureInstanceServer = (binaryPath: string): Promise<boolean> => {
    serverStartAttempt ??= ensureServer(binaryPath).finally(() => { serverStartAttempt = undefined; });
    return serverStartAttempt;
  };
  const purgeExpiredHandles = () => { const now = Date.now(); for (const [key, handle] of handles) if (handle.expiresAt <= now) handles.delete(key); };
  return {
    snapshot: async () => {
      if (options.attachmentLeaf === undefined) return unavailable("herdr_incompatible");
      const attachmentLeaf = options.attachmentLeaf;
      const inspection = await inspectBinary();
      if ("reason" in inspection) return inspection.reason === "herdr_response_unknown" ? unavailable("herdr_incompatible") : unavailable(inspection.reason);
      const compatibleAgentIds: string[] = (await Promise.all(COMPATIBLE_AGENTS.map(async (agentId): Promise<string | undefined> =>
        await isAttachmentLeaf(await attachmentLeaf(agentId), agentId) ? agentId : undefined
      ))).filter((agentId): agentId is string => agentId !== undefined);
      return compatibleAgentIds.length === 0 ? unavailable("herdr_incompatible") : { schema: "WorkbenchSnapshotV1", status: "ready", desktopOnly: true, compatibleAgentIds };
    },
    issueFolderHandle: async (folderPath) => {
      purgeExpiredHandles();
      if (!isAbsolute(folderPath)) return { status: "unavailable", reason: "folder_missing_or_replaced" };
      let folder: string;
      try {
        folder = await realpath(resolve(folderPath));
        if (!(await stat(folder)).isDirectory()) return { status: "unavailable", reason: "folder_not_directory" };
      } catch (error) {
        const code = (error as { code?: string }).code;
        return { status: "unavailable", reason: code === "EACCES" ? "folder_access_denied" : "folder_missing_or_replaced" };
      }
      const handle = randomUUID();
      handles.set(handle, { path: folder, expiresAt: Date.now() + FOLDER_HANDLE_TTL_MS });
      return { status: "issued", folderHandle: handle };
    },
    openAgentPane: async ({ folderHandle, agentKind }) => {
      purgeExpiredHandles();
      const handle = handles.get(folderHandle);
      if (handle === undefined || handle.expiresAt <= Date.now()) return { status: "unavailable", reason: "folder_handle_expired" };
      handles.delete(folderHandle);
      try { if (!(await stat(handle.path)).isDirectory() || await realpath(handle.path) !== handle.path) return { status: "unavailable", reason: "folder_missing_or_replaced" }; }
      catch (error) { return { status: "unavailable", reason: (error as { code?: string }).code === "EACCES" ? "folder_access_denied" : "folder_missing_or_replaced" }; }
      const herdrKind = HERDR_KINDS[agentKind];
      if (herdrKind === undefined) return { status: "unsupported", reason: "native_session_incompatible" };
      const leaf = await options.attachmentLeaf?.(agentKind, handle.path);
      if (!await isAttachmentLeaf(leaf, agentKind, handle.path) || leaf === undefined) return { status: "unavailable", reason: "attachment_not_active" };
      const inspection = await inspectBinary();
      if ("reason" in inspection) return inspection.reason === "herdr_response_unknown" ? { status: "unknown", reason: "open_outcome_unknown" } : { status: "unavailable", reason: inspection.reason };
      return openInPane(inspection.path, handle.path, herdrKind, leaf, () => ensureInstanceServer(inspection.path));
    },
  };
};
