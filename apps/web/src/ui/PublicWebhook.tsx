import { useState } from "react";
import { toast } from "sonner";

import type { BuiltToolsReadV1, ScheduleChangedV1, ScheduleChangeV1, WebhookProviderV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { CopyName, WarnNote } from "./Note";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Switch } from "./Switch";

type Schedule = BuiltToolsReadV1["schedules"][number];
export type PublicUnavailable = BuiltToolsReadV1["publicUnavailable"];
const PROVIDERS: Record<WebhookProviderV1, string> = { generic: "Standard Webhooks", github: "GitHub", linear: "Linear", stripe: "Stripe", slack: "Slack", google: "Google" };
/* Linear, Stripe and Slack make the signing secret; it is pasted here. GitHub and Google take one Connect makes. */
const PASTED: ReadonlySet<WebhookProviderV1> = new Set(["linear", "stripe", "slack"]);
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
/** Opens the Account page, where the person signs in to Enclavis. */
export const openAccount = (): void => { window.dispatchEvent(new Event("connect-account")); };

/** A webhook trigger's public address at Enclavis: on or off, who signs its calls, and the address to copy. */
export function PublicWebhook({ schedule, unavailable, onChange }: { schedule: Schedule; unavailable?: PublicUnavailable; onChange: (change: ScheduleChangeV1) => Promise<ScheduleChangedV1> }) {
  const on = schedule.public !== undefined;
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [provider, setProvider] = useState<WebhookProviderV1>(schedule.public?.provider ?? "generic");
  const [secret, setSecret] = useState("");
  const [shown, setShown] = useState<{ secret: string; provider: WebhookProviderV1 } | null>(null);
  const id = `public-${schedule.scheduleId}`;
  const send = async (next: NonNullable<ScheduleChangeV1["public"]>, words: string) => {
    setBusy(true);
    setRefused(null);
    try {
      const changed = await onChange({ op: "public", scheduleId: schedule.scheduleId, tool: schedule.tool, public: next });
      setShown(changed.secret ? { secret: changed.secret, provider } : null);
      setSecret("");
      toast(words);
    } catch (error) { setRefused(said(error)); } finally { setBusy(false); }
  };
  const turnOn = () => send({ on: true, provider, ...(secret ? { secret } : {}) }, "The trigger is reachable from the internet");
  return (
    <>
      <div className="sched-line">
        <Switch id={id} checked={on} disabled={busy || (!on && unavailable !== undefined)} onCheckedChange={(next) => void (next ? turnOn() : send({ on: false }, "The trigger works only on this Mac"))} />
        <label className="k-said" htmlFor={id}>Reachable from the internet</label>
      </div>
      {unavailable ? <WarnNote role="status">{unavailable.said}</WarnNote> : null}
      {unavailable?.signIn ? <div className="note-acts"><button type="button" className="pill" onClick={openAccount}>Sign in</button></div> : null}
      {on ? (
        <>
          <div className="sched-line"><span className="k-name">Public address</span><CopyName name={schedule.public!.address} label="Copy address" /></div>
          <div className="field">
            <label htmlFor={`${id}-by`}>Who signs its calls</label>
            <Select value={provider} onValueChange={(value) => setProvider(value as WebhookProviderV1)}>
              <SelectTrigger id={`${id}-by`}><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(PROVIDERS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {PASTED.has(provider) ? (
            <div className="field">
              <label htmlFor={`${id}-secret`}>Signing secret from {PROVIDERS[provider]}</label>
              <input id={`${id}-secret`} type="password" value={secret} onChange={(event) => setSecret(event.target.value)} spellCheck={false} autoComplete="off" />
            </div>
          ) : null}
          {provider !== schedule.public!.provider || secret ? <div className="note-acts"><button type="button" className="pill" disabled={busy} onClick={() => void turnOn()}>{busy ? "Working" : "Save"}</button></div> : null}
        </>
      ) : null}
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      {shown ? (
        <div className="sched-form" role="status">
          <p className="k-said">Type this secret in at {PROVIDERS[shown.provider]} as the webhook secret for the public address. The secret shows only now.</p>
          <div className="sched-line"><span className="k-name">Secret</span><CopyName name={shown.secret} label="Copy secret" /></div>
          <div className="note-acts"><button type="button" className="pill" onClick={() => setShown(null)}>Done</button></div>
        </div>
      ) : null}
    </>
  );
}
