import { useId, useState, type ReactNode } from "react";
import { toast } from "sonner";

import type { BuiltToolFilesV1, BuiltToolsReadV1, ScheduleChangedV1, ScheduleChangeV1, ScheduleDayV1, ScheduleRunV1, ScheduleTimetableV1, ToolEventsV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { actionWords, toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import { CopyName, WarnNote } from "./Note";
import { PublicWebhook, type PublicSetup, type PublicUnavailable } from "./PublicWebhook";
import { plural } from "./RoomWakeRows";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Sheet } from "./Sheet";
import { Switch } from "./Switch";
import { openTrust } from "./Trust";
import type { TrustChangeV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { THIS_MAC } from "../data/platform";

type Schedule = BuiltToolsReadV1["schedules"][number];
type Harness = BuiltToolsReadV1["harnesses"][number];
type Change = (change: ScheduleChangeV1) => Promise<ScheduleChangedV1>;
type Actions = BuiltToolFilesV1["actions"];
type Trusts = (change: TrustChangeV1) => Promise<void>;

const DAYS: readonly ScheduleDayV1[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export const STATUS: Record<Schedule["status"], string> = { proposed: "Waits for you", live: "On", paused: "Paused", declined: "Declined", removed: "Removed" };
const RESULT: Record<ScheduleRunV1["result"], string> = { running: "Running", waiting: "Waits for your answer", succeeded: "Done", failed: "Failed", denied: "Did not run", expired: "Did not run", skipped: "Skipped", stopped: "Stopped" };
const OUTCOME: Record<NonNullable<ScheduleRunV1["outcome"]>, string> = { quiet: "Quiet", waking: "Waking", woke: "Woke" };
// Unknown effects use the existing failed result. Older histories predate the explicit wording.
const runLabel = (run: ScheduleRunV1): string => {
  if (run.result === "failed" && /^(Outcome unknown\.|The run stopped after it may have sent|Connect stopped while the harness was waking|Connect could not find the saved invocation)/.test(run.reason ?? "")) return "Outcome unknown";
  if (run.result === "running" && run.reason?.startsWith("Stop requested")) return "Stopping";
  return run.outcome ? OUTCOME[run.outcome] : RESULT[run.result];
};
const DONE: Record<ScheduleChangeV1["op"], string> = { create: "is on", make_live: "is on", resume: "is on", edit: "is saved", pause: "is paused", decline: "is declined", remove: "is removed", run_now: "runs now", stop: "is stopping", new_secret: "has a new secret", public: "is saved" };
/* A trigger that waits for the owner cannot be public yet. */
const WAITING: NonNullable<PublicUnavailable> = { said: "Turn the trigger on first.", signIn: false };
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";

/* Times read the way this Mac shows them, in its own locale. */
/* Hours as the Mac shows them for the locale: 08:05 in Britain, 8:05 AM in the United States. */
const hour = new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).formatToParts(new Date(2024, 0, 1, 8)).find((part) => part.type === "hour")?.value.length === 2 ? "2-digit" : "numeric";
const moment = (iso: string): string => new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", hour, minute: "2-digit" }).format(new Date(iso));
const clock = (at: string): string => { const [hours, minutes] = at.split(":").map(Number); return new Intl.DateTimeFormat(undefined, { hour, minute: "2-digit" }).format(new Date(2024, 0, 1, hours, minutes)); };
const dayName = (day: ScheduleDayV1): string => new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(new Date(2024, 0, 1 + DAYS.indexOf(day)));
const listed = (items: readonly string[]): string => new Intl.ListFormat(undefined, { type: "conjunction" }).format(items);
/* "1 second", "2 minutes 5 seconds", "3 hours 10 minutes": the larger unit, then the rest when there is any. */
const span = (ms: number): string => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const [big, small, unit, rest] = seconds < 60 ? [seconds, 0, "second", ""] : seconds < 3_600 ? [Math.floor(seconds / 60), seconds % 60, "minute", "second"] : [Math.floor(seconds / 3_600), Math.floor(seconds % 3_600 / 60), "hour", "minute"];
  return small === 0 ? plural(big, unit) : `${plural(big, unit)} ${plural(small, rest)}`;
};
/* Only a run that happened took time or ran late: one nobody answered, that was skipped or denied never ran. */
const RAN: ReadonlySet<ScheduleRunV1["result"]> = new Set(["succeeded", "failed", "stopped"]);

type Field = { key: string; label: string; kind: "text" | "number" | "switch" | "choice"; options?: readonly string[]; required: boolean };
type Property = { type?: unknown; enum?: unknown; title?: unknown };
const propertiesOf = (schema?: string): { properties: Record<string, Property>; required: unknown[] } | undefined => {
  try { const parsed = JSON.parse(schema ?? "{}") as { properties?: Record<string, Property>; required?: unknown }; return { properties: parsed.properties ?? {}, required: Array.isArray(parsed.required) ? parsed.required : [] }; } catch { return undefined; }
};
const titleOf = (key: string, field?: Property): string => typeof field?.title === "string" && field.title.length > 0 ? field.title : toolWords(key);
/* The fields of a tool's input as a form: text, a number, yes or no, or one of a list. Undefined when the input needs more, such as a nested object or a list. */
const formOf = (schema?: string): readonly Field[] | undefined => {
  const parsed = propertiesOf(schema);
  if (parsed === undefined) return undefined;
  const fields: Field[] = [];
  for (const [key, field] of Object.entries(parsed.properties)) {
    const options = Array.isArray(field.enum) && field.enum.every((item) => typeof item === "string") ? field.enum as string[] : undefined;
    const kind = options ? "choice" : field.type === "string" ? "text" : field.type === "number" || field.type === "integer" ? "number" : field.type === "boolean" ? "switch" : undefined;
    if (kind === undefined) return undefined;
    fields.push({ key, label: titleOf(key, field), kind, required: parsed.required.includes(key), ...(options ? { options } : {}) });
  }
  return fields;
};
/** A saved input as label and value: "Mode: sendthrow. Title: stf." */
export const inputWords = (input: Readonly<Record<string, unknown>>, schema?: string): string => {
  const properties = propertiesOf(schema)?.properties ?? {};
  return Object.entries(input).map(([key, value]) => `${titleOf(key, properties[key])}: ${typeof value === "string" ? value : typeof value === "boolean" ? value ? "Yes" : "No" : JSON.stringify(value)}${typeof value === "string" && /[.!?]$/.test(value) ? "" : "."}`).join(" ");
};

/* An event in words: Connect's own by what happened, a tool's by the tool and its event. */
const CONNECT_WORDS: Readonly<Record<string, string>> = { "connect.run.finished": "a built tool run finishes", "connect.run.failed": "a built tool run fails", "connect.approval.waiting": "a call waits for your answer", "connect.data.changed": "a built tool's data changes" };
export const eventWords = (name: string): string => { const dot = name.indexOf("."); return CONNECT_WORDS[name] ?? `${toolWords(name.slice(0, dot))} sends ${name.slice(dot + 1).split(/[._]/).join(" ")}`; };
const trigger = (when: ScheduleTimetableV1): boolean => when.kind === "webhook" || when.kind === "event";

export const whenWords = (schedule: Pick<Schedule, "when" | "whenText">): string => {
  const when = schedule.when;
  if (when.kind === "webhook") return "When called";
  if (when.kind === "event") return `When ${eventWords(when.event)}`;
  if (when.kind === "cron") return schedule.whenText ?? "On its own timetable";
  if (when.kind === "every") return when.minutes % 60 === 0 ? when.minutes === 60 ? "Every hour" : `Every ${when.minutes / 60} hours` : `Every ${when.minutes} minutes`;
  return when.kind === "daily" ? `Every day at ${clock(when.at)}` : `Every ${listed(when.days.map(dayName))} at ${clock(when.at)}`;
};
export const nextRun = (schedules: readonly Schedule[]): string | undefined => {
  const next = schedules.filter((item) => item.status === "live" && item.nextAt).map((item) => item.nextAt!).sort()[0];
  return next === undefined ? undefined : `Next run ${moment(next)}`;
};

/** One past run: when, how it ended, which version, how long, who started it and why. Only the word for a failure is red. */
export function RunLine({ run, tool, as }: { run: ScheduleRunV1; tool?: string; as?: string }) {
  const ran = RAN.has(run.result);
  const late = ran ? Date.parse(run.startedAt) - Date.parse(run.slotAt) : 0;
  const took = run.finishedAt && ran ? Date.parse(run.finishedAt) - Date.parse(run.startedAt) : undefined;
  const before = [tool ? toolWords(tool) : "", moment(run.startedAt)].filter(Boolean).join(" · ");
  const after = [run.version ? `version ${run.version}` : "", took === undefined ? "" : `took ${span(took)}`, late >= 2_000 ? `ran ${span(late)} late` : ""].filter(Boolean).map((fact) => ` · ${fact}`).join("");
  const why = [as ? `A schedule, as ${as}.` : "", run.reason?.replace(/^Outcome unknown\. /, "")].filter(Boolean).join(" ");
  return (
    <li className="sched-run">
      <span className="sched-said">{before} · <span className={run.result === "failed" ? "bad" : undefined}>{runLabel(run)}</span>{after}</span>
      {why ? <span className="k-said">{why}</span> : null}
    </li>
  );
}

/** For a tool with actions, which one a run calls and that action's input; for one without, the tool's own input. */
export const useAction = (actions: BuiltToolFilesV1["actions"], schema: string, initial?: string): { action?: string; schema: string; pick: ReactNode } => {
  const id = useId();
  const [name, setName] = useState(initial ?? actions?.[0]?.name);
  const chosen = actions?.find((each) => each.name === name);
  const pick = actions === undefined ? null : (
    <div className="field">
      <label htmlFor={id}>Action</label>
      <Select value={name} onValueChange={setName}>
        <SelectTrigger id={id}><SelectValue /></SelectTrigger>
        <SelectContent>{actions.map((each) => <SelectItem key={each.name} value={each.name}>{toolWords(each.name)}</SelectItem>)}</SelectContent>
      </Select>
    </div>
  );
  return { ...(chosen === undefined ? {} : { action: chosen.name }), schema: chosen?.inputSchema ?? schema, pick };
};

/** A tool's input as a form built from its schema, or as JSON when the form cannot show it. A schedule and a trial run share it. */
export function useInputForm(schema?: string, initial?: Readonly<Record<string, unknown>>): { fields: ReactNode; read: () => Record<string, unknown> | string; formed: boolean } {
  const form = formOf(schema);
  const [input, setInput] = useState(initial ? JSON.stringify(initial) : "{}");
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(Object.entries(initial ?? {}).map(([key, value]) => [key, typeof value === "number" ? String(value) : value])));
  const set = (key: string, value: unknown) => setValues({ ...values, [key]: value });
  const read = (): Record<string, unknown> | string => {
    let parsed: unknown;
    if (form) {
      const kept = form.flatMap((field): [string, unknown][] => { const value = values[field.key]; return value === undefined || value === "" ? [] : [[field.key, field.kind === "number" ? Number(value) : value]]; });
      const missing = form.find((field) => field.required && !kept.some(([key]) => key === field.key));
      const notNumber = form.find((field) => field.kind === "number" && kept.some(([key, value]) => key === field.key && !Number.isFinite(value)));
      if (missing || notNumber) return missing ? `Fill in ${missing.label}.` : `Write a number for ${notNumber!.label}.`;
      parsed = Object.fromEntries(kept);
    } else { try { parsed = JSON.parse(input); } catch { parsed = undefined; } }
    return typeof parsed !== "object" || parsed === null || Array.isArray(parsed) ? "Write the input as a JSON object, such as {}." : parsed as Record<string, unknown>;
  };
  const fields = (
    <>
      {form ? form.map((field) => {
        const id = `sched-${field.key}`;
        const label = `${field.label}${field.required ? ", required" : ""}`;
        if (field.kind === "switch") return <div key={field.key} className="sched-line"><Switch id={id} checked={values[field.key] === true} onCheckedChange={(on) => set(field.key, on)} /><label className="k-said" htmlFor={id}>{label}</label></div>;
        return (
          <div key={field.key} className="field">
            <label htmlFor={id}>{label}</label>
            {field.kind === "choice" ? (
              <Select value={typeof values[field.key] === "string" ? values[field.key] as string : ""} onValueChange={(value) => set(field.key, value)}>
                <SelectTrigger id={id}><SelectValue placeholder="Choose one" /></SelectTrigger>
                <SelectContent>{field.options!.map((option) => <SelectItem key={option} value={option}>{option}</SelectItem>)}</SelectContent>
              </Select>
            ) : <input id={id} type={field.kind === "number" ? "number" : "text"} value={typeof values[field.key] === "string" ? values[field.key] as string : ""} onChange={(event) => set(field.key, event.target.value)} spellCheck={false} autoComplete="off" />}
          </div>
        );
      }) : (
        <div className="field">
          <label htmlFor="sched-input">Input, as JSON</label>
          <input id="sched-input" value={input} onChange={(event) => setInput(event.target.value)} spellCheck={false} autoComplete="off" />
          <span className="k-said">This tool takes input the form cannot show, so write it as JSON.</span>
        </div>
      )}
    </>
  );
  return { fields, read, formed: form !== undefined && form.length > 0 };
}

function Timetable({ initial, schema: toolSchema, actions, harnesses, only, events = [], onSave, onCancel }: { initial?: Schedule; schema: string; actions?: Actions; harnesses?: readonly Harness[]; only?: Only; events?: readonly string[]; onSave: (when: ScheduleTimetableV1, input: Record<string, unknown>, action?: string, agentId?: string) => Promise<void>; onCancel: () => void }) {
  const was = initial?.when;
  const [kind, setKind] = useState<ScheduleTimetableV1["kind"]>(was?.kind ?? (only === "webhook" ? "webhook" : "every"));
  const [count, setCount] = useState(was?.kind === "every" ? String(was.minutes % 60 === 0 ? was.minutes / 60 : was.minutes) : "1");
  const [unit, setUnit] = useState(was?.kind === "every" && was.minutes % 60 !== 0 ? "minutes" : "hours");
  const [at, setAt] = useState(was?.kind === "daily" || was?.kind === "weekly" ? was.at : "09:00");
  const [days, setDays] = useState<readonly ScheduleDayV1[]>(was?.kind === "weekly" ? was.days : ["mon"]);
  const [event, setEvent] = useState(was?.kind === "event" ? was.event : events[0] ?? "");
  const { action, schema, pick } = useAction(actions, toolSchema, initial?.action);
  const { fields, read } = useInputForm(schema, initial?.input);
  const [agentId, setAgentId] = useState(harnesses?.[0]?.agentId ?? "");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const save = async () => {
    const parsed = read();
    if (typeof parsed === "string") { setRefused(parsed); return; }
    const when: ScheduleTimetableV1 = kind === "cron" && was?.kind === "cron" ? was : kind === "webhook" ? { kind } : kind === "event" ? { kind, event } : kind === "every" ? { kind, minutes: Number(count) * (unit === "hours" ? 60 : 1) } : kind === "daily" ? { kind, at } : { kind: "weekly", days: DAYS.filter((day) => days.includes(day)), at };
    setBusy(true);
    setRefused(null);
    try { await onSave(when, parsed, action, harnesses ? agentId : undefined); } catch (error) { setRefused(said(error)); } finally { setBusy(false); }
  };
  return (
    <div className="sched-form">
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      {only === "webhook" ? <div className="seg" role="group" aria-label="What starts it">
        {(["webhook", "event"] as const).map((item) => <button key={item} type="button" aria-pressed={kind === item} onClick={() => setKind(item)}>{item === "webhook" ? "When called" : "On an event"}</button>)}
      </div> : <div className="seg" role="group" aria-label="How often">
        {(was?.kind === "cron" ? ["cron", "every", "daily", "weekly", "webhook"] as const : ["every", "daily", "weekly", "webhook"] as const).filter((item) => only === undefined || item !== "webhook").map((item) => (
          <button key={item} type="button" aria-pressed={kind === item} onClick={() => setKind(item)}>{item === "cron" ? "As proposed" : item === "every" ? "Repeat" : item === "daily" ? "Daily" : item === "weekly" ? "Weekly" : "When called"}</button>
        ))}
      </div>}
      {kind === "cron" ? <p className="k-said">{whenWords(initial!)}</p> : null}
      {kind === "webhook" ? <p className="k-said">Programs on {THIS_MAC} start a run with a signed call. Its fields join the input below.</p> : null}
      {kind === "event" ? (
        <div className="sched-line">
          <span className="k-said">When</span>
          {events.length === 0 ? <span className="k-said">No event to choose yet.</span> : (
            <Select value={event} onValueChange={setEvent}>
              <SelectTrigger aria-label="Event"><SelectValue /></SelectTrigger>
              <SelectContent>{events.map((name) => <SelectItem key={name} value={name}>{eventWords(name)}</SelectItem>)}</SelectContent>
            </Select>
          )}
        </div>
      ) : null}
      {kind === "event" ? <p className="k-said">Each run gets the event as event in its input, with the fields below.</p> : null}
      {kind === "every" ? (
        <div className="sched-line">
          <span className="k-said">Every</span>
          <input className="sched-num" type="number" min={1} max={unit === "hours" ? 168 : 10080} aria-label="How many" value={count} onChange={(event) => setCount(event.target.value)} />
          <Select value={unit} onValueChange={setUnit}>
            <SelectTrigger aria-label="Minutes or hours"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="minutes">minutes</SelectItem><SelectItem value="hours">hours</SelectItem></SelectContent>
          </Select>
        </div>
      ) : null}
      {kind === "weekly" ? (
        <div className="seg" role="group" aria-label="Days">
          {DAYS.map((day) => <button key={day} type="button" aria-pressed={days.includes(day)} onClick={() => setDays(days.includes(day) ? days.filter((item) => item !== day) : [...days, day])}>{new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(new Date(2024, 0, 1 + DAYS.indexOf(day)))}</button>)}
        </div>
      ) : null}
      {kind === "daily" || kind === "weekly" ? <div className="sched-line"><span className="k-said">At</span><input className="sched-time" type="time" aria-label="Time" value={at} onChange={(event) => setAt(event.target.value)} /></div> : null}
      {harnesses ? (
        <div className="sched-line">
          <span className="k-said">Runs as</span>
          {harnesses.length === 0 ? <span className="k-said">Attach a harness first.</span> : (
            <Select value={agentId} onValueChange={setAgentId}>
              <SelectTrigger aria-label="Runs as"><SelectValue /></SelectTrigger>
              <SelectContent>{harnesses.map((harness) => <SelectItem key={harness.agentId} value={harness.agentId}>{harness.label}</SelectItem>)}</SelectContent>
            </Select>
          )}
        </div>
      ) : null}
      {pick}
      {fields}
      <div className="note-acts">
        <button type="button" className="cta" disabled={busy || (harnesses !== undefined && agentId === "") || (kind === "weekly" && days.length === 0) || (kind === "event" && event === "")} onClick={() => void save()}>{busy ? "Working" : initial ? "Save" : "Turn on"}</button>
        <button type="button" className="pill" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** A webhook trigger's address and secret, shown once. Connect keeps the secret in the Keychain and never shows it again. */
function WebhookKey({ changed, onClose }: { changed: ScheduleChangedV1; onClose: () => void }) {
  return (
    <div className="sched-form" role="status">
      <p className="k-said">POST a JSON body here, signed with this secret the Standard Webhooks way. It shows only now.</p>
      <div className="sched-line"><span className="k-name">Address</span><CopyName name={changed.address!} label="Copy address" /></div>
      <div className="sched-line"><span className="k-name">Signing secret</span><CopyName name={changed.secret!} label="Copy secret" /></div>
      <div className="note-acts"><button type="button" className="pill" onClick={onClose}>Done</button></div>
    </div>
  );
}

export function Row({ schedule, schema, actions, events, unavailable, setup, onChange, onTrust, onAdd }: { schedule: Schedule; schema: string; actions?: Actions; events?: readonly string[]; unavailable?: PublicUnavailable; setup?: PublicSetup; onChange: Change; onTrust?: Trusts; onAdd?: { readonly words: string; readonly run: () => void } }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [past, setPast] = useState(false);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState<ScheduleChangedV1 | null>(null);
  const going = schedule.runs.find((run) => run.result === "running" || run.result === "waiting");
  const stopping = going?.reason?.startsWith("Stop requested");
  const act = async (op: ScheduleChangeV1["op"]) => {
    setBusy(true);
    setRefused(null);
    try { const changed = await onChange({ op, scheduleId: schedule.scheduleId, tool: schedule.tool }); if (changed.secret) setKey(changed); toast(op === "stop" ? "Stop requested for this run" : `The ${trigger(schedule.when) ? "trigger" : "schedule"} ${DONE[op]}`); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  const pill = (label: string, op: ScheduleChangeV1["op"]) => <button type="button" className="pill" disabled={busy} onClick={() => void act(op)}>{label}</button>;
  const confirm = schedule.pauseReason?.startsWith("Version") === true;
  return (
    <li className="sched">
      <div className="k"><span className="k-name">{whenWords(schedule)}</span><span className={`state${schedule.status === "proposed" || schedule.pauseReason ? " warn" : schedule.status === "live" ? "" : " idle"}`}>{going ? runLabel(going) : STATUS[schedule.status]}</span></div>
      <p className="k-said">{schedule.action ? `Runs ${actionWords(schedule.tool, schedule.action)} as ` : "Runs as "}{schedule.agentLabel}{schedule.proposerLabel ? `, proposed by ${schedule.proposerLabel}` : ""}.{schedule.status === "live" && schedule.nextAt ? ` Next run ${moment(schedule.nextAt)}.` : ""}{Object.keys(schedule.input).length > 0 ? ` ${inputWords(schedule.input, actions?.find((each) => each.name === schedule.action)?.inputSchema ?? schema)}` : ""}</p>
      {onTrust && schedule.status !== "declined" ? (
        <div className="sched-line">
          <Switch id={`ask-${schedule.scheduleId}`} checked={schedule.asksEachRun} onCheckedChange={(on) => void onTrust({ scope: `schedule:${schedule.scheduleId}`, key: "ask_scheduled_runs", value: on }).then(() => toast(on ? "Each run asks before it changes something" : "Runs go ahead without asking"), (error: unknown) => setRefused(said(error)))} />
          <label className="k-said" htmlFor={`ask-${schedule.scheduleId}`}>Ask before a run changes something</label>
          <button type="button" className="a-more" onClick={() => openTrust()}>Edit permissions</button>
        </div>
      ) : null}
      {schedule.when.kind === "webhook" && schedule.status !== "declined" && !editing ? <PublicWebhook schedule={schedule} {...(schedule.status === "proposed" ? { unavailable: WAITING } : unavailable ? { unavailable } : {})} {...(setup ? { setup } : {})} onChange={onChange} /> : null}
      {schedule.pauseReason ? <WarnNote role="status">{schedule.pauseReason}</WarnNote> : null}
      {stopping ? <p className="k-said" role="status">{going?.reason}</p> : going?.outcome === "waking" ? <p className="k-said" role="status">Stopping {schedule.agentLabel} won’t undo changes it already made.</p> : null}
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      {editing ? <Timetable initial={schedule} schema={schema} actions={actions} {...(trigger(schedule.when) ? { only: "webhook" as const, events: events ?? [] } : {})} onSave={async (when, input, action) => { await onChange({ op: "edit", scheduleId: schedule.scheduleId, tool: schedule.tool, when, input, ...(action ? { action } : {}) }); toast(`The schedule ${DONE.edit}`); setEditing(false); }} onCancel={() => setEditing(false)} /> : (
        <div className="note-acts">
          {schedule.status === "proposed" ? <button type="button" className="cta" disabled={busy} onClick={() => void act("make_live")}>{busy ? "Working" : "Turn on"}</button> : null}
          {schedule.status === "paused" ? <button type="button" className="cta" disabled={busy} onClick={() => void act("resume")}>{busy ? "Working" : confirm ? "Confirm and turn on" : "Turn on"}</button> : null}
          {schedule.status === "live" && !going ? pill("Run now", "run_now") : null}
          {going && !stopping ? pill("Stop", "stop") : null}
          {schedule.status === "live" ? pill("Pause", "pause") : null}
          {schedule.status === "proposed" ? pill("Decline", "decline") : null}
          {schedule.status !== "declined" && !schedule.script ? <button type="button" className="pill" disabled={busy} onClick={() => setEditing(true)}>Edit</button> : null}
          {schedule.when.kind === "webhook" && schedule.status !== "declined" ? pill("New secret", "new_secret") : null}
          {schedule.status !== "proposed" ? pill("Remove", "remove") : null}
          {onAdd ? <button type="button" className="pill" disabled={busy} onClick={onAdd.run}>{onAdd.words}</button> : null}
          {schedule.runs.length > 0 ? <button type="button" className="pill" aria-expanded={past} onClick={() => setPast(!past)}>{past ? "Hide past runs" : "Past runs"}</button> : null}
        </div>
      )}
      {key ? <WebhookKey changed={key} onClose={() => setKey(null)} /> : null}
      {past ? <ul className="sched-runs">{schedule.runs.map((run, at) => <RunLine key={at} run={run} />)}</ul> : null}
    </li>
  );
}

/** The Schedule row of a built tool: when it runs, as which harness, and what happened each time. */
/* Schedules that run on time, or triggers a call starts. Without a choice the row shows both. */
type Only = "timed" | "webhook";
export function ToolSchedules({ tool, schema, actions, live, schedules, left = 0, harnesses, only, events, eventNames = [], publicUnavailable, publicSetup, onChange, onTrust }: { tool: string; schema: string; actions?: Actions; live: boolean; schedules: readonly Schedule[]; publicUnavailable?: PublicUnavailable; publicSetup?: PublicSetup; /** Schedules of this tool past the newest the read shows. */ left?: number; harnesses: readonly Harness[]; only?: Only; events?: ToolEventsV1; eventNames?: readonly string[]; onChange: Change; onTrust?: Trusts }) {
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState<ScheduleChangedV1 | null>(null);
  const shown = schedules.filter((item) => item.tool === tool && item.status !== "removed" && item.status !== "declined" && (only === undefined || trigger(item.when) === (only === "webhook")));
  const others = eventNames.filter((name) => !name.startsWith(`${tool}.`));
  const title = only === "webhook" ? "Triggers" : "Schedule";
  return (
    <section className="acct-diff sched-list" aria-label={title}>
      {shown.length === 0 && !adding ? <p className="k-said">{only === "webhook" ? (live ? `Programs on ${THIS_MAC} start a run with a signed call.` : "Make the tool live to add a trigger.") : live ? "It runs only when a harness calls it." : "Make the tool live to run it on a schedule."}</p> : null}
      {/* More than one schedule may run a tool: the last row offers another in its own buttons. */}
      <ul className="sched-rows">{shown.map((schedule, at) => <Row key={schedule.scheduleId} schedule={schedule} schema={schema} actions={actions} events={others} {...(publicUnavailable ? { unavailable: publicUnavailable } : {})} {...(publicSetup ? { setup: publicSetup } : {})} onChange={onChange} {...(onTrust ? { onTrust } : {})} {...(live && !adding && at === shown.length - 1 ? { onAdd: { words: only === "webhook" ? "Add another trigger" : "Add another schedule", run: () => setAdding(true) } } : {})} />)}</ul>
      {left > 0 && only !== "webhook" ? <p className="k-said">{`These are the newest. ${plural(left, "older schedule")} ${left === 1 ? "keeps" : "keep"} running as set.`}</p> : null}
      {adding ? <Timetable schema={schema} actions={actions} harnesses={harnesses} {...(only ? { only } : {})} events={others} onSave={async (when, input, action, agentId) => { const changed = await onChange({ op: "create", tool, when, input, ...(action ? { action } : {}), ...(agentId ? { agentId } : {}) }); if (changed.secret) setKey(changed); toast(trigger(when) ? "The trigger is on" : "The schedule is on"); setAdding(false); }} onCancel={() => setAdding(false)} />
        : live && shown.length === 0 ? <div className="note-acts"><button type="button" className="pill" onClick={() => setAdding(true)}>{only === "webhook" ? "Add a trigger" : "Add schedule"}</button></div> : null}
      {key ? <WebhookKey changed={key} onClose={() => setKey(null)} /> : null}
      {only === "webhook" && events ? <ToolEvents tool={tool} events={events} /> : null}
    </section>
  );
}

/* What the tool sends with catalogue.emit, and who listens: other tools' triggers and harness subscriptions. */
function ToolEvents({ tool, events }: { tool: string; events: ToolEventsV1 }) {
  const heard = (selector: string): string => selector === "*" || selector.endsWith(".*") ? "every event" : selector.slice(tool.length + 1).split(/[._]/).join(" ");
  return (
    <>
      <section className="acct-diff sched-list" aria-label="Events it sends">
        <h4>Events it sends</h4>
        {events.sent.length === 0 ? <p className="k-said">None yet. A run sends one with catalogue.emit.</p>
          : <ul className="sched-runs">{events.sent.map((item) => <li key={item.name} className="sched-run"><span className="sched-said">{item.name.slice(tool.length + 1).split(/[._]/).join(" ")}</span><span className="k-said">{plural(item.count, "time")}, last {moment(item.lastAt)}</span></li>)}</ul>}
      </section>
      <section className="acct-diff sched-list" aria-label="Who listens">
        <h4>Who listens</h4>
        {events.listeners.length === 0 ? <p className="k-said">Nobody listens yet.</p>
          : <ul className="sched-runs">{events.listeners.map((item, at) => <li key={at} className="sched-run"><span className="sched-said">{item.label} hears {heard(item.event)}{item.status === "on" || item.status === "live" ? "" : `, ${STATUS[item.status as Schedule["status"]]?.toLowerCase() ?? item.status}`}</span></li>)}</ul>}
      </section>
    </>
  );
}

/** Every scheduled run, newest first, a page at a time. */
export function PastRuns({ runs, onClose }: { runs: BuiltToolsReadV1["pastRuns"]; onClose: () => void }) {
  const [count, setCount] = useState(25);
  return (
    <Sheet label="Past scheduled runs" onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>Past scheduled runs</h3></div>
        <div className="scroll">
          {runs.length === 0 ? <p className="a-none">No scheduled run yet.</p> : <ul className="sched-runs">{runs.slice(0, count).map((run, at) => <RunLine key={at} run={run} tool={run.tool} as={run.agentLabel} />)}</ul>}
          {runs.length > count ? <button type="button" className="a-more" onClick={() => setCount(count + 25)}>Show more</button> : null}
        </div>
      </div>
    </Sheet>
  );
}
