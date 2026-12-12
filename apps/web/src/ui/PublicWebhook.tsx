import { useState } from "react";
import { toast } from "sonner";

import type { BuiltToolsReadV1, ScheduleChangedV1, ScheduleChangeV1, WebhookProviderV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { CopyName, WarnNote } from "./Note";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Switch } from "./Switch";
import { THIS_MAC } from "../data/platform";

type Schedule = BuiltToolsReadV1["schedules"][number];
export type PublicUnavailable = BuiltToolsReadV1["publicUnavailable"];
export type PublicSetup = BuiltToolsReadV1["publicSetup"];
/* What each provider's hook is set up for; Stripe takes the whole account. */
const TARGET: Partial<Record<WebhookProviderV1, string>> = { github: "Repository, as owner/name", linear: "Team id, or empty for every public team", slack: "Slack app id", google: "Calendar, or empty for the main one", gmail: "Pub/Sub topic, as projects/name/topics/name", microsoft: "Graph resource, or empty for the inbox" };
const PROVIDERS: Record<WebhookProviderV1, string> = { generic: "Standard Webhooks", github: "GitHub", linear: "Linear", stripe: "Stripe", slack: "Slack", google: "Google", gmail: "Gmail", microsoft: "Microsoft" };
/* Linear, Stripe and Slack make the signing secret; it is pasted here. GitHub, Google and Microsoft take one Connect makes. Gmail has none. */
const PASTED: ReadonlySet<WebhookProviderV1> = new Set(["linear", "stripe", "slack"]);
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
/** Opens the Account page, where the person signs in to Enclavis. */
export const openAccount = (): void => { window.dispatchEvent(new Event("connect-account")); };

/** A webhook trigger's public address at Enclavis: on or off, who signs its calls, and the address to copy. */
export function PublicWebhook({ schedule, unavailable, setup, onChange }: { schedule: Schedule; unavailable?: PublicUnavailable; setup?: PublicSetup; onChange: (change: ScheduleChangeV1) => Promise<ScheduleChangedV1> }) {
  const on = schedule.public !== undefined;
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [provider, setProvider] = useState<WebhookProviderV1>(schedule.public?.provider ?? "generic");
  const [secret, setSecret] = useState("");
  const [shown, setShown] = useState<{ secret: string; provider: WebhookProviderV1 } | null>(null);
  const [connection, setConnection] = useState(schedule.public?.setup?.connectionId ?? "");
  const [target, setTarget] = useState(schedule.public?.setup?.target ?? "");
  const hook = schedule.public?.provider === provider ? schedule.public.setup : undefined;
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
  const setUp = () => send({ on: true, provider, ...(secret ? { secret } : {}), setup: { connection, target: target.trim() } }, `Set up at ${PROVIDERS[provider]}`);
  return (
    <>
      <div className="sched-line">
        <Switch id={id} checked={on} disabled={busy || (!on && unavailable !== undefined)} onCheckedChange={(next) => void (next ? turnOn() : send({ on: false }, `The trigger works only on ${THIS_MAC}`))} />
        <label className="k-said" htmlFor={id}>Reachable from the internet</label>
      </div>
      {unavailable ? <WarnNote role="status">{unavailable.said}</WarnNote> : null}
      {unavailable?.signIn ? <div className="note-acts"><button type="button" className="pill" onClick={openAccount}>Sign in</button></div> : null}
      {on ? (
        <>
          <div className="sched-line"><span className="k-name">Public address</span><CopyName name={schedule.public!.address} label="Copy public address" /></div>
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
          {provider === "generic" ? null : setup?.waiting.includes(provider) ? (
            <p className="k-said" role="status">Waiting for sign in setup. Until then, give {PROVIDERS[provider]} the public address by hand.</p>
          ) : (
            <>
              {hook?.state === "registered" ? <p className="k-said" role="status">Set up at {PROVIDERS[provider]}{hook.target ? ` for ${hook.target}` : ""}{hook.connectionLabel ? ` with ${hook.connectionLabel}` : ""}. Connect checks now and then that it is still there.</p> : null}
              {hook?.state === "retrying" ? <p className="k-said" role="status">Setting it up again at {PROVIDERS[provider]}.{hook.said ? ` ${hook.said}` : ""}</p> : null}
              {hook?.state === "failed" ? <WarnNote role="status">Could not set it up at {PROVIDERS[provider]}. {hook.said}</WarnNote> : null}
              {setup?.connections.length ? (
                <>
                  <div className="field">
                    <label htmlFor={`${id}-with`}>Connection to set it up with</label>
                    <Select value={connection} onValueChange={setConnection}>
                      <SelectTrigger id={`${id}-with`}><SelectValue placeholder="Pick a connection" /></SelectTrigger>
                      <SelectContent>{setup.connections.map((item) => <SelectItem key={item.connectionId} value={item.connectionId}>{item.label}</SelectItem>)}</SelectContent>
                    </Select>
                  </div>
                  {TARGET[provider] ? (
                    <div className="field">
                      <label htmlFor={`${id}-for`}>{TARGET[provider]}</label>
                      <input id={`${id}-for`} value={target} onChange={(event) => setTarget(event.target.value)} spellCheck={false} autoComplete="off" />
                    </div>
                  ) : null}
                  <div className="note-acts"><button type="button" className="pill" disabled={busy || !connection || ((provider === "github" || provider === "slack" || provider === "gmail") && !target.trim())} onClick={() => void setUp()}>{busy ? "Working" : hook ? `Set up at ${PROVIDERS[provider]} again` : `Set up at ${PROVIDERS[provider]}`}</button></div>
                </>
              ) : <p className="k-said">Add a {PROVIDERS[provider]} connection first, on Connections.</p>}
            </>
          )}
        </>
      ) : null}
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      {shown ? (
        <div className="sched-form" role="status">
          <p className="k-said">Enter this at {PROVIDERS[shown.provider]} as the webhook secret. It shows only now.</p>
          <div className="sched-line"><span className="k-name">Signing secret</span><CopyName name={shown.secret} label="Copy secret" /></div>
          <div className="note-acts"><button type="button" className="pill" onClick={() => setShown(null)}>Done</button></div>
        </div>
      ) : null}
    </>
  );
}
