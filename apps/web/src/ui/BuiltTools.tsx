import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";

import type { BuiltToolDataChangedV1, BuiltToolDataV1, BuiltToolFilesV1, BuiltToolNeedV1, BuiltToolDecisionV1, BuiltToolScreenV1, BuiltToolRunV1, BuiltToolsReadV1, EventHookChangedV1, EventHookChangeV1, EventHooksReadV1, ScheduleChangedV1, ScheduleChangeV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import type { CommunityChangeV1, CommunityReadV1 } from "../../../../packages/connect/src/contracts/hosted-types";
import type { TrustChangeV1 } from "../../../../packages/connect/src/contracts/trust-types";
import type { ToolCallReader } from "./Activity";
import { Community } from "./Community";
import { WarnNote } from "./Note";
import { plural } from "./RoomWakeRows";
import { PastRuns, STATUS, nextRun } from "./Schedules";
import { ScriptSheet } from "./ScriptSchedule";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Sheet } from "./Sheet";
import { STATE, said } from "./ToolParts";
import { ToolSheet } from "./ToolSheet";

/** Reads every built tool version, and applies the owner's decision on one. A refusal throws with Connect's reason. */
export interface BuiltToolControl {
  /** One page of tools from start, or the page that holds the tool named in show. */
  read(start?: number, show?: string): Promise<BuiltToolsReadV1>;
  /** One version's input and file list, with the text of the files asked for, or of those that differ from another version, while they fit one answer. */
  files(name: string, version: number, texts?: "all" | "skills" | readonly string[], against?: number): Promise<BuiltToolFilesV1>;
  decide(name: string, version: number, decision: BuiltToolDecisionV1): Promise<void>;
  /** Adds a copy of one version under a new name, or a tool from a shared file for one harness. It waits for the person's own Make live. */
  add(from: { name: string; version: number; to: string } | { text: string; agentId: string }): Promise<{ name: string; version: number }>;
  /** Renames a tool and everything that names it. A refusal throws with Connect's reason. */
  rename(name: string, to: string): Promise<void>;
  schedule(change: ScheduleChangeV1): Promise<ScheduleChangedV1>;
  /** Runs a version that waits for review once, as the harness that proposed it. It never makes the version live. */
  trial(name: string, version: number, input: Record<string, unknown>, action?: string): Promise<void>;
  /** Runs the live version by hand, as the harness that proposed it, through the same rules as any call. */
  run(name: string, input: Record<string, unknown>, action?: string): Promise<BuiltToolRunV1>;
  /** Saves an older version's whole folder as the newest and makes it live. */
  restore(name: string, version: number): Promise<void>;
  /** Adds, changes or, with no text, removes one skill of the newest version. It saves a new version, live at once when that one was. */
  skill(name: string, version: number, skill: string, text?: string): Promise<void>;
  /** What the tool keeps in its own store, with the first rows of one table. */
  data(name: string, table?: string): Promise<BuiltToolDataV1>;
  /** Exports every table into Downloads, or clears the store. */
  dataChange(name: string, change: "export" | "clear"): Promise<BuiltToolDataChangedV1>;
  /** A one use link to the tool's own screen. */
  screen(name: string): Promise<BuiltToolScreenV1>;
  /** Addresses that receive signed events, each with its delivery log. */
  events(): Promise<EventHooksReadV1>;
  changeEvents(change: EventHookChangeV1): Promise<EventHookChangedV1>;
  /** One trust change, such as whether one schedule asks before each run. */
  trust(change: TrustChangeV1): Promise<void>;
  /** Opens the add connection sheet filled in for one thing a tool needs, then calls back when it closes. */
  connect(need: BuiltToolNeedV1, back: () => void): void;
  /** One page of the Enclavis community catalogue, found by words. Anyone may read it. */
  community(q: string, offset?: number): Promise<CommunityReadV1>;
  /** Installs, publishes, removes or reports one community package. A refusal throws with Connect's reason. */
  changeCommunity(change: CommunityChangeV1): Promise<{ readonly id?: string; readonly name?: string; readonly version?: number }>;
}
/* A tool someone shared with Copy to share, brought in for one harness. Connect checks it as it checks any proposal, and it waits for the person. */
function BringIn({ harnesses, control, onDone, onClose }: { harnesses: BuiltToolsReadV1["harnesses"]; control: BuiltToolControl; onDone: (name: string) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const [agentId, setAgentId] = useState(harnesses[0]?.agentId ?? "");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const add = async () => {
    setBusy(true);
    setRefused(null);
    try { const added = await control.add({ text: text.trim(), agentId }); toast(`${toolWords(added.name)} version ${added.version} waits for you to make it live.`); onDone(added.name); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <Sheet label="Bring in a tool" onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>Bring in a tool</h3></div>
        <div className="scroll">
          <form className="sched-form" onSubmit={(event) => { event.preventDefault(); void add(); }}>
            {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
            <div className="field">
              <label htmlFor="bring-text">The tool, as copied with Copy to share</label>
              <input id="bring-text" value={text} spellCheck={false} autoComplete="off" onChange={(event) => setText(event.target.value)} />
            </div>
            <div className="sched-line">
              <span className="k-said">Runs as</span>
              {harnesses.length === 0 ? <span className="k-said">Attach a harness first.</span> : (
                <Select value={agentId} onValueChange={setAgentId}>
                  <SelectTrigger aria-label="Runs as"><SelectValue /></SelectTrigger>
                  <SelectContent>{harnesses.map((harness) => <SelectItem key={harness.agentId} value={harness.agentId}>{harness.label}</SelectItem>)}</SelectContent>
                </Select>
              )}
            </div>
            <p className="k-said">Connect finds each connection here by its name and checks the tool as it checks any proposal. It waits for you to make it live. A tool with a name you already have becomes its next version.</p>
            <div className="note-acts">
              <button type="submit" className="cta" disabled={busy || text.trim() === "" || agentId === ""}>{busy ? "Working" : "Bring in"}</button>
              <button type="button" className="pill" disabled={busy} onClick={onClose}>Cancel</button>
            </div>
          </form>
        </div>
      </div>
    </Sheet>
  );
}

/** Tools your harnesses built for themselves. None runs until you make it live here. */
export function BuiltTools({ control, calls, opens }: { control?: BuiltToolControl; calls?: ToolCallReader; opens?: string }) {
  const [read, setRead] = useState<BuiltToolsReadV1 | null>(null);
  const [lost, setLost] = useState(false);
  const [open, setOpen] = useState<string | null>(opens ?? null);
  const [script, setScript] = useState<string | null>(null);
  useEffect(() => { if (opens) setOpen(opens); }, [opens]);
  const [past, setPast] = useState(false);
  const [bringing, setBringing] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [tick, setTick] = useState(0);
  // Where each page before this one starts, so Previous goes back the way Next came.
  const [back, setBack] = useState<readonly number[]>([]);
  const [start, setStart] = useState(0);

  useEffect(() => {
    if (!control) return;
    let live = true;
    const load = () => control.read(start, open ?? undefined).then((got) => { if (live) { setRead(got); setLost(false); if (got.page.start !== start) { setBack([]); setStart(got.page.start); } } }, () => { if (live) setLost(true); });
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [control, tick, start, open]);

  const names = [...new Set((read?.tools ?? []).map((tool) => tool.name))];
  const versionsOf = (name: string) => (read?.tools ?? []).filter((tool) => tool.name === name);
  const waiting = read?.waiting ?? 0;
  const page = read?.page;
  const schedulesOf = (name: string) => (read?.schedules ?? []).filter((item) => item.tool === name);
  const none = !control ? "Built tools appear here once Connect is running."
    : lost && !read ? "Connect could not read its built tools. It tries again in a moment."
      : !read ? "Reading built tools." : "No built tools yet. When a harness builds one, it shows here.";
  const opened = open === null ? [] : versionsOf(open);
  // Scripts belong to no tool, so they lead the first page.
  const scripts = page === undefined || page.start === 0 ? read?.scripts ?? [] : [];
  // Needs attention opens a script by its name, as it opens a tool.
  const scripted = read?.scripts.find((item) => item.scheduleId === script) ?? (open !== null && opened.length === 0 ? read?.scripts.find((item) => item.tool === open) : undefined);

  return (
    <div className="panel" key="built">
      <div className="body-top"><h3>Built tools</h3></div>
      {read && names.length + scripts.length > 0 ? <p className="a-note" role="status">{waiting === 0 ? "Nothing waits for you." : `${plural(waiting, "thing")} ${waiting === 1 ? "waits" : "wait"} for you.`}</p> : null}
      {lost && read ? <WarnNote role="status">Connect is not answering. What you see may be out of date.</WarnNote> : null}
      <div className="scroll">
        {names.length + scripts.length === 0 ? <p className="a-none" role="status">{none}</p> : (
          <ul className="rows activity">
            {scripts.map((item) => (
              <li key={item.scheduleId} className="go">
                <button type="button" className="go-btn" onClick={() => setScript(item.scheduleId)} onKeyDown={(event) => { if (event.key === " ") event.preventDefault(); }}>
                  <span className="row-face">
                    <span className="named">
                      <h4>{toolWords(item.tool)}</h4>
                      <span className="s">A script that can wake {item.agentLabel}</span>
                    </span>
                  </span>
                  <span className="end">
                    <span className={`state${item.status === "proposed" || item.pauseReason ? " warn" : item.status === "live" ? "" : " idle"}`}>{STATUS[item.status]}</span>
                    <span className="s">{item.toolLabels.length === 0 ? "Calls no tools" : `Calls ${plural(item.toolLabels.length, "tool")}`} · {nextRun([item]) ?? item.agentLabel}</span>
                  </span>
                </button>
              </li>
            ))}
            {names.map((name) => {
              const versions = versionsOf(name);
              const wait = versions.find((tool) => tool.status === "proposed") ?? (schedulesOf(name).some((item) => item.status === "proposed") ? versions[0] : undefined);
              const next = nextRun(schedulesOf(name));
              const live = versions.find((tool) => tool.status === "live");
              const top = wait ?? live ?? versions[0]!;
              const state = wait ? STATE.proposed : live ? `Live, version ${live.version}` : STATE[top.status];
              return (
                <li key={name} className="go">
                  <button type="button" className="go-btn" onClick={() => setOpen(name)} onKeyDown={(event) => { if (event.key === " ") event.preventDefault(); }}>
                    <span className="row-face">
                      <span className="named">
                        <h4>{toolWords(name)}</h4>
                        <span className="s">{top.description}</span>
                      </span>
                    </span>
                    <span className="end">
                      <span className={`state${wait ? " warn" : top.status === "live" || live ? "" : " idle"}`}>{state}</span>
                      <span className="s">{top.class === "read" ? "Reads only" : "Changes things"} · {next ?? top.proposerLabel}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {page && (page.next !== undefined || page.start > 0) ? (
          <p className="a-note row">
            <span className="num">{`${page.start + 1} to ${page.start + names.length} of ${page.total} tools`}</span>
            <span className="pages">
              {page.start > 0 ? <button type="button" onClick={() => { setStart(back.at(-1) ?? 0); setBack(back.slice(0, -1)); }}>Previous</button> : null}
              {page.next !== undefined ? <button type="button" onClick={() => { setBack([...back, page.start]); setStart(page.next!); }}>Next</button> : null}
            </span>
          </p>
        ) : null}
        <p className="a-note after">A harness can build a tool for itself. It runs only on the addresses it names, and it never sees a key. Turn on Review before a built tool goes live in Permissions to decide each one first.</p>
        {read && read.pastRuns.length > 0 ? <button type="button" className="a-more" onClick={() => setPast(true)}>Past scheduled runs</button> : null}
        {control && read ? <button type="button" className="a-more" onClick={() => setBringing(true)}>Bring in a tool</button> : null}
        {control && read ? <button type="button" className="a-more" onClick={() => setSharing(true)}>Community tools</button> : null}
      </div>
      {/* The dialog sits over the whole window, as the Approval dialog does. Inside the panel its scrim and blur stop at the panel edge. */}
      {control && read && opened.length > 0 ? createPortal(<ToolSheet key={open} versions={opened} read={read} control={control} {...(calls ? { calls } : {})} onDone={() => setTick((value) => value + 1)} onRenamed={(name) => { setOpen(name); setTick((value) => value + 1); }} onClose={() => setOpen(null)} />, document.body) : null}
      {bringing && control && read ? createPortal(<BringIn harnesses={read.harnesses} control={control} onDone={(name) => { setBringing(false); setOpen(name); setTick((value) => value + 1); }} onClose={() => setBringing(false)} />, document.body) : null}
      {sharing && control && read ? createPortal(<Community harnesses={read.harnesses} control={control} onDone={(name) => { setSharing(false); setOpen(name); setTick((value) => value + 1); }} onClose={() => setSharing(false)} />, document.body) : null}
      {control && scripted ? createPortal(<ScriptSheet key={scripted.scheduleId} script={scripted} onChange={async (change) => { const changed = await control.schedule(change); setTick((value) => value + 1); return changed; }} onTrust={async (change) => { await control.trust(change); setTick((value) => value + 1); }} onClose={() => { setScript(null); setOpen(null); }} />, document.body) : null}
      {past && read ? createPortal(<PastRuns runs={read.pastRuns} onClose={() => setPast(false)} />, document.body) : null}
    </div>
  );
}
