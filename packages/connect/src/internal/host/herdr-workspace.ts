/* Opening a workspace: every harness side by side in one Herdr tab, each in its own pane. */
import type { WorkspacePaneRecord } from "../persistence/workspace-store.js";
import type { WorkspacePaneOutcomeV1 } from "../../contracts/workbench-types.js";
import { COMMAND_TIMEOUT_MS, commandErrorCode, isRecord, type JsonRecord, responseResult, runHerdr, text } from "./herdr-command.js";
import type { PreparedPane } from "./herdr-host.js";
import { attachmentAgentName, paneAgent, paneEnvironmentArguments, paneHasCurrentAttachmentGeneration, paneId, processInfoIsShell, recordsFrom, restartArguments, sameFolder, startFreshAgent } from "./herdr-panes.js";
import { growOpenWindow, type PaneWindow, showVisibleHerdr } from "./herdr-server.js";

/** The whole open stops waiting after this, so a hung call fails the harnesses after it plainly. */
const OPEN_DEADLINE_MS = 360_000;
/** An agent start waits up to its own timeout plus process slack. */
const AGENT_START_BUDGET_MS = 35_000;
/** How long a harness Herdr called ready must stay up before Connect reports it started. */
const SETTLE_MS = 6_000;
/** The pause between tries when Herdr cannot list its harnesses after the settle. */
const LIST_RETRY_MS = 500;
/** Up to three panes sit side by side; more form rows under them. */
const MAX_COLUMNS = 3;

export type WorkspaceSlot = { readonly ordinal: number; readonly agentId: string; readonly prepared: PreparedPane };
export type SlotOutcome = WorkspacePaneOutcomeV1 & { readonly pane?: WorkspacePaneRecord };
type Reason = { readonly cause: string; readonly fix: string };

/* A harness that did not start keeps its pane, so what it printed stays where the owner can read it. */
const START_FAILED: Reason = { cause: "The harness stopped before it was ready.", fix: "Its pane stays open with what it printed. Read it there, then retry this harness." };
const NOT_READY: Reason = { cause: "The harness did not say it was ready in time.", fix: "Its pane stays open with what it printed. Read it there, then retry this harness." };
const WAITING: Reason = { cause: "The harness is asking you something in its pane before it starts, for example whether you trust this folder.", fix: "Answer it in the pane window." };
const PANE_FAILED: Reason = { cause: "The pane window could not make a pane for this harness.", fix: "Retry this harness." };
const OUT_OF_TIME: Reason = { cause: "Connect stopped waiting before this harness could start.", fix: "Retry this harness." };
const STALE: Reason = { cause: "This pane still runs the harness from before it was attached again.", fix: "Quit the harness in that pane, then retry." };
/* The open as a whole says what to do; each pane only says it did not start. */
const NO_WINDOW = { cause: "Not started, because the pane window did not open." } as const;
const UNCHECKED: Reason = { cause: "Connect could not check that the harness kept running after it started.", fix: "Look at its pane. If the harness is not running there, retry this harness." };
const QUIT_BESIDE: Reason = { cause: "The harness quit while Connect added panes beside it, and it did not start again.", fix: "Its pane stays open with what it printed. Read it there, then retry this harness." };

const failed = (slot: WorkspaceSlot, reason: Reason): SlotOutcome => ({ ordinal: slot.ordinal, agentId: slot.agentId, status: "failed", ...reason, next: "retry" });

/** Where each new pane goes: the column and row of a balanced grid, filled a row at a time. */
const gridOf = (count: number): { readonly columns: number; readonly rowsIn: (column: number) => number } => {
  const columns = count <= MAX_COLUMNS ? count : Math.min(MAX_COLUMNS, Math.ceil(Math.sqrt(count)));
  return { columns, rowsIn: (column) => Math.ceil((count - column) / columns) };
};
/** A new pane window wide and tall enough for the grid, beside Herdr's sidebar. */
export const windowFor = (count: number): { readonly columns: number; readonly rows: number } => {
  const grid = gridOf(Math.max(1, count));
  return { columns: 30 + grid.columns * 90, rows: Math.max(40, grid.rowsIn(0) * 24 + 2) };
};
const ratio = (share: number): string => String(Math.min(0.9, Math.max(0.1, share)));

/**
 * Opens the slots in one Herdr workspace tab, or fills the tab a saved
 * workspace already has: a harness still running there is left as it is, and
 * the rest get new panes.
 * Each start is checked against its own attachment generation. A pane still
 * running an earlier attachment stays recorded, so once the owner quits it the
 * retry uses that pane again instead of adding one. A pane whose harness
 * did not start stays open and recorded, so the owner reads why in it. Its
 * retry opens a fresh pane in the same place and closes the old one, because a
 * harness that died can leave its shell in terminal modes that garble the next
 * start typed into it.
 */
export const fillWorkspace = async (folder: string, label: string, slots: readonly WorkspaceSlot[], prior: { readonly herdrWorkspace?: string; readonly panes: readonly WorkspacePaneRecord[] }): Promise<{ readonly herdrWorkspace?: string; readonly terminalPid?: number; readonly windowOpening?: true; readonly windowFailed?: true; readonly outcomes: readonly SlotOutcome[] }> => {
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
  /* The harnesses already running in the tab, as Herdr listed them before any pane was added. */
  const running = new Map<number, JsonRecord>();
  let fit = windowFor(slots.length);
  let grown = false;

  let herdrWorkspace: string | undefined;
  let existing: readonly JsonRecord[] = [];
  if (prior.herdrWorkspace !== undefined) {
    try {
      existing = recordsFrom(await herdr(["pane", "list", "--workspace", prior.herdrWorkspace]), "panes");
      herdrWorkspace = existing.length > 0 ? prior.herdrWorkspace : undefined;
    } catch { herdrWorkspace = undefined; }
  }
  const needed: WorkspaceSlot[] = [];
  const replaced: (readonly [WorkspaceSlot, string])[] = [];
  if (herdrWorkspace !== undefined) {
    let agents: readonly JsonRecord[] = [];
    try { agents = recordsFrom(await herdr(["agent", "list"]), "agents"); } catch { agents = []; }
    for (const slot of slots) {
      const recorded = prior.panes.find((pane) => pane.ordinal === slot.ordinal && pane.agentId === slot.agentId);
      const agent = recorded === undefined ? undefined : agents.find((item) => paneId(item) === recorded.paneId && item.name === recorded.agentName && paneAgent(item) === slot.prepared.harness.kind);
      if (recorded !== undefined && agent !== undefined) {
        const current = paneHasCurrentAttachmentGeneration(agent, slot.prepared.leaf);
        outcomes.set(slot.ordinal, current ? { ordinal: slot.ordinal, agentId: slot.agentId, status: "running", pane: recorded } : { ...failed(slot, STALE), pane: recorded });
        if (current) running.set(slot.ordinal, agent);
        continue;
      }
      const leftover = recorded === undefined ? undefined : existing.find((pane) => paneId(pane) === recorded.paneId);
      if (leftover !== undefined && paneAgent(leftover) === undefined && await sameFolder(leftover, folder) && await processInfoIsShell(binaryPath, leftover, environment) === true) {
        replaced.push([slot, recorded!.paneId]);
        continue;
      }
      needed.push(slot);
    }
    /* Only the tab Connect laid the workspace out in counts: the tab of a pane
       it recorded, else the tab of the last pane. Panes in the owner's other
       tabs of this workspace neither size the window nor take new panes. */
    const tabOf = (pane: JsonRecord | undefined): string | undefined => pane !== undefined && text(pane.tab_id) ? pane.tab_id : undefined;
    const home = tabOf(existing.find((pane) => prior.panes.some((recorded) => recorded.paneId === paneId(pane)))) ?? tabOf(existing.at(-1));
    const inTab = (panes: readonly JsonRecord[]): readonly JsonRecord[] => home === undefined ? panes : panes.filter((pane) => tabOf(pane) === home);
    const tab = inTab(existing);
    /* The window grows to fit the tab before any pane is added, so the
       harnesses already running there are not left too narrow to use. */
    fit = windowFor(tab.length + needed.length);
    if (needed.length + replaced.length > 0) grown = await growOpenWindow(binaryPath, fit);
    /* New panes in a tab that already has some go on after its last pane:
       beside it while the row has room, under it after that. */
    let anchor = tab.map(paneId).filter(text).at(-1);
    let present = tab.length;
    for (const slot of needed) {
      if (anchor === undefined) { outcomes.set(slot.ordinal, failed(slot, PANE_FAILED)); continue; }
      try {
        const made = await split(herdr, anchor, present < MAX_COLUMNS ? "right" : "down", 0.5, folder, slot);
        targets.set(slot.ordinal, made); anchor = made; present += 1;
      } catch { outcomes.set(slot.ordinal, failed(slot, remaining() <= 0 ? OUT_OF_TIME : PANE_FAILED)); }
    }
    for (const [slot, old] of replaced) {
      try {
        targets.set(slot.ordinal, await split(herdr, old, "right", 0.5, folder, slot));
        await herdr(["pane", "close", old]).catch(() => undefined);
      } catch { outcomes.set(slot.ordinal, failed(slot, remaining() <= 0 ? OUT_OF_TIME : PANE_FAILED)); }
    }
    /* The tab is counted again once its panes are in, and the window grows
       further when the tab holds more than the count before showed, still
       before any harness starts in a new pane. */
    if (targets.size > 0) {
      try {
        const after = windowFor(inTab(recordsFrom(await herdr(["pane", "list", "--workspace", herdrWorkspace]), "panes")).length);
        if (after.columns > fit.columns || after.rows > fit.rows) {
          fit = { columns: Math.max(fit.columns, after.columns), rows: Math.max(fit.rows, after.rows) };
          grown = await growOpenWindow(binaryPath, fit) || grown;
        }
      } catch { /* The window keeps the size the first count gave. */ }
    }
  } else {
    needed.push(...slots);
    herdrWorkspace = await layOutGrid(herdr, folder, label, needed, targets, outcomes, remaining);
  }

  /* The window opens on the new panes before any harness starts in them, so
     each harness first draws at the size it keeps. A window attaching while a
     harness starts resizes it mid start, and OpenCode 1.18 crashes on that.
     A tab whose harnesses all still run shows too, so a reopen never ends
     with no window. */
  let window: PaneWindow | undefined;
  if (herdrWorkspace !== undefined && (targets.size > 0 || [...outcomes.values()].some((outcome) => outcome.pane !== undefined))) {
    try { await herdr(["workspace", "focus", herdrWorkspace]); } catch { /* The window still opens on the server's current tab. */ }
    window = await showVisibleHerdr(binaryPath, environment, fit);
  }
  /* No harness starts where the owner cannot see it. The shells this open
     made go again: a tab it made is closed, and panes it added to a saved
     tab are closed, so the tab is as the owner left it. */
  if (window?.status === "failed" && herdrWorkspace !== undefined) {
    if (prior.herdrWorkspace !== herdrWorkspace) await runHerdr(binaryPath, ["workspace", "close", herdrWorkspace], environment).catch(() => undefined);
    else for (const made of targets.values()) await runHerdr(binaryPath, ["pane", "close", made], environment).catch(() => undefined);
    return { ...(prior.herdrWorkspace === herdrWorkspace ? { herdrWorkspace } : {}), windowFailed: true, outcomes: slots.map((slot) => outcomes.get(slot.ordinal) ?? { ordinal: slot.ordinal, agentId: slot.agentId, status: "skipped", ...NO_WINDOW }) };
  }

  let lastChange = targets.size > 0 || grown ? Date.now() : 0;
  const start = async (slot: WorkspaceSlot, target: string, argv: readonly string[]): Promise<SlotOutcome> => {
    const name = attachmentAgentName(slot.prepared.leaf.attachmentGeneration);
    const pane = { ordinal: slot.ordinal, agentId: slot.agentId, paneId: target, agentName: name };
    try {
      const fresh = await startFreshAgent(binaryPath, target, folder, slot.prepared.harness, name, argv, slot.prepared.environment);
      const agent = fresh?.agent;
      lastChange = Date.now();
      const started = isRecord(agent) && agent.agent === slot.prepared.harness.kind && agent.pane_id === target && paneHasCurrentAttachmentGeneration(agent, slot.prepared.leaf);
      return !started ? { ...failed(slot, START_FAILED), pane } : fresh?.waiting === true ? { ordinal: slot.ordinal, agentId: slot.agentId, status: "waiting", ...WAITING, pane } : { ordinal: slot.ordinal, agentId: slot.agentId, status: "started", pane };
    } catch (error) { return { ...failed(slot, remaining() <= 0 ? OUT_OF_TIME : commandErrorCode(error) === "timeout" ? NOT_READY : START_FAILED), pane }; }
  };
  for (const slot of slots) {
    const target = targets.get(slot.ordinal);
    if (target === undefined || outcomes.has(slot.ordinal)) continue;
    outcomes.set(slot.ordinal, remaining() < AGENT_START_BUDGET_MS ? failed(slot, OUT_OF_TIME) : await start(slot, target, slot.prepared.leaf.argv.slice(1)));
  }

  /* A tab Connect just made, where no pane was made for any harness, is closed. */
  const held = [...outcomes.values()].filter((outcome) => outcome.pane !== undefined);
  if (held.length === 0 && herdrWorkspace !== undefined && prior.herdrWorkspace !== herdrWorkspace) {
    try { await runHerdr(binaryPath, ["workspace", "close", herdrWorkspace], environment); } catch { /* Nothing started in it. */ }
    herdrWorkspace = undefined;
  }
  /* Herdr calls a harness ready once its first screen is up. One that dies a
     moment later is caught here, and its pane stays. A harness that ran
     before panes were added beside it and quit since (OpenCode can crash when
     its pane is resized) starts again in a fresh pane in its place, on its own
     session when Herdr holds one, so no pane counts as running with nothing in it. */
  const startedPanes = (): readonly (readonly [WorkspaceSlot, WorkspacePaneRecord])[] => slots.flatMap((slot) => { const outcome = outcomes.get(slot.ordinal); return outcome?.status === "started" && outcome.pane !== undefined ? [[slot, outcome.pane] as const] : []; });
  /* The panes whose harness is gone, or undefined when Herdr could not list its harnesses before the deadline. */
  const gone = async (checked: readonly (readonly [WorkspaceSlot, WorkspacePaneRecord])[]): Promise<readonly (readonly [WorkspaceSlot, WorkspacePaneRecord])[] | undefined> => {
    if (checked.length === 0) return [];
    const settle = Math.min(SETTLE_MS - (Date.now() - lastChange), remaining());
    if (settle > 0) await new Promise((resolve) => setTimeout(resolve, settle));
    for (;;) {
      try {
        const live = recordsFrom(await runHerdr(binaryPath, ["agent", "list"], environment), "agents");
        /* Herdr can keep the name of a harness that quit, with no harness kind and an unknown state. */
        return checked.filter(([slot, pane]) => !live.some((item) => paneId(item) === pane.paneId && item.name === pane.agentName && paneAgent(item) === slot.prepared.harness.kind));
      } catch {
        if (remaining() <= LIST_RETRY_MS) return undefined;
        await new Promise((resolve) => setTimeout(resolve, LIST_RETRY_MS));
      }
    }
  };
  const beside = lastChange === 0 ? [] : slots.flatMap((slot) => { const outcome = outcomes.get(slot.ordinal); return running.has(slot.ordinal) && outcome?.pane !== undefined ? [[slot, outcome.pane] as const] : []; });
  const checked = [...startedPanes(), ...beside];
  const lost = await gone(checked);
  /* A harness Connect could not see after the settle is not called started or running. */
  if (lost === undefined) for (const [slot, pane] of checked) outcomes.set(slot.ordinal, { ...failed(slot, UNCHECKED), pane });
  for (const [slot, pane] of lost ?? []) {
    const agent = running.get(slot.ordinal);
    if (agent === undefined) { outcomes.set(slot.ordinal, { ...failed(slot, START_FAILED), pane }); continue; }
    if (remaining() < AGENT_START_BUDGET_MS) { outcomes.set(slot.ordinal, { ...failed(slot, QUIT_BESIDE), pane }); continue; }
    try {
      const made = await split(herdr, pane.paneId, "right", 0.5, folder, slot);
      await herdr(["pane", "close", pane.paneId]).catch(() => undefined);
      const again = await start(slot, made, restartArguments(agent, slot.prepared.harness, slot.prepared.leaf));
      outcomes.set(slot.ordinal, again.status === "failed" ? { ...again, ...QUIT_BESIDE } : again);
    } catch { outcomes.set(slot.ordinal, { ...failed(slot, QUIT_BESIDE), pane }); }
  }
  const restarted = (lost ?? []).flatMap(([slot]) => running.has(slot.ordinal) && outcomes.get(slot.ordinal)?.status === "started" ? [[slot, outcomes.get(slot.ordinal)!.pane!] as const] : []);
  const lostAgain = await gone(restarted);
  for (const [slot, pane] of lostAgain ?? restarted) outcomes.set(slot.ordinal, { ...failed(slot, lostAgain === undefined ? UNCHECKED : QUIT_BESIDE), pane });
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
