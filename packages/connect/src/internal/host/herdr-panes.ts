/* Herdr workspaces, panes and their processes, and opening an attachment in one. */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { realpath } from "node:fs/promises";
import type { AgentAttachmentLeafV1 as HerdrAttachmentLeaf } from "../../agent-access/index.js";
import type { AgentPaneV1 } from "../agents/agent-adapter.js";
import { COMMAND_TIMEOUT_MS, commandEnvironment, commandErrorCode, execFileAsync, HerdrCommandError, isRecord, type JsonRecord, responseError, responseErrorCode, responseResult, runHerdr, text } from "./herdr-command.js";
import { type PaneWindow, showVisibleHerdr, type ServerReadiness } from "./herdr-server.js";

/** A harness whose adapter says it opens in the pane, and how. */
export type PaneHarness = Extract<AgentPaneV1, { readonly opens: true }>;
const AGENT_START_TIMEOUT_MS = 30_000;
const AGENT_START_PROCESS_TIMEOUT_MS = AGENT_START_TIMEOUT_MS + 5_000;
export type HerdrOpenOutcome = { readonly status: "focused" | "started" | "resumed" | "fresh_start"; readonly paneId: string; readonly terminalPid?: number } | { readonly status: "unavailable"; readonly reason: "focus_failed" | "pane_window_failed" | string; readonly detail?: string; readonly cause?: string; readonly fix?: string } | { readonly status: "unsupported" | "unknown"; readonly reason: string; readonly cause?: string; readonly fix?: string };

/** The label of the tab a single harness opens in. A label proves nothing about who made a tab, so nothing is closed by it. */
const SINGLE_OPEN_LABEL = "Enclavis Connect";

export const recordsFrom = (value: unknown, key: string): readonly JsonRecord[] => {
  const result = responseResult(value);
  if (result === undefined || !Array.isArray(result[key]) || !result[key].every(isRecord)) throw new Error(`invalid Herdr response: ${key}`);
  return result[key];
};
const panesFrom = (value: unknown): readonly JsonRecord[] => recordsFrom(value, "panes");
const workspacesFrom = (value: unknown): readonly JsonRecord[] => recordsFrom(value, "workspaces");
export const paneId = (pane: JsonRecord): string | undefined => text(pane.pane_id) ? pane.pane_id : undefined;
export const paneAgent = (pane: JsonRecord): string | undefined => { const value = pane.agent ?? pane.display_agent; return text(value) ? value.toLowerCase() : undefined; };
export const attachmentAgentName = (generation: number): string => `connect-g${generation}-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const paneAttachmentGeneration = (pane: JsonRecord): number | undefined => {
  if (!text(pane.name)) return undefined;
  const match = /^connect-g([1-9][0-9]*)-[a-f0-9]{12}$/.exec(pane.name);
  if (match === null) return undefined;
  const generation = Number(match[1]);
  return Number.isSafeInteger(generation) ? generation : undefined;
};
export const paneHasCurrentAttachmentGeneration = (pane: JsonRecord, leaf: HerdrAttachmentLeaf): boolean => paneAttachmentGeneration(pane) === leaf.attachmentGeneration;
type PaneAttachmentGenerationState = "current" | "stale" | "unknown";
const paneAttachmentGenerationState = async (binaryPath: string, pane: JsonRecord, harness: PaneHarness, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>): Promise<PaneAttachmentGenerationState> => {
  const target = paneId(pane);
  if (target === undefined) return "unknown";
  try {
    const agents = recordsFrom(await runHerdr(binaryPath, ["agent", "list"], environment), "agents").filter((agent) => paneId(agent) === target);
    if (agents.length !== 1 || paneAgent(agents[0]) !== harness.kind) return "unknown";
    const generation = paneAttachmentGeneration(agents[0]);
    return generation === undefined ? "unknown" : generation === leaf.attachmentGeneration ? "current" : "stale";
  } catch { return "unknown"; }
};
type PaneSession = { readonly status: "absent" } | { readonly status: "invalid" } | { readonly status: "valid"; readonly id: string };
/** A session another harness reported is not this harness's to resume, so it reads as none. */
const paneSession = (pane: JsonRecord, harness: PaneHarness): PaneSession => {
  const session = pane.agent_session;
  if (session === undefined || session === null) return { status: "absent" };
  if (isRecord(session) && text(session.agent) && session.agent !== harness.kind) return { status: "absent" };
  return isRecord(session) && harness.resume !== undefined && session.source === harness.resume.sessionSource && session.agent === harness.kind && session.kind === "id" && text(session.value) ? { status: "valid", id: session.value } : { status: "invalid" };
};
const paneSessionId = (pane: JsonRecord, harness: PaneHarness): string | undefined => { const session = paneSession(pane, harness); return session.status === "valid" ? session.id : undefined; };
const resumeTail = (harness: PaneHarness, sessionId: string | undefined): readonly string[] | undefined =>
  sessionId === undefined || harness.resume === undefined ? undefined : [harness.resume.argument, sessionId];
/** What a harness that quit is started again with: its own session when Herdr holds one for it, else the attachment's arguments. */
export const restartArguments = (agent: JsonRecord, harness: PaneHarness, leaf: HerdrAttachmentLeaf): readonly string[] => resumeTail(harness, paneSessionId(agent, harness)) ?? leaf.argv.slice(1);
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
export const processInfoIsShell = async (binaryPath: string, pane: JsonRecord, environment: Readonly<Record<string, string>> = {}): Promise<boolean | undefined> => {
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
const processState = async (binaryPath: string, pane: JsonRecord, leaf: HerdrAttachmentLeaf, folder: string, resumedTail?: readonly string[], environment: Readonly<Record<string, string>> = {}): Promise<ProcessState> => {
  const processes = await processInfo(binaryPath, pane, environment);
  if (processes === undefined || processes.length === 0) return "unknown";
  const ordinaryTail = leaf.argv.slice(1);
  const agents: ProcessState[] = [];
  for (const process of processes) {
    const ordinary = await processIsAttachment(process, leaf, folder, ordinaryTail);
    const resumed = resumedTail !== undefined && await processIsAttachment(process, leaf, folder, resumedTail);
    if (ordinary && resumed) return "unknown";
    if (ordinary) agents.push("live");
    if (resumed) agents.push("resumed");
  }
  if (agents.length > 1) return "unknown";
  if (agents.length === 1) return agents[0];
  const shells = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "login"]);
  return processes.every((process) => shells.has(process.name)) ? "shell" : "unknown";
};
export const sameFolder = async (pane: JsonRecord, folder: string): Promise<boolean> => {
  const candidate = pane.foreground_cwd ?? pane.cwd;
  if (!text(candidate)) return false;
  try { return await realpath(candidate) === folder; } catch { return false; }
};


export const paneEnvironmentArguments = (environment: Readonly<Record<string, string>>): readonly string[] =>
  Object.entries(environment).flatMap(([key, value]) => ["--env", `${key}=${value}`]);

const startedAgent = (value: unknown): JsonRecord | undefined => {
  const result = responseResult(value);
  return result?.type === "agent_started" && isRecord(result.agent) ? result.agent : undefined;
};

const freshPaneRemainsAvailable = async (binaryPath: string, target: string, folder: string, harness: PaneHarness, environment: Readonly<Record<string, string>>): Promise<boolean> => {
  try {
    const pane = responseResult(await runHerdr(binaryPath, ["pane", "get", target], environment))?.pane;
    return isRecord(pane)
      && paneId(pane) === target
      && paneAgent(pane) === undefined
      && paneSession(pane, harness).status === "absent"
      && await sameFolder(pane, folder)
      && await processInfoIsShell(binaryPath, pane, environment) === true;
  } catch { return false; }
};

/** Herdr answers agent_not_ready when the harness stops at its own first
 *  question, such as Codex asking whether to trust the folder. The harness is
 *  running in the pane and the owner answers it there, so the agent Herdr
 *  holds under this name in this pane is the one that started. */
const waitingAgent = async (binaryPath: string, target: string, name: string, environment: Readonly<Record<string, string>>): Promise<JsonRecord | undefined> => {
  const agents = recordsFrom(await runHerdr(binaryPath, ["agent", "list"], environment), "agents").filter((agent) => paneId(agent) === target && agent.name === name);
  return agents.length === 1 ? agents[0] : undefined;
};

/** The agent Herdr started, and whether it stopped at a question of its own that the owner answers in the pane. */
export type FreshAgent = { readonly agent: JsonRecord; readonly waiting: boolean };
export const startFreshAgent = async (binaryPath: string, target: string, folder: string, harness: PaneHarness, name: string, argv: readonly string[], environment: Readonly<Record<string, string>>): Promise<FreshAgent | undefined> => {
  const args = ["agent", "start", name, "--kind", harness.kind, "--pane", target, "--timeout", String(AGENT_START_TIMEOUT_MS), "--", ...argv];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { const agent = startedAgent(await runHerdr(binaryPath, args, environment, AGENT_START_PROCESS_TIMEOUT_MS)); return agent === undefined ? undefined : { agent, waiting: false }; }
    catch (error) {
      if (commandErrorCode(error) === "agent_not_ready") { const agent = await waitingAgent(binaryPath, target, name, environment); return agent === undefined ? undefined : { agent, waiting: true }; }
      const retryable = new Set(["timeout", "agent_start_failed", "agent_name_not_found"]).has(commandErrorCode(error) ?? "");
      if (attempt !== 0 || !retryable || !await freshPaneRemainsAvailable(binaryPath, target, folder, harness, environment)) throw error;
    }
  }
  return undefined;
};

const waitForAutoResume = async (binaryPath: string, target: string, folder: string, harness: PaneHarness, leaf: HerdrAttachmentLeaf, sessionId: string, environment: Readonly<Record<string, string>>): Promise<"resumed" | "stale" | "unknown"> => {
  const deadline = Date.now() + COMMAND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const pane = responseResult(await runHerdr(binaryPath, ["pane", "get", target], environment))?.pane;
      if (!isRecord(pane) || paneId(pane) !== target || paneSessionId(pane, harness) !== sessionId || (paneAgent(pane) !== undefined && paneAgent(pane) !== harness.kind) || !(await sameFolder(pane, folder))) return "unknown";
      const state = await processState(binaryPath, pane, leaf, folder, resumeTail(harness, sessionId), environment);
      if (state === "resumed") {
        const generation = await paneAttachmentGenerationState(binaryPath, pane, harness, leaf, environment);
        return generation === "current" ? "resumed" : generation;
      }
    } catch { /* bounded retry while Herdr restores the client */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return "unknown";
};

export const openInPane = async (binaryPath: string, folder: string, harness: PaneHarness, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, ensureReady: () => Promise<ServerReadiness>): Promise<HerdrOpenOutcome> => {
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
    const session = paneSession(pane, harness);
    if (session.status === "invalid") return { status: "unknown", reason: "open_outcome_unknown" };
    if (session.status === "valid") {
      if (paneAgent(pane) !== undefined && paneAgent(pane) !== harness.kind) return { status: "unknown", reason: "open_outcome_unknown" };
      sessionCandidates.push({ pane, id: session.id });
    }
  }
  if (sessionCandidates.length > 1) return { status: "unavailable", reason: "native_session_ambiguous" };
  const compatiblePanes = matchingPanes.filter((pane) => paneSession(pane, harness).status === "valid" || paneAgent(pane) === harness.kind);
  if (compatiblePanes.length > 1) return { status: "unavailable", reason: "workspace_or_pane_ambiguous" };
  const sessionCandidate = sessionCandidates[0];
  if (sessionCandidate !== undefined) {
    const target = paneId(sessionCandidate.pane);
    if (target === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
    let state = await processState(binaryPath, sessionCandidate.pane, leaf, folder, resumeTail(harness, sessionCandidate.id), environment);
    if (readiness === "started") {
      const resumed = await waitForAutoResume(binaryPath, target, folder, harness, leaf, sessionCandidate.id, environment);
      if (resumed === "stale") return { status: "unavailable", reason: "attachment_generation_stale" };
      state = resumed;
    }
    if (state === "resumed" || (state === "live" && readiness === "already_running")) {
      const generation = await paneAttachmentGenerationState(binaryPath, sessionCandidate.pane, harness, leaf, environment);
      if (generation === "stale") return { status: "unavailable", reason: "attachment_generation_stale" };
      if (generation === "unknown") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
      const reconciled = await focusAndReconcileWithRetry(binaryPath, target, folder, harness, leaf, environment, sessionCandidate.id);
      return reconciled === "live" ? { status: readiness === "started" ? "resumed" : "focused", paneId: target } : unshown(reconciled);
    }
    if (state === "live") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
    if (state === "unknown") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
    const tail = resumeTail(harness, sessionCandidate.id);
    if (tail === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
    const window = await showBeforeStart(binaryPath, workspaceOf(sessionCandidate.pane), environment);
    if (window === "failed") return WINDOW_FAILED;
    try {
      const resumed = await runHerdr(binaryPath, ["agent", "start", attachmentAgentName(leaf.attachmentGeneration), "--kind", harness.kind, "--pane", target, "--timeout", String(AGENT_START_TIMEOUT_MS), "--", ...tail], environment, AGENT_START_PROCESS_TIMEOUT_MS);
      const agent = startedAgent(resumed);
      if (!isRecord(agent) || agent.agent !== harness.kind || agent.pane_id !== target || !paneHasCurrentAttachmentGeneration(agent, leaf)) return { status: "unknown", reason: "open_outcome_unknown" };
      const reconciled = await focusAndReconcileWithRetry(binaryPath, target, folder, harness, leaf, environment, sessionCandidate.id, window !== "opening");
      return reconciled === "live" ? { status: "resumed", paneId: target } : unshown(reconciled);
    } catch { return { status: "unknown", reason: "open_outcome_unknown" }; }
  }
  const existing = matchingPanes.filter((pane) => paneAgent(pane) === harness.kind);
  if (existing.length === 1) {
    const target = paneId(existing[0]);
    if (target === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
    const state = await processState(binaryPath, existing[0], leaf, folder, undefined, environment);
    if (state === "unknown" || state === "resumed") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
    if (state === "live") {
      const generation = await paneAttachmentGenerationState(binaryPath, existing[0], harness, leaf, environment);
      if (generation === "stale") return { status: "unavailable", reason: "attachment_generation_stale" };
      if (generation === "unknown") return { status: "unknown", reason: "agent_or_herdr_version_drift" };
      const reconciled = await focusAndReconcileWithRetry(binaryPath, target, folder, harness, leaf, environment);
      return reconciled === "live" ? { status: "focused", paneId: target } : unshown(reconciled);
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
  let made: string | undefined;
  try {
    const created = responseResult(await runHerdr(binaryPath, ["workspace", "create", "--cwd", folder, "--label", SINGLE_OPEN_LABEL, ...paneEnvironmentArguments(environment), "--no-focus"], environment));
    targetPane = created?.type === "workspace_created" && isRecord(created.root_pane) ? created.root_pane : undefined;
    made = isRecord(created?.workspace) && text(created.workspace.workspace_id) ? created.workspace.workspace_id : targetPane === undefined ? undefined : workspaceOf(targetPane);
  } catch { return { status: "unknown", reason: "open_outcome_unknown" }; }
  const target = targetPane === undefined ? undefined : paneId(targetPane);
  if (target === undefined) return { status: "unknown", reason: "open_outcome_unknown" };
  /* The tab this open made goes again when its window does not open, so no shell waits there unseen. */
  const window = await showBeforeStart(binaryPath, made, environment);
  if (window === "failed") {
    await runHerdr(binaryPath, made === undefined ? ["pane", "close", target] : ["workspace", "close", made], environment).catch(() => undefined);
    return WINDOW_FAILED;
  }
  const name = attachmentAgentName(leaf.attachmentGeneration);
  try {
    const agent = (await startFreshAgent(binaryPath, target, folder, harness, name, leaf.argv.slice(1), environment))?.agent;
    if (!isRecord(agent) || agent.agent !== harness.kind || agent.pane_id !== target || !paneHasCurrentAttachmentGeneration(agent, leaf)) return { status: "unknown", reason: "open_outcome_unknown" };
    const reconciled = await focusAndReconcileWithRetry(binaryPath, target, folder, harness, leaf, environment, undefined, window !== "opening");
    return reconciled === "live" ? { status: "fresh_start", paneId: target } : unshown(reconciled);
  } catch (error) {
    if (error instanceof HerdrCommandError && error.stdout) {
      try { const response = JSON.parse(error.stdout) as unknown; if (responseErrorCode(response) === "protocol_mismatch") return { status: "unavailable", reason: "herdr_protocol_unsupported" }; if (responseError(response)?.includes("ambiguous") === true) return { status: "unavailable", reason: "workspace_or_pane_ambiguous" }; } catch { /* bounded fallback */ }
    }
    return { status: "unknown", reason: "open_outcome_unknown" };
  }
};

/* No harness starts where the owner cannot see it. The window opens on the
   pane's tab before the harness starts in it, as a workspace open does; a
   window still opening from an earlier open counts, since it shows this tab. */
const WINDOW_FAILED: HerdrOpenOutcome = { status: "unavailable", reason: "pane_window_failed", cause: "Terminal did not open the pane window, so Connect started no harness.", fix: "Check that Terminal opens on this Mac, then open it again." };
const workspaceOf = (pane: JsonRecord): string | undefined => text(pane.workspace_id) ? pane.workspace_id : undefined;
const showBeforeStart = async (binaryPath: string, workspace: string | undefined, environment: Readonly<Record<string, string>>): Promise<PaneWindow["status"]> => {
  if (workspace !== undefined) await runHerdr(binaryPath, ["workspace", "focus", workspace], environment).catch(() => undefined);
  return (await showVisibleHerdr(binaryPath, environment)).status;
};

const reconcilePane = async (binaryPath: string, target: string, folder: string, harness: PaneHarness, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, sessionId?: string): Promise<"live" | "focus_failed" | "unknown"> => {
  try {
    const process = await runHerdr(binaryPath, ["pane", "get", target], environment);
    const pane = responseResult(process)?.pane;
    if (!isRecord(pane)) return "unknown";
    const agentMatches = paneAgent(pane) === harness.kind;
    const sessionMatches = sessionId !== undefined && paneSessionId(pane, harness) === sessionId && (paneAgent(pane) === undefined || agentMatches);
    if (paneId(pane) !== target || !(sessionId === undefined ? agentMatches : sessionMatches) || !(await sameFolder(pane, folder))) return "unknown";
    if (pane.focused !== true) return "focus_failed";
    const state = await processState(binaryPath, pane, leaf, folder, resumeTail(harness, sessionId), environment);
    return (state === "live" || state === "resumed") && await paneAttachmentGenerationState(binaryPath, pane, harness, leaf, environment) === "current" ? "live" : "unknown";
  } catch { return "unknown"; }
};

const focusVisibleSurface = async (binaryPath: string, environment: Readonly<Record<string, string>>): Promise<"live" | "window_failed" | "window_opening"> => {
  const window = await showVisibleHerdr(binaryPath, environment);
  return window.status === "shown" || window.status === "launched" ? "live" : window.status === "opening" ? "window_opening" : "window_failed";
};
type FocusReconciliation = "live" | "focus_failed" | "window_failed" | "window_opening" | "open_outcome_unknown";
/** What an open says when its pane is ready but the window could not show it. */
const unshown = (reconciled: Exclude<FocusReconciliation, "live">): HerdrOpenOutcome =>
  reconciled === "focus_failed" ? { status: "unavailable", reason: "focus_failed", cause: "The harness is running, but Connect could not bring its pane to the front.", fix: "Find it in the pane window, or open it again." }
    : reconciled === "window_failed" ? { status: "unavailable", reason: "pane_window_failed", cause: "Terminal did not open the pane window. The harness still runs in its pane.", fix: "Check that Terminal opens on this Mac, then open it again." }
    : reconciled === "window_opening" ? { status: "unavailable", reason: "pane_window_opening", detail: "Wait a few seconds, then open it again." }
      : { status: "unknown", reason: reconciled };
const focusAndReconcile = async (binaryPath: string, target: string, folder: string, harness: PaneHarness, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, sessionId?: string, shown = false): Promise<FocusReconciliation> => {
  try {
    const current = responseResult(await runHerdr(binaryPath, ["pane", "get", target], environment))?.pane;
    if (!isRecord(current) || await paneAttachmentGenerationState(binaryPath, current, harness, leaf, environment) !== "current") return "open_outcome_unknown";
    const focused = await runHerdr(binaryPath, ["agent", "focus", target], environment);
    const agent = responseResult(focused)?.agent;
    if (!isRecord(agent) || agent.agent !== harness.kind || agent.pane_id !== target || !paneHasCurrentAttachmentGeneration(agent, leaf)) return "open_outcome_unknown";
    if (agent.focused !== true) return "focus_failed";
    const paneState = await reconcilePane(binaryPath, target, folder, harness, leaf, environment, sessionId);
    if (paneState === "focus_failed") return "focus_failed";
    if (paneState === "unknown") return "open_outcome_unknown";
    return shown ? "live" : await focusVisibleSurface(binaryPath, environment);
  } catch { return "open_outcome_unknown"; }
};
const focusAndReconcileWithRetry = async (binaryPath: string, target: string, folder: string, harness: PaneHarness, leaf: HerdrAttachmentLeaf, environment: Readonly<Record<string, string>>, sessionId?: string, shown = false): Promise<FocusReconciliation> => {
  const first = await focusAndReconcile(binaryPath, target, folder, harness, leaf, environment, sessionId, shown);
  if (first !== "focus_failed") return first;
  await new Promise((resolve) => setTimeout(resolve, 100));
  return focusAndReconcile(binaryPath, target, folder, harness, leaf, environment, sessionId, shown);
};
