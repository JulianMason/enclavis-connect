import { useEffect, useState } from "react";
import { toast } from "sonner";

import type { EventHookChangeV1, EventHookNameV1, EventHooksReadV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { BuiltToolControl } from "./BuiltTools";
import { CopyName, WarnNote } from "./Note";
import { Sheet } from "./Sheet";
import { Switch } from "./Switch";

type Hook = EventHooksReadV1["hooks"][number];
type Control = Pick<BuiltToolControl, "events" | "changeEvents">;

const NAMES: Record<EventHookNameV1, string> = {
  "approval.waiting": "An approval waits for you",
  "run.finished": "A run finished",
  "run.failed": "A run failed",
  "schedule.paused": "A schedule paused",
  "needs.attention": "Something needs you",
};
const ALL = Object.keys(NAMES) as EventHookNameV1[];
const STATE: Record<Hook["deliveries"][number]["status"], string> = { waiting: "Waiting", delivered: "Delivered", failed: "Failed" };
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
const moment = (iso: string): string => new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", second: "2-digit" }).format(new Date(iso));
const where = (address: string): string => { try { const url = new URL(address); return `${url.host}${url.pathname === "/" ? "" : url.pathname}`; } catch { return address; } };

/** A new secret, shown once. Connect keeps it in the Keychain and never shows it again. */
function Secret({ secret, onClose }: { secret: string; onClose: () => void }) {
  return (
    <div className="sched-form" role="status">
      <p className="k-said">Check each message with this secret, the Standard Webhooks way. It shows only now.</p>
      <div className="sched-line"><span className="k-name">Secret</span><CopyName name={secret} label="Copy secret" /></div>
      <div className="note-acts"><button type="button" className="pill" onClick={onClose}>Done</button></div>
    </div>
  );
}

function Address({ hook, control, onChanged }: { hook: Hook; control: Control; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [log, setLog] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const act = async (op: EventHookChangeV1["op"], done: string) => {
    setBusy(true);
    setRefused(null);
    try { const changed = await control.changeEvents({ op, hookId: hook.hookId }); if (changed.secret) setSecret(changed.secret); toast(done); onChanged(); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  const failing = hook.deliveries.find((item) => item.status !== "delivered");
  return (
    <li className="sched">
      <div className="k"><span className="k-name">{where(hook.address)}</span><span className={`state${hook.status === "on" ? failing?.status === "failed" ? " warn" : "" : " idle"}`}>{hook.status === "on" ? "On" : "Paused"}</span></div>
      <p className="k-said">{hook.events.length === ALL.length ? "Every event." : `${hook.events.map((name) => NAMES[name]).join(". ")}.`}</p>
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      <div className="note-acts">
        {hook.status === "on" ? <button type="button" className="pill" disabled={busy} onClick={() => void act("pause", "Events to this address are paused")}>Pause</button>
          : <button type="button" className="cta" disabled={busy} onClick={() => void act("resume", "Events to this address are on")}>Turn on</button>}
        <button type="button" className="pill" disabled={busy} onClick={() => void act("new_secret", "This address has a new secret")}>New secret</button>
        <button type="button" className="pill" disabled={busy} onClick={() => void act("remove", "The address is removed")}>Remove</button>
        {hook.deliveries.length > 0 ? <button type="button" className="a-more" aria-expanded={log} onClick={() => setLog(!log)}>{log ? "Hide delivery log" : "Delivery log"}</button> : null}
      </div>
      {secret ? <Secret secret={secret} onClose={() => setSecret(null)} /> : null}
      {log ? (
        <ul className="sched-runs">
          {hook.deliveries.map((item, at) => (
            <li key={at} className="sched-run">
              <span className="sched-said">{item.title} · {moment(item.createdAt)} · <span className={item.status === "failed" ? "bad" : undefined}>{STATE[item.status]}</span>{item.attempts > 1 ? ` · ${item.attempts} tries` : ""}</span>
              {item.error || item.nextTryAt ? <span className="k-said">{[item.error ?? "", item.nextTryAt ? `Next try ${moment(item.nextTryAt)}.` : ""].filter(Boolean).join(" ")}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function Add({ control, onAdded, onCancel }: { control: Control; onAdded: (secret?: string) => void; onCancel: () => void }) {
  const [address, setAddress] = useState("");
  const [events, setEvents] = useState<readonly EventHookNameV1[]>(ALL);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const add = async () => {
    setBusy(true);
    setRefused(null);
    try { const changed = await control.changeEvents({ op: "add", address, events }); toast("The address receives events now"); onAdded(changed.secret); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <div className="sched-form">
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      <div className="field">
        <label htmlFor="event-address">Address</label>
        <input id="event-address" value={address} placeholder="https://example.com/hooks" onChange={(event) => setAddress(event.target.value)} spellCheck={false} autoComplete="off" />
      </div>
      {ALL.map((name) => (
        <div key={name} className="sched-line">
          <Switch id={`event-${name}`} checked={events.includes(name)} onCheckedChange={(on) => setEvents(on ? ALL.filter((item) => item === name || events.includes(item)) : events.filter((item) => item !== name))} />
          <label className="k-said" htmlFor={`event-${name}`}>{NAMES[name]}</label>
        </div>
      ))}
      <div className="note-acts">
        <button type="button" className="cta" disabled={busy || address.trim() === "" || events.length === 0} onClick={() => void add()}>{busy ? "Working" : "Add"}</button>
        <button type="button" className="pill" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** Addresses that receive a signed message when something happens, each with Pause, Remove and its delivery log. */
export function EventHooks({ control, onClose }: { control: Control; onClose: () => void }) {
  const [read, setRead] = useState<EventHooksReadV1 | null>(null);
  const [lost, setLost] = useState(false);
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    const load = () => control.events().then((next) => { if (live) { setRead(next); setLost(false); } }, () => { if (live) setLost(true); });
    void load();
    const timer = window.setInterval(() => void load(), 3000);
    return () => { live = false; window.clearInterval(timer); };
  }, [control, tick]);
  const changed = () => setTick((value) => value + 1);
  const hooks = read?.hooks ?? [];
  return (
    <Sheet label="Send events" onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>Send events</h3></div>
        <div className="scroll">
          <p className="k-said">Connect sends a signed message to each address when something happens. It names the harness and the tool, never what was asked or any secret.</p>
          {lost ? <WarnNote role="status">Connect is not answering. What you see may be out of date.</WarnNote> : null}
          {secret ? <Secret secret={secret} onClose={() => setSecret(null)} /> : null}
          {hooks.length > 0 ? <ul className="sched-rows">{hooks.map((hook) => <Address key={hook.hookId} hook={hook} control={control} onChanged={changed} />)}</ul>
            : read && !adding ? <p className="a-none">No address yet.</p> : null}
          {adding ? <Add control={control} onAdded={(made) => { setAdding(false); if (made) setSecret(made); changed(); }} onCancel={() => setAdding(false)} />
            : <div className="note-acts"><button type="button" className="pill" onClick={() => setAdding(true)}>Add an address</button></div>}
        </div>
      </div>
    </Sheet>
  );
}
