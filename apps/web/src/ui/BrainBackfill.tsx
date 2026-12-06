import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { MemoryBackfillChoicesV1, MemoryBackfillGroupV1, MemoryBackfillTotalsV1, MemoryBackfillV1 } from "../../../../packages/connect/src/contracts/memory-types";
import { count, dayName, listed } from "../data/say";
import { ControlTransportFailure } from "../product-control";
import type { MemoryControl } from "./Brain";
import { Checkbox } from "./Checkbox";
import { ICONS } from "./icons";
import { Menu, MenuCheckboxItem, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./Menu";
import { Sheet } from "./Sheet";
import { THIS_MAC } from "../data/platform";

type When = "all" | "month" | "quarter" | "custom";
const WHENS: readonly (readonly [When, string])[] = [["all", "All time"], ["month", "Last month"], ["quarter", "Last 3 months"], ["custom", "Custom"]];
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
const START_REFUSED = `Only the Connect app on ${THIS_MAC} can start learning from past work.`;

/** Money said for a person: under a cent is said as such, and no price is no guess. */
export const roughCost = (cents: number | null): string =>
  cents === null ? "cost not known" : cents < 1 ? "under $0.01" : `$${(cents / 100).toFixed(2)}`;
/* About three quarters of a word per token, said to two figures: size a person can picture. */
const words = (tokens: number): string => {
  const said = Number((tokens * 0.75).toPrecision(2));
  return tokens === 0 ? "no words" : `about ${count(Math.max(1, said), "word")}`;
};
const dayOf = (iso: string): string => {
  const at = Date.parse(iso);
  return new Date(at).getFullYear() === new Date().getFullYear() ? dayName(at) : new Date(at).toLocaleDateString("en-GB", { month: "short", year: "numeric" });
};
const spanOf = (from: string, to: string): string => dayOf(from) === dayOf(to) ? dayOf(to) : `${dayOf(from)} to ${dayOf(to)}`;
/* From the start of that day, so the choice stays the same all day and asks Connect once. */
const monthsBack = (months: number): string => { const at = new Date(); at.setHours(0, 0, 0, 0); at.setMonth(at.getMonth() - months); return at.toISOString(); };
const dateAt = (day: string, end: boolean): string | null => {
  const [year, month, date] = day.split("-").map(Number);
  if (!year || !month || !date) return null;
  return new Date(year, month - 1, date, end ? 23 : 0, end ? 59 : 0, end ? 59 : 0, end ? 999 : 0).toISOString();
};

/* What is left of all found: "6 of 22 sessions left" while partly read, else the whole count. */
const leftSaid = (left: number, read: number, one: string): string => left && read ? `${left} of ${count(left + read, one)} left` : count(left + read, one);

/* Sessions and files hold what is still waiting; read ones are counted apart and never priced again. */
interface Project { readonly key: string; readonly label: string; readonly gone: boolean; readonly agents: string[]; sessions: number; files: number; readSessions: number; readFiles: number; from: string; to: string; cents: number | null }
/* One row per project, newest first as Connect lists them; the null project is the notes that hold everywhere. */
const projectsOf = (groups: readonly MemoryBackfillGroupV1[], off: ReadonlySet<string>): Project[] => {
  const rows = new Map<string, Project>();
  for (const group of groups) {
    if (off.has(group.agentId)) continue;
    const key = group.project ?? "";
    const row = rows.get(key) ?? { key, label: group.projectLabel ?? "Everywhere", gone: group.folderGone, agents: [], sessions: 0, files: 0, readSessions: 0, readFiles: 0, from: group.from, to: group.to, cents: 0 };
    if (!row.agents.includes(group.agentLabel)) row.agents.push(group.agentLabel);
    row.sessions += group.sessions;
    row.files += group.files;
    row.readSessions += group.readSessions;
    row.readFiles += group.readFiles;
    if (group.from < row.from) row.from = group.from;
    if (group.to > row.to) row.to = group.to;
    row.cents = row.cents === null || group.estimatedCents === null ? null : row.cents + group.estimatedCents;
    rows.set(key, row);
  }
  return [...rows.values()];
};
const waiting = (row: Project): boolean => row.sessions + row.files > 0;

/**
 * Learning from past work, in one sheet: Connect looks for old sessions on this Mac, then lists
 * them by project with counts, dates and a rough cost. Nothing is picked until the owner picks it,
 * and the totals under the list are Connect's own for exactly those choices.
 */
export function BrainBackfill({ control, modelName, limitCents, onStarted, onClose }: { control: MemoryControl; modelName: string | undefined; limitCents: number | null; onStarted: () => void; onClose: () => void }) {
  const [past, setPast] = useState<MemoryBackfillV1>();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [when, setWhen] = useState<When>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [totals, setTotals] = useState<MemoryBackfillTotalsV1>();
  const [failed, setFailed] = useState<string>();
  const [starting, setStarting] = useState(false);

  /* Every open looks again, so sessions since the last look are listed; Connect says no while a look is under way, and the sheet waits for that one. */
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const look = () => control.read().then((read) => {
      if (!live) return;
      setPast(read.backfill);
      if (read.backfill.state === "scanning") timer = window.setTimeout(look, 1_000);
    }, (error: unknown) => { if (live) setFailed(said(error)); });
    void control.read().then(async (read) => {
      if (read.backfill.state === "none" || read.backfill.state === "ready" || read.backfill.state === "done") await control.change({ op: "backfill_scan" }).catch(() => undefined);
      return look();
    }, (error: unknown) => { if (live) setFailed(said(error)); });
    return () => { live = false; window.clearTimeout(timer); };
  }, [control]);

  const agents = useMemo(() => [...new Map((past?.groups ?? []).map((group) => [group.agentId, group.agentLabel])).entries()], [past]);
  const rows = useMemo(() => projectsOf(past?.groups ?? [], off), [past, off]);
  const range: { from: string | null; to: string | null } | undefined = when === "all" ? { from: null, to: null } : when === "month" ? { from: monthsBack(1), to: null } : when === "quarter" ? { from: monthsBack(3), to: null }
    : (() => { const start = from ? dateAt(from, false) : null, end = to ? dateAt(to, true) : null; return start !== null && end !== null && start > end ? undefined : { from: start, to: end }; })();
  const chosen = rows.filter((row) => picked.has(row.key) && waiting(row));
  const choices: MemoryBackfillChoicesV1 | undefined = range && chosen.length > 0
    ? { projects: chosen.map((row) => row.key || null), agents: agents.map(([agentId]) => agentId).filter((agentId) => !off.has(agentId)), ...range } : undefined;
  const asked = choices === undefined ? "" : JSON.stringify(choices);
  const latest = useRef(choices);
  latest.current = choices;

  /* The totals are Connect's for exactly these choices, asked a moment after the last change. */
  useEffect(() => {
    setTotals(undefined);
    const wanted = latest.current;
    if (wanted === undefined) return;
    const timer = window.setTimeout(() => {
      control.read({ backfill: wanted }).then((read) => setTotals(read.backfill.selected ?? undefined), (error: unknown) => setFailed(said(error)));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [asked, control]);

  const start = () => {
    if (choices === undefined) return;
    setStarting(true);
    setFailed(undefined);
    control.change({ op: "backfill_start", ...choices }).then(onStarted, (error: unknown) => {
      setStarting(false);
      setFailed(error instanceof ControlTransportFailure && error.code === "connect_window_required" ? START_REFUSED : said(error));
    });
  };
  const toggle = (key: string, on: boolean) => setPicked((was) => { const next = new Set(was); if (on) next.add(key); else next.delete(key); return next; });
  const agentsSaid = off.size === 0 ? "All agents" : agents.length - off.size === 1 ? agents.find(([agentId]) => !off.has(agentId))?.[1] ?? "No agent" : `${agents.length - off.size} agents`;
  const whenSaid = WHENS.find(([value]) => value === when)![1];
  const model = modelName ?? past?.priceModel ?? undefined;
  const sent = `The text of the chosen sessions goes to ${model ? `${model}, the model Brain uses` : "the model Brain uses"}, and it all counts toward Brain's daily spend${limitCents === null ? "" : ` of $${(limitCents / 100).toFixed(2)}`}, so a big choice can take a few days.`;
  const marked = past?.skipped.marked ?? 0;
  const scanning = past === undefined || past.state === "scanning";
  const busy = past?.state === "running" || past?.state === "paused";

  return createPortal(
    <Sheet label="Learn from past work" onClose={onClose}>
      <div className="panel acct-sheet brain-sheet brain-past">
        <div className="body-top"><h3>Learn from past work</h3></div>
        <div className="scroll">
          {scanning ? <p className="line" role="status">Looking at past work on {THIS_MAC}. Nothing leaves it yet.</p>
            : busy ? <p className="line" role="status">Brain is learning from past work now. Stop it on the Brain page to choose again.</p>
              : past.groups.length === 0 ? <p className="line" role="status">Brain found no past work on {THIS_MAC}{marked ? ` it may read. ${count(marked, "session was", "sessions were")} marked private.` : "."}</p>
                : <>
                  <p className="line">Choose the projects Brain should learn from. Nothing is sent until you start.</p>
                  <div className="hunt">
                    <Menu>
                      <MenuTrigger asChild><button type="button" className="add" title="Agents">{ICONS.filter}{agentsSaid}</button></MenuTrigger>
                      <MenuContent align="start">
                        {agents.map(([agentId, label]) => (
                          <MenuCheckboxItem key={agentId} checked={!off.has(agentId)} onSelect={(event) => event.preventDefault()}
                            onCheckedChange={(on) => setOff((was) => { const next = new Set(was); if (on === true) next.delete(agentId); else next.add(agentId); return next; })}>{label}</MenuCheckboxItem>
                        ))}
                      </MenuContent>
                    </Menu>
                    <Menu>
                      <MenuTrigger asChild><button type="button" className="add" title="When">{ICONS.calendar}{whenSaid}</button></MenuTrigger>
                      <MenuContent align="start">
                        <MenuRadioGroup value={when} onValueChange={(value) => setWhen(WHENS.find(([each]) => each === value)?.[0] ?? "all")}>
                          {WHENS.map(([value, label]) => <MenuRadioItem key={value} value={value}>{label}</MenuRadioItem>)}
                        </MenuRadioGroup>
                      </MenuContent>
                    </Menu>
                  </div>
                  {when === "custom" ? <div className="hunt days"><input type="date" aria-label="From" value={from} onChange={(event) => setFrom(event.target.value)} /><span className="days-to">to</span><input type="date" aria-label="To" value={to} onChange={(event) => setTo(event.target.value)} /></div> : null}
                  <ul className="list brain-projects">
                    {rows.map((row) => {
                      const open = waiting(row), anySessions = row.sessions + row.readSessions > 0;
                      return (
                        <li key={row.key} className={open ? undefined : "learned"}>
                          <label>
                            <Checkbox checked={open && picked.has(row.key)} disabled={!open} onCheckedChange={(on) => toggle(row.key, on === true)} aria-label={row.label} />
                            <span className="brain-project">{row.label}{row.gone ? <small className="brain-gone">folder no longer here</small> : null}<small>{listed(row.agents)}{anySessions && row.files + row.readFiles ? <> · <span>{leftSaid(row.files, row.readFiles, "notes file")}</span></> : null}</small></span>
                            <span className="num brain-n">{anySessions ? leftSaid(row.sessions, row.readSessions, "session") : leftSaid(row.files, row.readFiles, "notes file")}</span>
                            <span className="num brain-when">{spanOf(row.from, row.to)}</span>
                            <span className="num brain-cost">{open ? roughCost(row.cents) : "already learned"}</span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </>}
        </div>
        <div className="acct-foot brain-past-foot">
          {!scanning && !busy && past.groups.length > 0 ? <>
            <p className="brain-total num" role="status">{choices === undefined ? range === undefined ? "Choose a start day before the end day." : rows.some(waiting) ? "Nothing chosen yet." : "Brain already learned from all of this."
              : totals === undefined ? "Counting." : [count(totals.sessions, "session"), totals.files ? count(totals.files, "notes file") : "", words(totals.tokens), totals.estimatedCents === null || totals.estimatedCents < 1 ? roughCost(totals.estimatedCents) : `about ${roughCost(totals.estimatedCents)}`].filter(Boolean).join(" · ")}</p>
            <p className="line">{sent}{marked ? ` ${count(marked, "session")} marked private ${marked === 1 ? "is" : "are"} left out.` : ""}</p>
          </> : null}
          {failed ? <p className="line brain-refused" role="alert">{failed}</p> : null}
          <div className="note-acts">
            <button type="button" className="btn" onClick={onClose}>{scanning || busy || !past.groups.length ? "Close" : "Not now"}</button>
            {!scanning && !busy && past.groups.length > 0 ? <button type="button" className="btn main" disabled={choices === undefined || totals === undefined || totals.sessions + totals.files === 0 || starting} onClick={start}>Learn from these</button> : null}
          </div>
        </div>
      </div>
    </Sheet>,
    document.body,
  );
}
