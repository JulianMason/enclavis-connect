import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { durationWords, type TrustChangeV1, type TrustReadV1, type TrustSettingV1, type TrustValueV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { Confirm } from "./AccountSheets";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Switch } from "./Switch";
import { useTouchId } from "./touchId";
import { THIS_MAC } from "../data/platform";
import { onLan } from "../product-control/transport";
import { ON_HOST_ONLY } from "../product-control/plain";

/** Reads every trust setting and where each value comes from, and makes one change. A refusal throws with Connect's reason. */
export interface TrustControl {
  read(): Promise<TrustReadV1>;
  change(change: TrustChangeV1): Promise<void>;
  /** Gives one harness only the tools that read, on each of these connections. */
  readOnly(agentId: string, connectionIds: readonly string[]): Promise<void>;
}
/** Opens the Trust page from anywhere: an approval card, a review or schedule sheet, a harness's page. */
export const openTrust = (agentId?: string): void => { window.dispatchEvent(new CustomEvent("connect-trust", { detail: agentId ?? null })); };
type Choice = { value: TrustValueV1; said: string; mine: boolean; follows?: string; tools?: string };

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
const ENDLESS: Partial<Record<string, string>> = { always_allow_lifetime: "Until you end it", approval_expiry: "Until you answer", webhook_secret_lifetime: "Until you replace it", token_lifetime: "Until you revoke it" };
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

/* The kinds of a harness's own call that can ask. Connect's gate reads only your choices for them, never the harness's own setting. */
const ASKS = ["ask_changes", "ask_deletes", "ask_shell", "ask_network", "ask_mcp"];

/* The value in force at one level, read in the order Connect reads it: your choice there, then the harness's own setting, then every harness. For a harness's own asks the harness's own setting is skipped, and it shows only as what Connect's own tools there do. */
export const choiceAt = (read: TrustReadV1, setting: TrustSettingV1, scope: string, label: string): Choice => {
  const row = (origin: "person" | "harness") => read.rows.find((item) => item.scope === scope && item.key === setting.key && item.origin === origin);
  const mine = scope === "home" ? undefined : row("person");
  const theirs = scope.startsWith("harness:") ? row("harness") : undefined;
  const asks = ASKS.includes(setting.key);
  const follows = asks ? undefined : theirs;
  if (mine !== undefined) return { value: mine.value, said: `Your choice for ${label}.`, mine: true, ...(follows?.note ? { follows: follows.note } : {}) };
  if (follows !== undefined) return { value: follows.value, said: `${follows.note ?? `From ${label}'s own setting`}.`, mine: false };
  const tools = asks && theirs !== undefined ? { tools: `Connect's own tools follow ${label}'s own setting here and ${theirs.value === true ? "ask" : "do not ask"}.` } : {};
  const home = read.home[setting.key] ?? setting.value;
  return { value: home, said: scope === "home" ? (read.rows.some((item) => item.scope === "home" && item.key === setting.key) ? "Your choice." : "Connect's default.") : "Same as every harness.", mine: false, ...tools };
};

/* A time or a count: quick picks and a custom amount. A pick waits for Save, so a change is always your own press, and the line under it says what the unsaved value will do. With act, the button is that action on the pick, such as making a token, and shows for any pick. */
export function Amount({ setting, value, label, said, onSave, act, quiet }: { setting: TrustSettingV1; value: TrustValueV1; label: string; said: string; onSave: (value: TrustValueV1) => void; act?: string; quiet?: true }) {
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
  const picker = (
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
        {unsaved || (act !== undefined && wanted !== undefined) ? <button type="button" className="btn sm main" onClick={() => onSave(wanted!)}>{act ?? "Save"}</button> : null}
      </div>
  );
  /* Quiet, in a settings row: the line shows only while a pick waits for Save or does not fit. */
  if (quiet) return <>{picker}{unsaved || (pick === "custom" && wanted === undefined) ? <span className="changed quiet" role="status">{line}</span> : null}</>;
  return <div className="sched-form">{picker}<span className="k-said">{line}</span></div>;
}

/* The page in the order a person reads it: who asks first, what waits, built tools, limits, then notifications. Any key not named here is a limit. */
const SECTIONS: readonly (readonly [string, readonly string[]])[] = [
  ["Approvals", ["allow_all", ...ASKS, "touch_id", "press_for_yes", "approve_from_notification"]],
  ["Sending", ["hold_sends", "hold_time"]],
  ["Built tools", ["review_built_tools", "end_allow_on_change", "ask_scheduled_runs", "confirm_triggers", "window_for_power", "webhooks_from_internet", "code_mode_changes", "code_surface"]],
  ["Connections", ["ask_to_connect", "copilot_sign_in", "muse_code_sign_in"]],
  ["Enclavis chat", ["enclavis_chat_reads"]],
  ["Limits", []],
  ["Notifications", ["notify_approvals", "notify_needs"]],
];
const named = new Set(SECTIONS.flatMap(([, keys]) => keys));
const PRESET_SAYS: Record<string, string> = {
  free: "Harnesses work freely. Nothing waits for you.",
  ask_on_changes: "Harnesses read freely and ask you before a change or a delete.",
  strict: "Changes, sends, new built tools and triggers all wait for you.",
};
/* The preset whose every value is in force for every harness now, if one is. */
const presetIn = (read: TrustReadV1): string | undefined =>
  read.presets.find((preset) => { const values = read.presetValues?.[preset]; return values !== undefined && Object.entries(values).every(([key, value]) => read.home[key] === value); });

/**
 * One page for every trust choice. Every harness shares the first tab; a
 * harness's own tab starts from what its own settings say, and your choice
 * there wins until you reset it. Turning a protection off needs this window;
 * turning one on never does. A harness cannot change any of it.
 */
const macOnly: Record<string, string> = {
  press_for_yes: "A press for yes needs a Mac. Here you approve in this window.",
  approve_from_notification: "Approval notices need a Mac. Here you approve in this window.",
};

export function Trust({ control, opens }: { control?: TrustControl; opens?: string }) {
  const [read, setRead] = useState<TrustReadV1>();
  const [tab, setTab] = useState<string>(opens === undefined ? "home" : `harness:${opens}`);
  const [connection, setConnection] = useState<string>();
  const [touchId, flipTouchId] = useTouchId();
  const [loosen, setLoosen] = useState<{ title: string; act: string; run: () => void }>();
  const [problem, setProblem] = useState<string>();
  const request = useRef(0);
  const reread = useCallback(() => {
    const id = ++request.current;
    void control?.read().then((value) => {
      if (id === request.current) { setRead(value); setProblem(undefined); }
    }, (error: unknown) => {
      if (id === request.current) { setRead(undefined); setProblem(said(error)); }
    });
  }, [control]);
  useEffect(() => {
    reread();
    window.addEventListener("focus", reread);
    window.addEventListener("connect-shown", reread);
    return () => { request.current++; window.removeEventListener("focus", reread); window.removeEventListener("connect-shown", reread); };
  }, [reread]);
  /* A search can open this page again on another tab while it is open. */
  useEffect(() => setTab(opens === undefined ? "home" : `harness:${opens}`), [opens]);
  const change = (next: TrustChangeV1, done: string) => { void control?.change(next).then(() => toast(done), (error: unknown) => toast(said(error))).finally(reread); };
  if (control === undefined) return <div className="panel" key="trust"><div className="body-top"><h3>Permissions</h3></div><p className="a-none">{onLan() ? ON_HOST_ONLY : "Permissions show when Connect is running."}</p></div>;
  if (read === undefined) return <div className="panel" key="trust"><div className="body-top"><h3>Permissions</h3></div><p className="a-none" role="status">{problem ?? "Reading permissions."}</p>{problem ? <button type="button" className="btn sm" onClick={reread}>Try again</button> : null}</div>;

  const agent = read.harnesses.find((item) => `harness:${item.agentId}` === tab);
  const level = tab === "connection" ? "connection" : agent === undefined ? "home" : "harness";
  const link = read.connections.find((item) => item.connectionId === connection) ?? read.connections[0];
  const [scope, label] = level === "home" ? ["home", "every harness"] : level === "harness" ? [`harness:${agent!.agentId}`, agent!.label] : [link ? `connection:${link.connectionId}` : undefined, link?.label ?? ""];
  const shown = read.settings.filter((setting) => (setting.levels as readonly string[]).includes(level) && (setting.window === undefined || level === "home"));
  const preset = presetIn(read);

  const row = (setting: TrustSettingV1) => {
    if (setting.window !== undefined) return (
      <div key={setting.key} className="set" data-find={`trust:${setting.key}`}>
        <span>{setting.label}{touchId === undefined ? <small>Set in the Connect app on {THIS_MAC}.</small> : touchId === null ? <small>Touch ID needs a Mac. Here you approve in this window.</small> : null}</span>
        {typeof touchId === "boolean" ? <Switch checked={touchId} aria-label={setting.label} onCheckedChange={flipTouchId} /> : null}
      </div>
    );
    // The Linux app cannot tell the person's own press from a posted one and posts no notices, so it says so in place of a switch.
    if (touchId === null && macOnly[setting.key] !== undefined) return (
      <div key={setting.key} className="set" data-find={`trust:${setting.key}`}>
        <span>{setting.label}<small>{macOnly[setting.key]}</small></span>
      </div>
    );
    const choice = choiceAt(read, setting, scope!, label);
    const set = (value: TrustValueV1 | "inherit") => change({ scope: scope!, key: setting.key, value }, value === "inherit" ? `${setting.label}: back to ${choice.follows ? `${label}'s own setting` : "every harness"}.` : `${setting.label}${setting.levels.length === 1 ? "" : ` for ${label}`}: ${words(setting, value)}.`);
    /* Never ask covers every kind of call, so a row for one kind says so while it is on. */
    const from = ASKS.includes(setting.key) && read.home.allow_all === true ? "Never ask is on, so this does not ask."
      : choice.tools ?? (!choice.mine && scope !== "home" && choice.said !== "Same as every harness." ? choice.said : undefined);
    return (
      <div key={setting.key} className="set wrap" data-find={`trust:${setting.key}`}>
        <span>{setting.label}{setting.help === undefined ? null : <small>{setting.help}</small>}</span>
        {setting.kind === "switch"
          ? <Switch
            checked={choice.value === true} aria-label={`${setting.label} for ${label}`}
            /* A switch that gives harnesses more room asks once; one that takes room away does not. */
            onCheckedChange={(next) => setting.looser === (next ? "on" : "off") ? setLoosen({ title: `${next ? "Turn on" : "Turn off"} ${setting.label}`, act: next ? "Turn on" : "Turn off", run: () => set(next) }) : set(next)}
          />
          : <Amount setting={setting} value={choice.value} label={`${setting.label} for ${label}`} said={choice.said} onSave={set} quiet />}
        {choice.mine ? <span className="changed">Changed for {label}<button type="button" className="btn sm" aria-label={`Reset ${setting.label} for ${label}`} onClick={() => set("inherit")}>Reset</button></span> : null}
        {from ? <span className="changed quiet">{from}</span> : null}
      </div>
    );
  };
  const sections = SECTIONS.map(([title, keys]) => [title, shown.filter((setting) => keys.length === 0 ? !named.has(setting.key) : keys.includes(setting.key))
    .sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key))] as const).filter(([, rows]) => rows.length > 0);
  const tabs: readonly (readonly [string, string])[] = [["home", "Every harness"], ...read.harnesses.map((item) => [`harness:${item.agentId}`, item.label] as const), ["connection", "Connections"]];

  return (
    <div className="panel trust" key="trust">
      <div className="body-top"><h3 tabIndex={-1}>Permissions</h3></div>
      <div className="tabs" role="tablist" aria-label="Permissions for">
        {tabs.map(([value, name]) => (
          <button key={value} type="button" role="tab" aria-selected={tab === value || (value === "home" && level === "home")} className="tab" onClick={() => setTab(value)}>{name}</button>
        ))}
      </div>
      {level === "home" ? (
        <section>
          <h2>Preset</h2>
          <div className="seg" role="radiogroup" aria-label="Preset">
            {read.presets.map((item) => (
              <button key={item} type="button" role="radio" aria-checked={preset === item} onClick={() => { if (preset !== item) change({ preset: item }, `${PRESETS[item] ?? item} is set for every harness.`); }}>{PRESETS[item] ?? item}</button>
            ))}
          </div>
          <p className="line preset-says">{preset ? PRESET_SAYS[preset] ?? "" : "Your own mix. A preset sets every harness at once; choices for one harness stay."}</p>
        </section>
      ) : null}
      {level === "connection" ? (
        read.connections.length === 0 ? <p className="a-none">No connection yet.</p> : (
          <section>
            <Select value={link!.connectionId} onValueChange={setConnection}>
              <SelectTrigger className="sel" aria-label="Connection"><SelectValue /></SelectTrigger>
              <SelectContent>{read.connections.map((item) => <SelectItem key={item.connectionId} value={item.connectionId}>{item.label}</SelectItem>)}</SelectContent>
            </Select>
          </section>
        )
      ) : null}
      {level === "harness" ? (read.suggestions ?? []).filter((item) => item.agentId === agent!.agentId).map((item) => (
        <div key={item.kind} className="banner quiet">
          <span>{item.text}</span>
          <button type="button" className="btn sm" onClick={() => { void control.readOnly(agent!.agentId, read.connections.map((each) => each.connectionId)).then(() => { toast(`${agent!.label} now has only the tools that read.`); reread(); }, (error: unknown) => toast(said(error))); }}>Use read only tools</button>
        </div>
      )) : null}
      {scope === undefined ? null : sections.map(([title, rows]) => (
        <section key={title}><h2>{title}</h2><div className="list">{rows.map(row)}</div></section>
      ))}
      <p className="line trust-foot">To turn a protection off, use the Connect app or the command line on a headless Connect. Activity logs each change.</p>
      {loosen ? <Confirm title={loosen.title} say="Harnesses get more room once you confirm. You can change it back here." act={loosen.act} onConfirm={() => { loosen.run(); setLoosen(undefined); }} onClose={() => setLoosen(undefined)} /> : null}
    </div>
  );
}
