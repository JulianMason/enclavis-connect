import { useEffect, useRef, useState, type ReactNode } from "react";

import type { WorkspaceHarnessV1, WorkspaceListV1, WorkspaceOpenResultV1, WorkspacePaneOutcomeV1, WorkspaceV1 } from "../../../../packages/connect/src/contracts/workbench-types";
import type { Thing } from "../data/types";
import { Checkbox } from "../ui/Checkbox";
import { ICONS, markIn } from "../ui/icons";
import { WarnNote } from "../ui/Note";
import { useOnce } from "../ui/use-once";
import { onDesktop } from "../ui/account-live";
import { chooseWorkspaceFolder, type ChosenFolder, listWorkspaces, revealWorkspaceFolder, showTerminal, workspacesChanged } from "../ui/workspaces-live";
import { mayHaveRun, onAnsweredAgain } from "./transport";
import type { ProductIntent, WorkspaceHarness } from "./Ceremony";
import type { ControlTransport } from "./types";
import { FINDER } from "../data/platform";

/** The daemon refuses more panes than this in one workspace. */
const PANE_BOUND = 16;
const UNKNOWN = "A harness Connect no longer finds";

type WorkspaceIntent = Extract<ProductIntent, { kind: "workspace" }>;
/* "behind": macOS kept Terminal behind this window when Connect asked it forward. */
type Result = { readonly result: WorkspaceOpenResultV1; readonly title: string; readonly workspaceId?: string; readonly back: "new" | "all"; readonly behind: boolean };
type View = { readonly kind: "new" } | { readonly kind: "all" } | { readonly kind: "opening"; readonly title: string; readonly starting: readonly WorkspaceHarnessV1[] } | ({ readonly kind: "result" } & Result);

/** A name is one short line of plain text, the same rule the daemon keeps. */
const nameOk = (value: string): boolean => { const name = value.replace(/\s+/g, " ").trim(); return name.length >= 1 && name.length <= 120 && !/\p{Cc}/u.test(name); };
const said = (error: unknown): string => error instanceof Error ? error.message : "Connect stopped before it finished and did not say why. Try again. If it happens again, restart Connect.";
const settled = (pane: WorkspacePaneOutcomeV1): boolean => pane.status === "started" || pane.status === "running";
const STATUS: Record<WorkspacePaneOutcomeV1["status"], string> = { started: "Started", running: "Already open", waiting: "Needs you", failed: "Not ready", skipped: "Skipped" };

/** The marks of a workspace's harnesses, with how many panes each runs in when more than one. */
export function WorkspaceMarks({ harnesses, thingOf }: { harnesses: readonly WorkspaceHarnessV1[]; thingOf: (agentId: string) => Thing | undefined }) {
  return <span className="ws-marks">{harnesses.map((harness) => {
    const thing = thingOf(harness.agentId);
    return <span key={harness.agentId} className="ws-mark" title={`${thing?.name ?? UNKNOWN}${harness.count > 1 ? `, ${harness.count} panes` : ""}`}>
      <span className="ava">{thing ? markIn(thing) : ICONS.agents}</span>
      {harness.count > 1 ? <span className="ws-times">×{harness.count}</span> : null}
    </span>;
  })}</span>;
}

/** New, all and resume for saved workspaces: one folder, its harnesses side by side, opened in one call. */
export function Workspaces({ intent, transport, onSwitch, onDone }: { intent: WorkspaceIntent; transport: ControlTransport; onSwitch?: (intent: ProductIntent) => void; onDone: () => void }) {
  const harnessOf = (agentId: string): WorkspaceHarness | undefined => intent.harnesses.find((harness) => harness.agentId === agentId);
  const thingOf = (agentId: string) => harnessOf(agentId)?.thing;
  const eligible = intent.harnesses.filter((harness) => harness.attached && harness.refusal === undefined);
  const refused = intent.harnesses.filter((harness) => (harness.attached || harness.needsRepair) && harness.refusal !== undefined);
  const [view, setView] = useState<View>(intent.view === "resume" ? { kind: "opening", title: "", starting: [] } : { kind: intent.view });
  const [list, setList] = useState<WorkspaceListV1 | undefined>(undefined);
  const [message, setMessage] = useState<string | null>(null);
  const { working: busy, once } = useOnce();
  const [folder, setFolder] = useState<ChosenFolder | null>(null);
  const [name, setName] = useState("");
  const [counts, setCounts] = useState<Readonly<Record<string, number>>>(() => eligible.length === 1 ? { [eligible[0]!.agentId]: 1 } : {});
  const [renaming, setRenaming] = useState<{ readonly workspaceId: string; readonly name: string } | null>(null);
  /* A rename that got no answer may have run, so its field closes once Connect answers and the list shows the true name. */
  const renameUnsure = useRef(false);
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);

  const act = async <T,>(actionId: string, operation: "query" | "commit", input: Record<string, unknown>): Promise<T> =>
    transport.action<T>({ schema: "connect.control.v1", actionId, operation, input });
  const open = async (input: Record<string, unknown>, title: string, back: "new" | "all", starting: readonly WorkspaceHarnessV1[]) => {
    setMessage(null); setView({ kind: "opening", title, starting });
    try {
      const result = await act<WorkspaceOpenResultV1>("workspaces.open", "commit", input);
      /* The folder handle is spent whatever the answer, so it is chosen again. */
      if ("folderHandle" in input) setFolder(null);
      workspacesChanged();
      /* The pane window is already in a Terminal, which is brought forward in place of opening another. */
      const shown = result.status === "opened" && result.terminalPid !== undefined ? await showTerminal(result.terminalPid) : undefined;
      const workspaceId = result.status === "opened" ? result.workspace.workspaceId : typeof input.workspaceId === "string" ? input.workspaceId : undefined;
      setView({ kind: "result", result, title: result.status === "opened" ? result.workspace.name : title, back, behind: shown === false, ...(workspaceId ? { workspaceId } : {}) });
    } catch (error) { setMessage(said(error)); setView({ kind: back }); }
  };
  const resume = (workspace: WorkspaceV1) => once(() => open({ workspaceId: workspace.workspaceId }, workspace.name, "all", workspace.harnesses));

  useEffect(() => {
    let gone = false;
    listWorkspaces(transport).then((value) => {
      if (gone) return;
      setList(value);
      const asked = intent.view === "resume" ? value.workspaces.find((workspace) => workspace.workspaceId === intent.workspaceId) : undefined;
      if (intent.view === "resume") { if (asked) resume(asked); else { setMessage("That workspace is no longer saved. Choose New workspace to make it again."); setView({ kind: "all" }); } }
    }, (error: unknown) => { if (!gone) setMessage(said(error)); });
    if (intent.view !== "resume") chooseWorkspaceFolder(false).then((value) => { if (!gone && value) setFolder((current) => current ?? value); }, () => undefined);
    return () => { gone = true; };
  }, [intent, transport]);

  /* An open, rename or remove that got no answer may have run, so the list is read again once Connect answers. */
  useEffect(() => onAnsweredAgain(() => {
    workspacesChanged();
    if (renameUnsure.current) { renameUnsure.current = false; setRenaming(null); }
    return listWorkspaces(transport).then(setList, () => undefined);
  }), [transport]);

  const choose = async () => {
    setMessage(null);
    try { const value = await chooseWorkspaceFolder(true); if (value) setFolder(value); }
    catch (error) { setMessage(said(error)); }
  };
  const step = (agentId: string, by: number) => setCounts((current) => {
    const next = (current[agentId] ?? 0) + by;
    if (by > 0 && total >= PANE_BOUND) return current;
    const { [agentId]: _gone, ...rest } = current;
    return next >= 1 ? { ...rest, [agentId]: next } : rest;
  });
  const rename = async () => {
    if (renaming === null || !nameOk(renaming.name)) return;
    setMessage(null);
    try { setList(await act<WorkspaceListV1>("workspaces.rename", "commit", { workspaceId: renaming.workspaceId, name: renaming.name })); setRenaming(null); workspacesChanged(); }
    catch (error) { renameUnsure.current = mayHaveRun(error); setMessage(said(error)); }
  };
  const remove = async (workspaceId: string) => {
    setMessage(null);
    try { setList(await act<WorkspaceListV1>("workspaces.remove", "commit", { workspaceId })); workspacesChanged(); }
    catch (error) { setMessage(said(error)); }
  };

  const title = view.kind === "new" ? "New workspace" : view.kind === "all" ? "All workspaces" : view.title || "Opening your workspace";
  const acts = (...buttons: ReactNode[]) => <div className="note-acts">{buttons}</div>;
  const close = <button key="close" className="pill" type="button" disabled={busy} onClick={onDone}>Close</button>;
  /* The Terminal showing the panes, which Show Terminal asks forward again on a click of the owner's own. */
  const terminalPid = view.kind === "result" && view.result.status === "opened" ? view.result.terminalPid : undefined;

  if (intent.unavailableReason) return <div className="panel"><div className="body-top"><h3>{title}</h3></div><WarnNote>{intent.unavailableReason}</WarnNote>{acts(close)}</div>;

  return <div className="panel ws" aria-label={title}>
    <div className="body-top"><h3>{title}</h3></div>
    {message ? <WarnNote>{message}</WarnNote> : null}
    {view.kind === "opening" ? <section className="scroll" aria-busy="true">
        <p className="ask">Starting each harness in its own pane, side by side in one window. Each can take up to half a minute.</p>
        {view.starting.length ? <ul className="rows ws-panes">{view.starting.map((harness) => {
          const known = harnessOf(harness.agentId);
          return <li key={harness.agentId} className="ws-pane starting">
            <span className="ava">{known ? markIn(known.thing) : ICONS.agents}</span>
            <span className="ws-what"><h4>{known?.label ?? UNKNOWN}{harness.count > 1 ? ` ×${harness.count}` : ""}</h4></span>
            <span className="ws-state"><span className="spin" aria-hidden="true" />Starting</span>
            <span />
          </li>;
        })}</ul> : null}
      </section>

      : view.kind === "result" ? <section className="scroll">
        {view.result.status === "refused" ? <WarnNote>{view.result.message}</WarnNote> : <p className="ask">{(view.result.panes.every(settled) ? "Every harness is open in Terminal." : view.result.panes.some(settled) ? "The harnesses that started are open in Terminal. The rest are listed with what to do." : "None of the harnesses is ready yet. Each is listed with what to do.") + (view.behind ? " macOS kept Terminal behind this window. Choose Show Terminal, or click Terminal in the Dock." : "")}</p>}
        <ul className="rows ws-panes">{paneRows(view.result.panes, (agentId) => harnessOf(agentId)?.label ?? UNKNOWN).map(({ pane, label }) => {
          const harness = harnessOf(pane.agentId);
          return <li key={pane.ordinal} className={`ws-pane ${pane.status}`}>
            <span className="ava">{harness ? markIn(harness.thing) : ICONS.agents}</span>
            <span className="ws-what"><h4>{label}</h4>{pane.cause ? <span className="ws-why">{pane.cause} {pane.fix}</span> : null}</span>
            <span className="ws-state">{STATUS[pane.status]}</span>
            {pane.next === "attach" && harness && onSwitch ? <button className="pill" type="button" onClick={() => onSwitch(harness.attach)}>{harness.attach.kind === "agent_action" && harness.attach.command === "detach" ? "Detach" : "Attach"}</button> : <span />}
          </li>;
        })}</ul>
        {acts(
          terminalPid !== undefined
            ? <button key="show" className={view.result.panes.every(settled) ? "cta" : "pill"} type="button" disabled={busy} onClick={() => once(async () => { const shown = await showTerminal(terminalPid); setView({ ...view, behind: shown === false }); })}>Show Terminal</button>
            : null,
          view.workspaceId && view.result.panes.some((pane) => pane.status === "failed" && pane.next === "retry")
            ? <button key="retry" className="cta" type="button" disabled={busy} onClick={() => { const retried = view.result.panes.filter((pane) => pane.status === "failed" && pane.next === "retry"); once(() => open({ workspaceId: view.workspaceId, ordinals: retried.map((pane) => pane.ordinal) }, view.title, view.back, harnessCounts(retried))); }}>Retry the ones not ready</button>
            : null,
          view.result.status === "refused" && view.workspaceId && list?.workspaces.some((workspace) => workspace.workspaceId === view.workspaceId && workspace.folderState === "missing")
            ? <button key="remove" className="pill" type="button" disabled={busy} onClick={() => { const workspaceId = view.workspaceId!; once(() => remove(workspaceId)); setView({ kind: "all" }); }}>Remove from the list</button>
            : null,
          <button key="back" className="pill" type="button" disabled={busy} onClick={() => setView({ kind: view.back })}>Back</button>,
          close,
        )}
      </section>

      : view.kind === "all" ? <section className="scroll">
        {list === undefined ? <p className="ask"><span>Reading your workspaces.</span></p> : list.workspaces.length === 0 ? <p className="ask">No saved workspaces yet. A workspace is saved the first time it opens.</p> : <ul className="rows ws-list">{list.workspaces.map((workspace) => {
          const missing = workspace.folderState === "missing";
          const editing = renaming?.workspaceId === workspace.workspaceId ? renaming : null;
          return <li key={workspace.workspaceId} className={`ws-saved${missing ? " gone" : ""}`}>
            {editing ? <form className="ws-rename" onSubmit={(event) => { event.preventDefault(); once(rename); }}>
              <input aria-label={`New name for ${workspace.name}`} value={editing.name} maxLength={120} autoFocus onChange={(event) => setRenaming({ workspaceId: workspace.workspaceId, name: event.target.value })} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setRenaming(null); } }} />
              <button className="pill" type="submit" disabled={busy || !nameOk(editing.name)}>Save</button>
              <button className="pill" type="button" disabled={busy} onClick={() => setRenaming(null)}>Cancel</button>
            </form> : <span className="ws-what"><h4>{workspace.name}</h4><span className={missing ? "ws-gone" : "ws-where"}>{missing ? "Folder not found" : workspace.folder}</span></span>}
            <WorkspaceMarks harnesses={workspace.harnesses} thingOf={thingOf} />
            <span className="ws-acts">
              {missing || editing ? null : <>
                <button className="pill" type="button" disabled={busy} onClick={() => resume(workspace)}>Open</button>
                <button className="pill" type="button" disabled={busy} onClick={() => setRenaming({ workspaceId: workspace.workspaceId, name: workspace.name })}>Rename</button>
                {onDesktop() ? <button className="pill" type="button" aria-label={`Show ${workspace.name} in ${FINDER}`} onClick={() => { setMessage(null); revealWorkspaceFolder(workspace.workspaceId).catch((error: unknown) => setMessage(said(error))); }}>Show in {FINDER}</button> : null}
              </>}
              {editing ? null : <button className="pill" type="button" disabled={busy} aria-label={`Remove ${workspace.name} from this list. The folder stays as it is.`} title="Remove from this list. The folder stays as it is." onClick={() => once(() => remove(workspace.workspaceId))}>Remove</button>}
            </span>
          </li>;
        })}</ul>}
        {acts(<button key="new" className="cta" type="button" disabled={busy} onClick={() => { setMessage(null); setView({ kind: "new" }); }}>New workspace</button>, close)}
      </section>

      : <form className="scroll" onSubmit={(event) => { event.preventDefault(); if (folder && total >= 1) { const harnesses = Object.entries(counts).map(([agentId, count]) => ({ agentId, count })); once(() => open({ folderHandle: folder.folderHandle, ...(name.trim() ? { name: name.trim() } : {}), harnesses }, name.trim() || folder.name, "new", harnesses)); } }}>
        <div className="field"><label htmlFor="ws-folder">Folder</label>
          <span className="ws-folder"><span id="ws-folder" className={folder ? "ws-where" : "ws-none"}>{folder ? folder.folder : "No folder chosen"}</span><button className="pill" type="button" disabled={busy} onClick={() => once(choose)}>{folder ? "Change" : "Choose"}</button></span>
        </div>
        <div className="field"><label htmlFor="ws-name">Name (optional)</label><input id="ws-name" value={name} maxLength={120} placeholder={folder?.name ?? "The folder name"} autoComplete="off" onChange={(event) => setName(event.target.value)} /></div>
        <p className="ws-label">Harnesses</p>
        {eligible.length === 0 ? <WarnNote>None of your attached harnesses can open in the Harness Orchestration Pane now. Why is listed below.</WarnNote> : <ul className="rows ws-pick">{eligible.map((harness) => {
          const count = counts[harness.agentId] ?? 0;
          return <li key={harness.agentId} className="ws-harness">
            <label><Checkbox checked={count > 0} disabled={count === 0 && total >= PANE_BOUND} onCheckedChange={(checked) => step(harness.agentId, checked === true ? 1 : -count)} /><span className="ava">{markIn(harness.thing)}</span><span>{harness.label}</span></label>
            {count > 0 ? <span className="ws-step" role="group" aria-label={`Panes for ${harness.label}`}>
              <button type="button" aria-label={`One pane fewer for ${harness.label}`} title="One pane fewer" disabled={count <= 1} onClick={() => step(harness.agentId, -1)}>{ICONS.minus}</button>
              <span className="num" aria-live="polite">{count}</span>
              <button type="button" aria-label={`One pane more for ${harness.label}`} title="One pane more" disabled={total >= PANE_BOUND} onClick={() => step(harness.agentId, 1)}>{ICONS.plus}</button>
            </span> : null}
          </li>;
        })}</ul>}
        {total >= PANE_BOUND ? <p className="field-note">One workspace holds up to {PANE_BOUND} panes.</p> : null}
        {refused.length ? <details className="ws-refused" open={eligible.length === 0}>
          <summary>{refused.length === 1 ? "1 harness cannot open in the pane" : `${refused.length} harnesses cannot open in the pane`}</summary>
          <ul className="lines quiet">{refused.map((harness) => <li key={harness.agentId}><strong>{harness.label}.</strong> {harness.refusal!.cause} {harness.refusal!.fix}{harness.needsRepair && onSwitch ? <> <button className="pill" type="button" onClick={() => onSwitch(harness.attach)}>Repair</button></> : null}</li>)}</ul>
        </details> : null}
        {acts(
          <button key="open" className="cta" type="submit" disabled={busy || !folder || total < 1}>Open</button>,
          list?.workspaces.length ? <button key="all" className="pill" type="button" disabled={busy} onClick={() => { setMessage(null); setView({ kind: "all" }); }}>All workspaces</button> : null,
          <button key="cancel" className="pill" type="button" disabled={busy} onClick={onDone}>Cancel</button>,
        )}
      </form>}
  </div>;
}

/** How many of the given panes each harness has, in the order they appear. */
const harnessCounts = (panes: readonly WorkspacePaneOutcomeV1[]): WorkspaceHarnessV1[] => {
  const counts = new Map<string, number>();
  for (const pane of panes) counts.set(pane.agentId, (counts.get(pane.agentId) ?? 0) + 1);
  return [...counts].map(([agentId, count]) => ({ agentId, count }));
};

/** Each pane named by its harness, numbered when the harness runs in more than one. */
const paneRows = (panes: readonly WorkspacePaneOutcomeV1[], labelOf: (agentId: string) => string) => {
  const seen = new Map<string, number>();
  const many = new Set(panes.filter((pane, index) => panes.findIndex((other) => other.agentId === pane.agentId) !== index).map((pane) => pane.agentId));
  return panes.map((pane) => {
    const index = (seen.get(pane.agentId) ?? 0) + 1;
    seen.set(pane.agentId, index);
    return { pane, label: many.has(pane.agentId) ? `${labelOf(pane.agentId)} ${index}` : labelOf(pane.agentId) };
  });
};
