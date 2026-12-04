import { type MouseEvent, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import type { MemoryChangeV1, MemoryItemV1, MemoryReadV1 } from "../../../../packages/connect/src/contracts/memory-types";
import { clock, count, dayName, listed } from "../data/say";
import { BrainSettings } from "./BrainSettings";
import { ICONS } from "./icons";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./Menu";
import { WarnNote } from "./Note";

/** Reads what Brain knows, with search when given, and makes one change. A refusal throws with Connect's reason and code. */
export interface MemoryControl {
  read(search?: string): Promise<MemoryReadV1>;
  change(change: MemoryChangeV1): Promise<void>;
}
type View = "timeline" | "topics" | "agents";
const VIEWS: readonly (readonly [View, string])[] = [["timeline", "Timeline"], ["topics", "Topics"], ["agents", "Agents"]];
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";

const HOUR = 3_600_000;
const ago = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (now - at < 24 * HOUR) return `${count(Math.floor((now - at) / HOUR), "hour")} ago`;
  const days = Math.floor((now - at) / (24 * HOUR));
  return days < 7 ? `${count(days, "day")} ago` : dayName(at);
};
/* A day said the way a person says it: Today, Yesterday, then the weekday and date. */
const dayTitle = (day: string): string => {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  const at = new Date(year, month - 1, date);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const back = Math.round((today.getTime() - at.getTime()) / (24 * HOUR));
  if (back === 0) return "Today";
  if (back === 1) return "Yesterday";
  const said = at.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
  return year === today.getFullYear() ? said : `${said} ${year}`;
};
const agentsOf = (item: MemoryItemV1): string => listed(item.agents.map((agent) => agent.label)) || "Brain";
/* One name fits the narrow column; the opened row lists them all. */
const firstAgent = (item: MemoryItemV1): string => item.agents.length > 1 ? `${item.agents[0]!.label} +${item.agents.length - 1}` : agentsOf(item);
/* Under a day heading the day is said already, so the row tells the time, in the owner's own clock. */
const timeOf = (iso: string): string => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
const topicOf = (item: MemoryItemV1): string => item.topic || "Other";

/* Timeline keeps Connect's newest first order; topics and agents put the biggest group first. An item taught by two agents shows under each. */
const groupsOf = (items: readonly MemoryItemV1[], view: View): (readonly [string, MemoryItemV1[]])[] => {
  const groups = new Map<string, MemoryItemV1[]>();
  for (const item of items) {
    const keys = view === "timeline" ? [dayTitle(item.day)] : view === "topics" ? [topicOf(item)] : item.agents.length ? item.agents.map((agent) => agent.label) : ["Brain"];
    for (const key of keys) groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const list = [...groups];
  return view === "timeline" ? list : list.sort(([a, one], [b, two]) => two.length - one.length || a.localeCompare(b));
};

/**
 * What Brain learned from your agents' work, by day, topic or agent, and a
 * Forget on each line. Forget acts at once; the settings hold each agent's
 * mode, the daily spend limit and Forget everything.
 */
export function Brain({ control }: { control?: MemoryControl }) {
  const [all, setAll] = useState<MemoryReadV1>();
  const [found, setFound] = useState<MemoryReadV1>();
  const [view, setView] = useState<View>("timeline");
  const [text, setText] = useState("");
  const [seek, setSeek] = useState("");
  const [gone, setGone] = useState<ReadonlySet<number>>(new Set());
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());

  useEffect(() => {
    const timer = window.setTimeout(() => setSeek(text.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [text]);
  const reread = useCallback(() => {
    if (!control) return;
    void control.read().then(setAll, (error: unknown) => toast(said(error)));
    if (seek) void control.read(seek).then(setFound, (error: unknown) => toast(said(error)));
  }, [control, seek]);
  useEffect(() => {
    setFound(undefined);
    reread();
    const timer = window.setInterval(reread, 10_000);
    return () => window.clearInterval(timer);
  }, [reread]);

  if (control === undefined) return <div className="panel" key="brain"><div className="body-top"><h3>Brain</h3></div><p className="a-none">Brain shows when Connect is running.</p></div>;
  if (all === undefined) return <div className="panel" key="brain"><div className="body-top"><h3>Brain</h3></div><p className="a-none" role="status">Reading Brain.</p></div>;

  const change = (next: MemoryChangeV1) => control.change(next).finally(reread);
  const forget = (item: MemoryItemV1, event: MouseEvent<HTMLButtonElement>) => {
    /* The row leaves at once, so focus moves to the next Forget rather than to nowhere. */
    const row = event.currentTarget.closest("li");
    const next = (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector<HTMLButtonElement>(".pill");
    setGone((was) => new Set(was).add(item.id));
    requestAnimationFrame(() => next?.focus());
    change({ op: "forget", itemId: item.id }).then(() => toast("Forgotten."), (error: unknown) => {
      setGone((was) => { const left = new Set(was); left.delete(item.id); return left; });
      toast(said(error));
    });
  };

  /* A click anywhere on the row, or Enter on its fact, opens the fact in full; a click while selecting text leaves it be. */
  const toggle = (item: MemoryItemV1, event: MouseEvent<HTMLLIElement>) => {
    if (event.target instanceof Element && event.target.closest(".pill") || window.getSelection()?.toString()) return;
    setOpened((was) => { const next = new Set(was); if (!next.delete(item.id)) next.add(item.id); return next; });
  };

  const now = Date.now();
  const shown = (seek ? found?.items ?? [] : all.items).filter((item) => !gone.has(item.id));
  const known = all.items.filter((item) => !gone.has(item.id)).length;
  const { limitCents, spentTodayCents } = all.spend;
  const full = limitCents !== null && spentTodayCents >= limitCents;
  const { problem, pausedUntil } = all.learning;
  const paused = pausedUntil ? `Brain paused learning and starts again at ${clock(Date.parse(pausedUntil))}.` : undefined;
  const label = VIEWS.find(([value]) => value === view)![1];

  return (
    <div className="panel brain" key="brain">
      <div className="body-top"><h3 tabIndex={-1}>Brain</h3></div>
      <p className="line brain-says">
        Brain knows {count(known, "thing")} · <span className="num">{dollars(spentTodayCents)} of {limitCents === null ? "no limit" : dollars(limitCents)}</span> spent today{full ? ", so learning waits for tomorrow" : ""}
      </p>
      {problem || paused ? <WarnNote role="status">{[problem, paused].filter(Boolean).join(" ")}</WarnNote> : null}
      <div className="hunt">
        <input type="search" value={text} maxLength={200} placeholder="Search Brain" aria-label="Search what Brain knows" spellCheck={false} autoComplete="off" onChange={(event) => setText(event.target.value)} />
        <Menu>
          <MenuTrigger asChild><button type="button" className="add group-by" title="Show by">{ICONS.filter}{label}</button></MenuTrigger>
          <MenuContent align="start">
            <MenuRadioGroup value={view} onValueChange={(value) => setView(VIEWS.find(([each]) => each === value)?.[0] ?? "timeline")}>
              {VIEWS.map(([value, name]) => <MenuRadioItem key={value} value={value}>{name}</MenuRadioItem>)}
            </MenuRadioGroup>
          </MenuContent>
        </Menu>
        <button type="button" className="dot" aria-label="Brain settings" title="Brain settings" onClick={() => setOpen(true)}>{ICONS.gear}</button>
      </div>
      <div className="scroll">
        {known === 0 && !seek ? <p className="a-none" role="status">Brain learns from your agents' work. To keep a session private, put [private] or [no memory] in the prompt, or run <span className="brain-cmd">enclavis-connect run --memory private</span>.</p>
          : seek && found === undefined ? <p className="a-none" role="status">Searching.</p>
            : shown.length === 0 ? <p className="a-none" role="status">Nothing Brain knows matches “{seek}”.</p>
              : groupsOf(shown, view).map(([title, items]) => (
                <section key={title} className="brain-group">
                  <h2>{title}</h2>
                  <ul className="list brain-list">
                    {items.map((item) => {
                      const whole = opened.has(item.id);
                      const by = view === "agents" ? topicOf(item) : whole ? agentsOf(item) : firstAgent(item);
                      return (
                        <li key={item.id} className={whole ? "open" : undefined} onClick={(event) => toggle(item, event)}>
                          <button type="button" className="brain-fact" aria-expanded={whole}>{item.text}</button>
                          <span className="brain-by">{by}</span>
                          <span className="brain-at num" title={new Date(item.happenedAt).toLocaleString()}>{view === "timeline" ? timeOf(item.happenedAt) : ago(item.happenedAt, now)}</span>
                          <button type="button" className="pill" aria-label={`Forget: ${item.text}`} onClick={(event) => forget(item, event)}>Forget</button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
      </div>
      {open ? <BrainSettings read={all} change={change} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}
