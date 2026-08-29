import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { WorkbenchSnapshotV1 } from "../../contracts/types.js";

/**
 * The typed seam between Connect and Herdr.  C3H does not guess at a Herdr
 * command line or session layout.  The host observes Herdr's running server
 * status and only focuses an already-running compatible pane; it never starts
 * Herdr or an agent and never changes the user's environment.
 */
export type HerdrOpenReason =
  | "herdr_not_installed"
  | "herdr_incompatible"
  | "herdr_protocol_unsupported"
  | "agent_not_running"
  | "folder_missing_or_replaced"
  | "open_outcome_unknown"
  | "native_session_incompatible"
  | "unsupported_host";

export type HerdrOpenOutcome =
  | { readonly status: "focused"; readonly paneId: string }
  | { readonly status: "unavailable" | "unsupported" | "unknown"; readonly reason: HerdrOpenReason };

export interface WorkbenchFolderHandleV1 { readonly handle: string; }

export interface HerdrHost {
  snapshot(): Promise<WorkbenchSnapshotV1>;
  issueFolder(path: string): Promise<WorkbenchFolderHandleV1 | undefined>;
  openAgentPane(agentId: string, folder: WorkbenchFolderHandleV1): Promise<HerdrOpenOutcome>;
}

const HERDR_PATH = "/opt/homebrew/bin/herdr";
const HERDR_VERSION = "0.8.2";
const HERDR_PROTOCOL = 20;
const execFileAsync = promisify(execFile);
type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const safeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const only = (value: JsonObject, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const unavailable = (reason: HerdrOpenReason): HerdrOpenOutcome => ({ status: "unavailable", reason });
const runHerdr = async (args: readonly string[]): Promise<unknown> => JSON.parse((await execFileAsync(HERDR_PATH, [...args], { timeout: 5_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" })).stdout);

type ServerStatus = { readonly running: boolean; readonly version: string; readonly protocol: number; readonly compatible: boolean };
const decodeServerStatus = (value: unknown): ServerStatus | undefined => {
  if (!object(value) || !only(value, ["status", "running", "version", "protocol", "capabilities", "compatible", "socket", "session", "restart_needed"]) || typeof value.running !== "boolean" || !text(value.version) || !safeInteger(value.protocol) || typeof value.compatible !== "boolean") return undefined;
  return { running: value.running, version: value.version, protocol: value.protocol, compatible: value.compatible };
};
const observeServer = async (): Promise<ServerStatus | undefined> => {
  try { return decodeServerStatus(await runHerdr(["status", "server", "--json"])); } catch { return undefined; }
};
const installed = async (): Promise<boolean> => {
  try { return (await stat(await realpath(HERDR_PATH))).isFile(); } catch { return false; }
};
const compatibleServer = (status: ServerStatus | undefined): boolean => status?.running === true && status.version === HERDR_VERSION && status.protocol === HERDR_PROTOCOL && status.compatible === true;

type Pane = { readonly paneId: string; readonly agent?: string; readonly displayAgent?: string; readonly cwd?: string; readonly focused: boolean };
const decodePane = (value: unknown): Pane | undefined => {
  if (!object(value) || !only(value, ["pane_id", "terminal_id", "workspace_id", "tab_id", "focused", "cwd", "foreground_cwd", "label", "agent", "title", "terminal_title", "terminal_title_stripped", "display_agent", "agent_status", "state_labels", "tokens", "agent_session", "scroll", "revision"]) || !text(value.pane_id) || typeof value.focused !== "boolean" || (value.cwd !== undefined && value.cwd !== null && !text(value.cwd)) || (value.agent !== undefined && value.agent !== null && !text(value.agent)) || (value.display_agent !== undefined && value.display_agent !== null && !text(value.display_agent))) return undefined;
  return { paneId: value.pane_id, agent: text(value.agent) ? value.agent.toLowerCase() : undefined, displayAgent: text(value.display_agent) ? value.display_agent.toLowerCase() : undefined, cwd: text(value.cwd) ? value.cwd : undefined, focused: value.focused };
};
const decodePanes = (value: unknown): readonly Pane[] | undefined => {
  if (!object(value) || value.id !== "cli:api:snapshot" || !object(value.result) || value.result.type !== "session_snapshot" || !object(value.result.snapshot) || !Array.isArray(value.result.snapshot.panes)) return undefined;
  const panes = value.result.snapshot.panes.map(decodePane);
  return panes.every((pane): pane is Pane => pane !== undefined) ? panes : undefined;
};
type FolderIdentity = { readonly path: string; readonly device: number; readonly inode: number };
const canonicalFolder = async (path: string): Promise<FolderIdentity | undefined> => {
  if (!isAbsolute(path)) return undefined;
  try {
    const canonical = await realpath(path);
    const details = await stat(canonical);
    return details.isDirectory() ? { path: canonical, device: details.dev, inode: details.ino } : undefined;
  } catch { return undefined; }
};

/** Herdr is observed, never started. Folder handles bind the selected directory identity to one open. */
export const createHerdrHost = (): HerdrHost => {
  const folders = new Map<string, { readonly folder: FolderIdentity; readonly expiresAt: number }>();
  const sweep = (): void => { const now = Date.now(); for (const [handle, folder] of folders) if (folder.expiresAt <= now) folders.delete(handle); };
  const host: HerdrHost = {
    snapshot: async () => {
      if (!(await installed())) return { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_not_installed", desktopOnly: true };
      const status = await observeServer();
      if (status === undefined || !status.running) return { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_incompatible", desktopOnly: true };
      if (!compatibleServer(status)) return { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_protocol_unsupported", desktopOnly: true };
      return { schema: "WorkbenchSnapshotV1", status: "ready", desktopOnly: true, compatibleAgentIds: ["codex"] };
    },
    issueFolder: async (path) => {
      sweep();
      const canonical = await canonicalFolder(path);
      if (canonical === undefined) return undefined;
      const handle = randomUUID();
      folders.set(handle, { folder: canonical, expiresAt: Date.now() + 60_000 });
      return { handle };
    },
    openAgentPane: async (agentId, folder) => {
      sweep();
      if (agentId !== "codex") return unavailable("native_session_incompatible");
      const selected = folders.get(folder.handle);
      folders.delete(folder.handle);
      if (selected === undefined || selected.expiresAt <= Date.now()) return unavailable("folder_missing_or_replaced");
      const current = await canonicalFolder(selected.folder.path);
      if (current === undefined || current.device !== selected.folder.device || current.inode !== selected.folder.inode) return unavailable("folder_missing_or_replaced");
      const status = await observeServer();
      if (status === undefined || !status.running) return unavailable("herdr_incompatible");
      if (!compatibleServer(status)) return unavailable("herdr_protocol_unsupported");
      let panes: readonly Pane[] | undefined;
      try { panes = decodePanes(await runHerdr(["api", "snapshot"])); } catch { return unavailable("open_outcome_unknown"); }
      if (panes === undefined) return unavailable("open_outcome_unknown");
      const matches: Pane[] = [];
      for (const pane of panes) {
        if (pane.agent !== "codex" && pane.displayAgent !== "codex" || pane.cwd === undefined) continue;
        const paneFolder = await canonicalFolder(pane.cwd);
        if (paneFolder?.device === current.device && paneFolder.inode === current.inode) matches.push(pane);
      }
      if (matches.length !== 1) return unavailable(matches.length === 0 ? "agent_not_running" : "open_outcome_unknown");
      try {
        await runHerdr(["agent", "focus", matches[0].paneId]);
        const focused = decodePanes(await runHerdr(["api", "snapshot"]));
        const focusedMatches = focused?.filter((pane) => pane.paneId === matches[0].paneId && pane.focused) ?? [];
        return focusedMatches.length === 1 ? { status: "focused", paneId: matches[0].paneId } : unavailable("open_outcome_unknown");
      } catch { return unavailable("open_outcome_unknown"); }
    },
  };
  return host;
};
