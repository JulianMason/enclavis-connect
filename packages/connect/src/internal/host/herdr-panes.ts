/* Herdr workspaces, panes and their processes, and opening an attachment in one. */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { realpath } from "node:fs/promises";
import type { AgentAttachmentLeafV1 as HerdrAttachmentLeaf } from "../../agent-access/index.js";
import { COMMAND_TIMEOUT_MS, commandEnvironment, commandErrorCode, execFileAsync, HerdrCommandError, isRecord, type JsonRecord, responseError, responseErrorCode, responseResult, runHerdr, text } from "./herdr-command.js";
import { launchVisibleHerdr, type ServerReadiness } from "./herdr-server.js";

const AGENT_START_TIMEOUT_MS = 30_000;
const AGENT_START_PROCESS_TIMEOUT_MS = AGENT_START_TIMEOUT_MS + 5_000;
export type HerdrOpenOutcome = { readonly status: "focused" | "started" | "resumed" | "fresh_start"; readonly paneId: string } | { readonly status: "unavailable"; readonly reason: "focus_failed" | string } | { readonly status: "unsupported" | "unknown"; readonly reason: string };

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

export const openInPane = async (binaryPath: string, folder: string, kind: string, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, ensureReady: () => Promise<ServerReadiness>): Promise<HerdrOpenOutcome> => {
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
