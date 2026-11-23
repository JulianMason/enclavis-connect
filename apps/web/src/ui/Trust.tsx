import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { durationWords, type TrustChangeV1, type TrustReadV1, type TrustSettingV1, type TrustValueV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Switch } from "./Switch";
import { useTouchId } from "./touchId";

/** Reads every trust setting and where each value comes from, and makes one change. A refusal throws with Connect's reason. */
export interface TrustControl {
  read(): Promise<TrustReadV1>;
  change(change: TrustChangeV1): Promise<void>;
  /** Gives one harness only the tools that read, on each of these connections. */
  readOnly(agentId: string, connectionIds: readonly string[]): Promise<void>;
}
/** Opens the Trust page from anywhere: an approval card, a review or schedule sheet, a harness's page. */
export const openTrust = (agentId?: string): void => { window.dispatchEvent(new CustomEvent("connect-trust", { detail: agentId ?? null })); };
type Tab = "home" | "harness" | "connection";
type Choice = { value: TrustValueV1; said: string; mine: boolean; follows?: string };

export const PRESETS: Record<string, string> = { free: "Free", ask_on_changes: "Ask on changes", strict: "Strict" };
const MINUTE = 60_000;
const QUICK: Record<TrustSettingV1["kind"], readonly number[]> = {
  switch: [],
  duration: [2 * MINUTE, 15 * MINUTE, 60 * MINUTE, 9 * 60 * MINUTE, 24 * 60 * MINUTE, 7 * 24 * 60 * MINUTE, 30 * 24 * 60 * MINUTE],
  count: [1, 2, 4, 8, 16],
};
/* Picks for a count that has its own range, and what each count counts. */
const PICKS: Partial<Record<string, readonly number[]>> = { tool_files: [128, 512, 1000, 4096], tool_size: [256, 1024, 4096, 16384], data_size: [64, 256, 1024, 8192], event_size: [16, 64, 128, 256], events_per_run: [10, 100, 500, 1000], event_trigger_runs: [10, 60, 600, 3600] };
const COUNTS: Partial<Record<string, readonly [string, string]>> = { running_call_limit: ["call", "calls"], tool_files: ["file", "files"], tool_size: ["KiB", "KiB"], data_size: ["MiB", "MiB"], event_size: ["KiB", "KiB"], events_per_run: ["event", "events"], event_trigger_runs: ["run", "runs"] };
const counted = (key: string, value: number): string => { const [one, many] = COUNTS[key] ?? ["", ""]; return `${value} ${value === 1 ? one : many}`.trim(); };
const UNITS = { seconds: 1000, minutes: MINUTE, hours: 60 * MINUTE, days: 24 * 60 * MINUTE } as const;
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
/* Never or no limit, said so it reads after the label: "Always allow lasts: Until you end it", "Tool access ends: Never". */
const ENDLESS: Partial<Record<string, string>> = { always_allow_lifetime: "Until you end it", approval_expiry: "Until you answer", webhook_secret_lifetime: "Until you make a new one", token_lifetime: "Until you revoke it" };
export const words = (setting: TrustSettingV1, value: TrustValueV1): string =>
  setting.kind === "switch" ? (value ? "On" : "Off") : value === null ? (ENDLESS[setting.key] ?? (setting.kind === "duration" ? "Never" : "No limit")) : setting.kind === "duration" ? durationWords(value) : counted(setting.key, value as number);
/* What a value means in plain words, like "Access ends after 9 hours without use.", or, while it waits for Save, "Access will end after 9 hours without use." */
const SENTENCE: Partial<Record<string, (time: string, never: boolean, will: boolean) => string>> = {
  idle_access_end: (time, never, will) => never ? (will ? "Access will never end for lack of use." : "Access never ends for lack of use.") : `Access ${will ? "will end" : "ends"} after ${time} without use.`,
  always_allow_lifetime: (time, never, will) => never ? `Always allow ${will ? "will last" : "lasts"} until you end it.` : `Always allow ${will ? "will end" : "ends"} ${time} after you give it.`,
  approval_expiry: (time, never, will) => never ? `A waiting approval ${will ? "will wait" : "waits"} until you answer.` : `A waiting approval ${will ? "will end" : "ends"} after ${time}.`,
  hold_time: (time, _never, will) => `A held send ${will ? "will wait" : "waits"} ${time} before it goes.`,
  webhook_secret_lifetime: (time, never, will) => never ? `A secret ${will ? "will last" : "lasts"} until you make a new one.` : `A secret ${will ? "will end" : "ends"} ${time} after it is made.`,
  pass_lifetime: (time, _never, will) => `A harness's pass ${will ? "will end" : "ends"} ${time} after Connect gives it, and the harness asks for another.`,
  run_time: (time, _never, will) => `A built tool run, a trial or a run by hand included, ${will ? "will stop" : "stops"} after ${time}.`,
  tool_files: (count, _never, will) => `A built tool ${will ? "will be able to" : "may"} hold ${count}, main.js and its skills included.`,
  tool_size: (count, _never, will) => `A built tool's files ${will ? "will be able to" : "may"} add up to ${count}.`,
  data_size: (count, _never, will) => `A built tool ${will ? "will be able to" : "may"} keep ${count} of its own data. Its data stays when its code changes.`,
  event_size: (count, _never, will) => `One event a built tool sends ${will ? "will be able to" : "may"} carry ${count} of data.`,
  events_per_run: (count, _never, will) => `One run of a built tool ${will ? "will be able to" : "may"} send ${count}. Connect keeps them only when the run finishes.`,
  event_trigger_runs: (count, never, will) => never ? `Events ${will ? "will be able to" : "may"} start any number of runs.` : `Events ${will ? "will be able to" : "may"} start ${count} of one tool in an hour. More wait for the next hour.`,
  subscription_lifetime: (time, _never, will) => `A harness's event subscription ${will ? "will end" : "ends"} ${time} after it asks, unless it asks again.`,
  token_lifetime: (time, never, will) => never ? `A token ${will ? "will last" : "lasts"} until you revoke it.` : `A token ${will ? "will last" : "lasts"} at most ${time}.`,
  running_call_limit: (count, never, will) => never ? `A harness ${will ? "will be able to" : "may"} run any number of calls at once.` : `A harness ${will ? "will be able to" : "may"} run ${count} at once.`,
};
const sentence = (setting: TrustSettingV1, value: TrustValueV1, will = false): string =>
  SENTENCE[setting.key]?.(setting.kind === "count" ? (typeof value === "number" ? counted(setting.key, value) : "") : durationWords(value), value === null, will) ?? `${words(setting, value)}.`;
/* The bounds a custom value must keep, from the setting itself. */
const boundsOf = (setting: TrustSettingV1): readonly [number, number] => setting.kind === "duration" ? [setting.min ?? 1000, setting.max ?? 366 * 24 * 60 * MINUTE] : [setting.min ?? 1, setting.max ?? 1000];
const fits = (setting: TrustSettingV1, value: number): boolean => { const [low, high] = boundsOf(setting); return value >= low && value <= high; };
const codeOf = (value: TrustValueV1): string => value === null ? "never" : String(value);

/* The value in force at one level, read in the order Connect reads it: your choice there, then the harness's own setting, then every harness. */
export const choiceAt = (read: TrustReadV1, setting: TrustSettingV1, scope: string, label: string): Choice => {
  const row = (origin: "person" | "harness") => read.rows.find((item) => item.scope === scope && item.key === setting.key && item.origin === origin);
  const mine = scope === "home" ? undefined : row("person");
  const follows = scope.startsWith("harness:") ? row("harness") : undefined;
  if (mine !== undefined) return { value: mine.value, said: `Your choice for ${label}.`, mine: true, ...(follows?.note ? { follows: follows.note } : {}) };
  if (follows !== undefined) return { value: follows.value, said: `${follows.note ?? `From ${label}'s own setting`}.`, mine: false };
  const home = read.home[setting.key] ?? setting.value;
  return { value: home, said: scope === "home" ? (read.rows.some((item) => item.scope === "home" && item.key === setting.key) ? "Your choice." : "Connect's default.") : "Same as every harness.", mine: false };
};

/* A time or a count: quick picks and a custom amount. A pick waits for Save, so a change is always your own press, and the line under it says what the unsaved value will do. With act, the button is that action on the pick, such as making a token, and shows for any pick. */
export function Amount({ setting, value, label, said, onSave, act }: { setting: TrustSettingV1; value: TrustValueV1; label: string; said: string; onSave: (value: TrustValueV1) => void; act?: string }) {
  const [pick, setPick] = useState(codeOf(value));
  const [count, setCount] = useState("9");
  const [unit, setUnit] = useState<keyof typeof UNITS>("hours");
  useEffect(() => setPick(codeOf(value)), [value]);
  const picks = (PICKS[setting.key] ?? QUICK[setting.kind]).filter((item) => fits(setting, item));
  const quick = [...(setting.required ? [] : [null]), ...(typeof setting.value === "number" && !picks.includes(setting.value) ? [setting.value] : []), ...picks, ...(typeof value === "number" && value !== setting.value && !picks.includes(value) ? [value] : [])].sort((a, b) => (a ?? -1) - (b ?? -1));
  const typed = Math.round(Number(count) * (setting.kind === "duration" ? UNITS[unit] : 1));
  const wanted: TrustValueV1 | undefined = pick === "custom"
    ? (Number(count) > 0 && fits(setting, typed) ? typed : undefined)
    : pick === "never" ? null : Number(pick);
  const [low, high] = boundsOf(setting);
  const unsaved = wanted !== undefined && wanted !== value;
  const line = pick === "custom" && wanted === undefined ? `Choose from ${words(setting, low)} to ${words(setting, high)}.` : act !== undefined ? said : unsaved ? `${sentence(setting, wanted, true)} Save to apply.` : `${sentence(setting, value)} ${said}`;
  return (
    <div className="sched-form">
      <div className="sched-line">
        <Select value={pick} onValueChange={setPick}>
          <SelectTrigger className="sel" aria-label={label}><SelectValue /></SelectTrigger>
          <SelectContent>
            {quick.map((item) => <SelectItem key={codeOf(item)} value={codeOf(item)}>{words(setting, item)}</SelectItem>)}
            <SelectItem value="custom">Custom</SelectItem>
          </SelectContent>
        </Select>
        {pick === "custom" ? <input className="sched-num" type="number" min={1} aria-label="How many" value={count} onChange={(event) => setCount(event.target.value)} /> : null}
        {pick === "custom" && setting.kind === "duration" ? (
          <Select value={unit} onValueChange={(next) => setUnit(next as keyof typeof UNITS)}>
            <SelectTrigger className="sel" aria-label="Unit"><SelectValue /></SelectTrigger>
            <SelectContent>{Object.keys(UNITS).map((name) => <SelectItem key={name} value={name}>{name[0]!.toUpperCase() + name.slice(1)}</SelectItem>)}</SelectContent>
          </Select>
        ) : null}
        {unsaved || (act !== undefined && wanted !== undefined) ? <button type="button" className="pill" onClick={() => onSave(wanted!)}>{act ?? "Save"}</button> : null}
      </div>
      <span className="k-said">{line}</span>
    </div>
  );
}

/**
 * One page for every trust choice. Every harness shares the first tab; a
 * harness's own tab starts from what its own settings say, and your choice
 * there wins until you use its setting again. Turning a protection off needs
 * this window; turning one on never does. A harness cannot change any of it.
 */
export function Trust({ control, opens }: { control?: TrustControl; opens?: string }) {
  const [read, setRead] = useState<TrustReadV1>();
  const [tab, setTab] = useState<Tab>(opens === undefined ? "home" : "harness");
  const [harness, setHarness] = useState<string | undefined>(opens);
  const [connection, setConnection] = useState<string>();
  const [touchId, flipTouchId] = useTouchId();
  const reread = useCallback(() => { void control?.read().then(setRead, (error: unknown) => toast(said(error))); }, [control]);
  useEffect(reread, [reread]);
  /* A search can open this page again on another tab or harness while it is open. */
  useEffect(() => { setTab(opens === undefined ? "home" : "harness"); if (opens !== undefined) setHarness(opens); }, [opens]);
  const change = (next: TrustChangeV1, done: string) => { void control?.change(next).then(() => { toast(done); reread(); }, (error: unknown) => toast(said(error))); };
  if (control === undefined) return <div className="panel" key="trust"><div className="body-top"><h3>Trust</h3></div><p className="a-none">Trust settings show when Connect is running.</p></div>;
  if (read === undefined) return <div className="panel" key="trust"><div className="body-top"><h3>Trust</h3></div><p className="a-none" role="status">Reading trust settings.</p></div>;

  const agent = read.harnesses.find((item) => item.agentId === harness) ?? read.harnesses[0];
  const link = read.connections.find((item) => item.connectionId === connection) ?? read.connections[0];
  const [scope, label] = tab === "home" ? ["home", "every harness"] : tab === "harness" ? [agent ? `harness:${agent.agentId}` : undefined, agent?.label ?? ""] : [link ? `connection:${link.connectionId}` : undefined, link?.label ?? ""];
  const level = tab;
  const shown = read.settings.filter((setting) => (setting.levels as readonly string[]).includes(level) && (setting.window === undefined || tab === "home"));
  const row = (setting: TrustSettingV1) => {
    if (setting.window !== undefined) return (
      <li key={setting.key} className="sched" data-find={`trust:${setting.key}`}>
        <div className="k"><span className="k-name">{setting.label}</span>{touchId === undefined ? null : <Switch checked={touchId} aria-label={setting.label} onCheckedChange={flipTouchId} />}</div>
        <span className="k-said">{touchId === undefined ? "Set in the Connect app on this Mac." : "Kept by the Connect app on this Mac. Turning it off asks for Touch ID."}</span>
      </li>
    );
    const choice = choiceAt(read, setting, scope!, label);
    const set = (value: TrustValueV1 | "inherit") => change({ scope: scope!, key: setting.key, value }, value === "inherit" ? `${setting.label}: back to ${label}'s own setting.` : `${setting.label}: ${words(setting, value)}.`);
    return (
      <li key={setting.key} className="sched" data-find={`trust:${setting.key}`}>
        <div className="k">
          <span className="k-name">{setting.label}</span>
          {setting.kind === "switch" ? <Switch checked={choice.value === true} aria-label={`${setting.label} for ${label}`} onCheckedChange={set} /> : null}
        </div>
        {setting.kind === "switch" ? <span className="k-said">{choice.said}</span> : <Amount setting={setting} value={choice.value} label={`${setting.label} for ${label}`} said={choice.said} onSave={set} />}
        {choice.mine ? <div className="note-acts"><button type="button" className="a-more" onClick={() => set("inherit")}>{choice.follows ? "Use the harness's setting again" : "Use the setting for every harness again"}</button></div> : null}
      </li>
    );
  };

  return (
    <div className="panel" key="trust">
      <div className="body-top"><h3>Trust</h3></div>
      <div className="tabs" role="tablist" aria-label="Trust">
        {([["home", "Every harness"], ["harness", "One harness"], ["connection", "Connections"]] as const).map(([value, name]) => (
          <button key={value} role="tab" aria-selected={tab === value} className={`tab${tab === value ? " on" : ""}`} onClick={() => setTab(value)}>{name}</button>
        ))}
      </div>
      <div className="scroll">
        {tab === "home" ? (
          <div className="sched-form">
            <div className="sched-line">{read.presets.map((preset) => <button key={preset} type="button" className="pill" onClick={() => change({ preset }, `${PRESETS[preset] ?? preset} is set for every harness.`)}>{PRESETS[preset] ?? preset}</button>)}</div>
            <span className="k-said">A preset sets every harness at once. Your choices for one harness stay.</span>
          </div>
        ) : null}
        {tab !== "home" ? (
          <div className="sched-line">
            {(tab === "harness" ? read.harnesses.map((item) => [item.agentId, item.label] as const) : read.connections.map((item) => [item.connectionId, item.label] as const)).length === 0 ? <p className="a-none">{tab === "harness" ? "No harness is attached yet." : "No connection yet."}</p> : (
              <Select value={tab === "harness" ? agent!.agentId : link!.connectionId} onValueChange={tab === "harness" ? setHarness : setConnection}>
                <SelectTrigger className="sel" aria-label={tab === "harness" ? "Harness" : "Connection"}><SelectValue /></SelectTrigger>
                <SelectContent>{(tab === "harness" ? read.harnesses.map((item) => [item.agentId, item.label] as const) : read.connections.map((item) => [item.connectionId, item.label] as const)).map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}</SelectContent>
              </Select>
            )}
          </div>
        ) : null}
        {scope === undefined ? null : <div className="sched-list"><ul>
          {tab === "harness" && agent !== undefined ? (read.suggestions ?? []).filter((item) => item.agentId === agent.agentId).map((item) => (
            <li key={item.kind} className="sched">
              <div className="k"><span className="k-name">Read only tools</span><button type="button" className="pill" onClick={() => { void control.readOnly(agent.agentId, read.connections.map((link) => link.connectionId)).then(() => { toast(`${agent.label} now has only the tools that read.`); reread(); }, (error: unknown) => toast(said(error))); }}>Use read only tools</button></div>
              <span className="k-said">{item.text}</span>
            </li>
          )) : null}
          {shown.map(row)}
        </ul></div>}
        <p className="a-note">Only this window can turn a protection off. With “A yes needs your own click or key” or Touch ID on, it also needs your click or Touch ID. Turning one on never does. A harness cannot change these. Each change shows in Activity.</p>
      </div>
    </div>
  );
}
