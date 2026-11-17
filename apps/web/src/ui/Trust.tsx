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
}
/** Opens the Trust page from anywhere: an approval card, a review or schedule sheet, a harness's page. */
export const openTrust = (agentId?: string): void => { window.dispatchEvent(new CustomEvent("connect-trust", { detail: agentId ?? null })); };
type Tab = "home" | "harness" | "connection";
type Choice = { value: TrustValueV1; said: string; mine: boolean; follows?: string };

const PRESETS: Record<string, string> = { free: "Free", ask_on_changes: "Ask on changes", strict: "Strict" };
const MINUTE = 60_000;
const QUICK: Record<TrustSettingV1["kind"], readonly number[]> = {
  switch: [],
  duration: [2 * MINUTE, 15 * MINUTE, 60 * MINUTE, 9 * 60 * MINUTE, 24 * 60 * MINUTE, 7 * 24 * 60 * MINUTE, 30 * 24 * 60 * MINUTE],
  count: [1, 2, 4, 8, 16],
};
const UNITS = { minutes: MINUTE, hours: 60 * MINUTE, days: 24 * 60 * MINUTE } as const;
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
const words = (setting: TrustSettingV1, value: TrustValueV1): string =>
  setting.kind === "switch" ? (value ? "On" : "Off") : setting.kind === "duration" ? durationWords(value) : value === null ? "No limit" : String(value);
/* What a time means in plain words, like "Access ends after 9 hours without use." */
const SENTENCE: Partial<Record<string, (time: string, never: boolean) => string>> = {
  idle_access_end: (time, never) => never ? "Access never ends for lack of use." : `Access ends after ${time} without use.`,
  always_allow_lifetime: (time, never) => never ? "Always allow lasts until you end it." : `Always allow ends ${time} after you give it.`,
  approval_expiry: (time, never) => never ? "A waiting approval waits until you answer." : `A waiting approval ends after ${time}.`,
  hold_time: (time) => `A held send waits ${time} before it goes.`,
  webhook_secret_lifetime: (time, never) => never ? "A secret lasts until you make a new one." : `A secret ends ${time} after it is made.`,
};
const sentence = (setting: TrustSettingV1, value: TrustValueV1): string => SENTENCE[setting.key]?.(durationWords(value), value === null) ?? `${words(setting, value)}.`;
const codeOf = (value: TrustValueV1): string => value === null ? "never" : String(value);

/* The value in force at one level, read in the order Connect reads it: your choice there, then the harness's own setting, then every harness. */
const choiceAt = (read: TrustReadV1, setting: TrustSettingV1, scope: string, label: string): Choice => {
  const row = (origin: "person" | "harness") => read.rows.find((item) => item.scope === scope && item.key === setting.key && item.origin === origin);
  const mine = scope === "home" ? undefined : row("person");
  const follows = scope.startsWith("harness:") ? row("harness") : undefined;
  if (mine !== undefined) return { value: mine.value, said: `Your choice for ${label}.`, mine: true, ...(follows?.note ? { follows: follows.note } : {}) };
  if (follows !== undefined) return { value: follows.value, said: `${follows.note ?? `From ${label}'s own setting`}.`, mine: false };
  const home = read.home[setting.key] ?? setting.value;
  return { value: home, said: scope === "home" ? (read.rows.some((item) => item.scope === "home" && item.key === setting.key) ? "Your choice." : "Connect's default.") : "Same as every harness.", mine: false };
};

/* A time or a count: quick picks and a custom amount. A pick waits for Save, so a change is always your own press. */
function Amount({ setting, value, label, onSave }: { setting: TrustSettingV1; value: TrustValueV1; label: string; onSave: (value: TrustValueV1) => void }) {
  const [pick, setPick] = useState(codeOf(value));
  const [count, setCount] = useState("9");
  const [unit, setUnit] = useState<keyof typeof UNITS>("hours");
  useEffect(() => setPick(codeOf(value)), [value]);
  const quick = [...(setting.value === null ? [null] : []), ...QUICK[setting.kind], ...(typeof value === "number" && !QUICK[setting.kind].includes(value) ? [value] : [])];
  const wanted: TrustValueV1 | undefined = pick === "custom"
    ? (Number(count) > 0 ? Math.round(Number(count) * (setting.kind === "duration" ? UNITS[unit] : 1)) : undefined)
    : pick === "never" ? null : Number(pick);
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
        {wanted !== undefined && wanted !== value ? <button type="button" className="pill" onClick={() => onSave(wanted)}>Save</button> : null}
      </div>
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
      <li key={setting.key} className="sched">
        <div className="k"><span className="k-name">{setting.label}</span>{touchId === undefined ? null : <Switch checked={touchId} aria-label={setting.label} onCheckedChange={flipTouchId} />}</div>
        <span className="k-said">{touchId === undefined ? "Set in the Connect app on this Mac." : "Kept by the Connect app on this Mac. Turning it off asks for Touch ID."}</span>
      </li>
    );
    const choice = choiceAt(read, setting, scope!, label);
    const set = (value: TrustValueV1 | "inherit") => change({ scope: scope!, key: setting.key, value }, value === "inherit" ? `${setting.label}: back to ${label}'s own setting.` : `${setting.label}: ${words(setting, value)}.`);
    return (
      <li key={setting.key} className="sched">
        <div className="k">
          <span className="k-name">{setting.label}</span>
          {setting.kind === "switch" ? <Switch checked={choice.value === true} aria-label={`${setting.label} for ${label}`} onCheckedChange={set} /> : null}
        </div>
        {setting.kind === "switch" ? null : <Amount setting={setting} value={choice.value} label={`${setting.label} for ${label}`} onSave={set} />}
        <span className="k-said">{setting.kind === "switch" ? "" : `${sentence(setting, choice.value)} `}{choice.said}</span>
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
        {scope === undefined ? null : <div className="sched-list"><ul>{shown.map(row)}</ul></div>}
        <p className="a-note">Turning a protection off needs a press in this window, and Touch ID when that is on. Turning one on never does. A harness cannot change these. Each change shows in Activity.</p>
      </div>
    </div>
  );
}
