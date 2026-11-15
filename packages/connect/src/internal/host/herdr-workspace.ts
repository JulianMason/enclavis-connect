/* Opening a workspace: every harness side by side in one Herdr tab, each in its own pane. */
import type { WorkspacePaneRecord } from "../persistence/workspace-store.js";
import type { WorkspacePaneOutcomeV1 } from "../../contracts/workbench-types.js";
import { COMMAND_TIMEOUT_MS, isRecord, type JsonRecord, responseResult, runHerdr, text } from "./herdr-command.js";
import type { PreparedPane } from "./herdr-host.js";
import { attachmentAgentName, paneAgent, paneEnvironmentArguments, paneHasCurrentAttachmentGeneration, paneId, processInfoIsShell, recordsFrom, sameFolder, startFreshAgent } from "./herdr-panes.js";
import { type PaneWindow, showVisibleHerdr } from "./herdr-server.js";

/** The whole open stops waiting after this, so a hung call fails the harnesses after it plainly. */
const OPEN_DEADLINE_MS = 360_000;
/** An agent start waits up to its own timeout plus process slack. */
const AGENT_START_BUDGET_MS = 35_000;
/** Up to three panes sit side by side; more form rows under them. */
const MAX_COLUMNS = 3;

export type WorkspaceSlot = { readonly ordinal: number; readonly agentId: string; readonly prepared: PreparedPane };
export type SlotOutcome = WorkspacePaneOutcomeV1 & { readonly pane?: WorkspacePaneRecord };
type Reason = { readonly cause: string; readonly fix: string };

const START_FAILED: Reason = { cause: "The harness did not start in its pane.", fix: "Retry this harness. If it fails again, open it on its own to see its message." };
const PANE_FAILED: Reason = { cause: "The pane window could not make a pane for this harness.", fix: "Retry this harness." };
const OUT_OF_TIME: Reason = { cause: "Connect stopped waiting before this harness could start.", fix: "Retry this harness." };
const STALE: Reason = { cause: "This pane still runs the harness from before it was attached again.", fix: "Quit the harness in that pane, then retry." };

const failed = (slot: WorkspaceSlot, reason: Reason): SlotOutcome => ({ ordinal: slot.ordinal, agentId: slot.agentId, status: "failed", ...reason, next: "retry" });

/** Where each new pane goes: the column and row of a balanced grid, filled a row at a time. */
const gridOf = (count: number): { readonly columns: number; readonly rowsIn: (column: number) => number } => {
  const columns = count <= MAX_COLUMNS ? count : Math.min(MAX_COLUMNS, Math.ceil(Math.sqrt(count)));
  return { columns, rowsIn: (column) => Math.ceil((count - column) / columns) };
};
const ratio = (share: number): string => String(Math.min(0.9, Math.max(0.1, share)));

/**
 * Opens the slots in one Herdr workspace tab, or fills the tab a saved
 * workspace already has: a harness still running there is left as it is, an
 * idle shell it left behind is used again, and only the rest get new panes.
 * Each start is checked against its own attachment generation. A pane still
 * running an earlier attachment stays recorded, so once the owner quits it the
 * retry uses that pane again instead of adding one. A pane whose
 * harness failed to start is closed, so no dead shell stays in the tab.
 */
export const fillWorkspace = async (folder: string, label: string, slots: readonly WorkspaceSlot[], prior: { readonly herdrWorkspace?: string; readonly panes: readonly WorkspacePaneRecord[] }): Promise<{ readonly herdrWorkspace?: string; readonly terminalPid?: number; readonly windowOpening?: true; readonly outcomes: readonly SlotOutcome[] }> => {
  if (slots.length === 0) return { outcomes: [] };
  const deadline = Date.now() + OPEN_DEADLINE_MS;
  const remaining = (): number => deadline - Date.now();
  const { binaryPath, environment } = slots[0].prepared;
  const herdr = async (args: readonly string[]): Promise<unknown> => {
    if (remaining() <= 0) throw new Error("open deadline passed");
    return runHerdr(binaryPath, args, environment, Math.min(COMMAND_TIMEOUT_MS, remaining()));
  };
  const outcomes = new Map<number, SlotOutcome>();
  const targets = new Map<number, string>();

  let herdrWorkspace: string | undefined;
  let existing: readonly JsonRecord[] = [];
  if (prior.herdrWorkspace !== undefined) {
    try {
      existing = recordsFrom(await herdr(["pane", "list", "--workspace", prior.herdrWorkspace]), "panes");
      herdrWorkspace = existing.length > 0 ? prior.herdrWorkspace : undefined;
    } catch { herdrWorkspace = undefined; }
  }
  const needed: WorkspaceSlot[] = [];
  if (herdrWorkspace !== undefined) {
    let agents: readonly JsonRecord[] = [];
    try { agents = recordsFrom(await herdr(["agent", "list"]), "agents"); } catch { agents = []; }
    for (const slot of slots) {
      const recorded = prior.panes.find((pane) => pane.ordinal === slot.ordinal && pane.agentId === slot.agentId);
      const agent = recorded === undefined ? undefined : agents.find((item) => paneId(item) === recorded.paneId && item.name === recorded.agentName && paneAgent(item) === slot.prepared.harness.kind);
      if (recorded !== undefined && agent !== undefined) {
        outcomes.set(slot.ordinal, paneHasCurrentAttachmentGeneration(agent, slot.prepared.leaf) ? { ordinal: slot.ordinal, agentId: slot.agentId, status: "running", pane: recorded } : { ...failed(slot, STALE), pane: recorded });
        continue;
      }
      const leftover = recorded === undefined ? undefined : existing.find((pane) => paneId(pane) === recorded.paneId);
      if (leftover !== undefined && paneAgent(leftover) === undefined && await sameFolder(leftover, folder) && await processInfoIsShell(binaryPath, leftover, environment) === true) {
        targets.set(slot.ordinal, recorded!.paneId);
        continue;
      }
      needed.push(slot);
    }
    /* New panes in a tab that already has some go on after its last pane:
       beside it while the row has room, under it after that. */
    let anchor = existing.map(paneId).filter(text).at(-1);
    let present = existing.length;
    for (const slot of needed) {
      if (anchor === undefined) { outcomes.set(slot.ordinal, failed(slot, PANE_FAILED)); continue; }
      try {
        const made = await split(herdr, anchor, present < MAX_COLUMNS ? "right" : "down", 0.5, folder, slot);
        targets.set(slot.ordinal, made); anchor = made; present += 1;
      } catch { outcomes.set(slot.ordinal, failed(slot, remaining() <= 0 ? OUT_OF_TIME : PANE_FAILED)); }
    }
  } else {
    needed.push(...slots);
    herdrWorkspace = await layOutGrid(herdr, folder, label, needed, targets, outcomes, remaining);
  }

  for (const slot of slots) {
    const target = targets.get(slot.ordinal);
    if (target === undefined || outcomes.has(slot.ordinal)) continue;
    if (remaining() < AGENT_START_BUDGET_MS) { outcomes.set(slot.ordinal, failed(slot, OUT_OF_TIME)); continue; }
    const name = attachmentAgentName(slot.prepared.leaf.attachmentGeneration);
    try {
      const agent = await startFreshAgent(binaryPath, target, folder, slot.prepared.harness, name, slot.prepared.leaf.argv.slice(1), slot.prepared.environment);
      const started = isRecord(agent) && agent.agent === slot.prepared.harness.kind && agent.pane_id === target && paneHasCurrentAttachmentGeneration(agent, slot.prepared.leaf);
      outcomes.set(slot.ordinal, started ? { ordinal: slot.ordinal, agentId: slot.agentId, status: "started", pane: { ordinal: slot.ordinal, agentId: slot.agentId, paneId: target, agentName: name } } : failed(slot, START_FAILED));
    } catch { outcomes.set(slot.ordinal, failed(slot, remaining() <= 0 ? OUT_OF_TIME : START_FAILED)); }
  }

  /* A pane whose harness did not start would be an empty shell in the tab. */
  for (const [ordinal, target] of targets) {
    if (outcomes.get(ordinal)?.status === "failed") { try { await runHerdr(binaryPath, ["pane", "close", target], environment); } catch { /* It may already be gone. */ } }
  }
  const live = [...outcomes.values()].filter((outcome) => outcome.status === "started" || outcome.status === "running");
  if (live.length === 0 && herdrWorkspace !== undefined && prior.herdrWorkspace !== herdrWorkspace) {
    try { await runHerdr(binaryPath, ["workspace", "close", herdrWorkspace], environment); } catch { /* Nothing started in it. */ }
    herdrWorkspace = undefined;
  }
  let window: PaneWindow | undefined;
  if (live.length > 0 && herdrWorkspace !== undefined) {
    try { await runHerdr(binaryPath, ["workspace", "focus", herdrWorkspace], environment); } catch { /* The window still opens on the server's current tab. */ }
    window = await showVisibleHerdr(binaryPath, environment);
  }
  return { ...(herdrWorkspace === undefined ? {} : { herdrWorkspace }), ...(window?.status === "shown" && window.terminalPid !== undefined ? { terminalPid: window.terminalPid } : {}), ...(window?.status === "opening" ? { windowOpening: true as const } : {}), outcomes: slots.map((slot) => outcomes.get(slot.ordinal) ?? failed(slot, START_FAILED)) };
};

type Herdr = (args: readonly string[]) => Promise<unknown>;

const split = async (herdr: Herdr, parent: string, direction: "right" | "down", share: number, folder: string, slot: WorkspaceSlot): Promise<string> => {
  const made = responseResult(await herdr(["pane", "split", parent, "--direction", direction, "--ratio", ratio(share), "--cwd", folder, ...paneEnvironmentArguments(slot.prepared.environment), "--no-focus"]))?.pane;
  const id = isRecord(made) ? paneId(made) : undefined;
  if (id === undefined) throw new Error("pane split returned no pane");
  return id;
};

/** One create and then one split per further pane: the tops of up to three
 *  columns first, then each column split down into equal rows. */
const layOutGrid = async (herdr: Herdr, folder: string, label: string, slots: readonly WorkspaceSlot[], targets: Map<number, string>, outcomes: Map<number, SlotOutcome>, remaining: () => number): Promise<string | undefined> => {
  let workspace: string | undefined;
  let root: string | undefined;
  try {
    const created = responseResult(await herdr(["workspace", "create", "--cwd", folder, "--label", label, ...paneEnvironmentArguments(slots[0].prepared.environment), "--no-focus"]));
    const rootPane = created?.type === "workspace_created" && isRecord(created.root_pane) ? created.root_pane : undefined;
    workspace = isRecord(created?.workspace) && text(created.workspace.workspace_id) ? created.workspace.workspace_id : rootPane !== undefined && text(rootPane.workspace_id) ? rootPane.workspace_id : undefined;
    root = rootPane === undefined ? undefined : paneId(rootPane);
  } catch { root = undefined; }
  if (root === undefined || workspace === undefined) {
    for (const slot of slots) outcomes.set(slot.ordinal, failed(slot, remaining() <= 0 ? OUT_OF_TIME : PANE_FAILED));
    return workspace;
  }
  const { columns, rowsIn } = gridOf(slots.length);
  const panes: (string | undefined)[] = new Array(slots.length).fill(undefined);
  panes[0] = root;
  let last = root;
  const place = async (index: number, parent: string | undefined, direction: "right" | "down", share: number): Promise<void> => {
    try { panes[index] = await split(herdr, parent ?? last, direction, share, folder, slots[index]); last = panes[index]!; }
    catch { outcomes.set(slots[index].ordinal, failed(slots[index], remaining() <= 0 ? OUT_OF_TIME : PANE_FAILED)); }
  };
  for (let column = 1; column < columns; column += 1) await place(column, panes[column - 1], "right", 1 / (columns - column + 1));
  for (let column = 0; column < columns; column += 1) {
    const rows = rowsIn(column);
    for (let row = 1; row < rows; row += 1) await place(row * columns + column, panes[(row - 1) * columns + column], "down", 1 / (rows - row + 1));
  }
  panes.forEach((pane, index) => { if (pane !== undefined) targets.set(slots[index].ordinal, pane); });
  return workspace;
};
