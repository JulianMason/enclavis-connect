import { useMemo, useState } from "react";

import type { ConnectionRecheckV1 } from "../../../../packages/connect/src/contracts/types";
import { clock, dayName } from "../data/say";
import { createControlTransport } from "../product-control";

type Said = { readonly text: string; readonly bad: boolean };

/** When Connect last asked, to the minute, with the day when it was not today. */
export const checkedWhen = (iso: string | undefined): string | undefined => {
  if (iso === undefined) return undefined;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return undefined;
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : `${dayName(at)}, ${clock(at)}`;
};

const later = (a: string | undefined, b: string | undefined): string | undefined =>
  a === undefined ? b : b === undefined ? a : Date.parse(a) >= Date.parse(b) ? a : b;

const answerSaid = (label: string, answer: ConnectionRecheckV1): Said => {
  if (answer.outcome === "answered") return { text: `${label} answered.`, bad: false };
  if (answer.outcome === "no_answer") return { text: `${label} did not answer. Check that it is running and that this Mac is online, then check again.`, bad: true };
  if (answer.outcome === "credential_rejected") return { text: `${label} did not accept its key or sign in. Check it, then check again.`, bad: true };
  return { text: [answer.cause, answer.fix].filter(Boolean).join(" ") || `Connect did not ask ${label}. Try again.`, bad: true };
};

/* One press asks a connection's service once more. The time is the service's
   last answer as Connect stored it; a check Connect could not send changes
   nothing and says why in the daemon's own words. */
export function useRecheck(connectionId: string, label: string, stored: string | undefined, failed?: "no_answer" | "credential_rejected") {
  const transport = useMemo(() => createControlTransport(), []);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  const [asked, setAsked] = useState<string | undefined>(undefined);
  const check = async () => {
    setBusy(true); setSaid(null);
    try {
      const answer = await transport.action<ConnectionRecheckV1>({ schema: "connect.control.v1", actionId: "connections.recheck", operation: "commit", input: { connectionId } });
      if (answer.lastChecked) setAsked(answer.lastChecked);
      setSaid(answerSaid(label, answer));
    } catch (error) {
      setSaid({ text: error instanceof Error && error.message.includes(" ") ? error.message : `Connect could not check ${label}. Try again. If it happens again, open the log.`, bad: true });
    } finally { setBusy(false); }
  };
  /* A failed last check says so until a new check answers, so the page never reads as fine when it is not. */
  return { busy, said: said ?? (failed && !busy ? answerSaid(label, { schema: "ConnectionRecheckV1", connectionId, outcome: failed }) : null), check, when: checkedWhen(later(stored, asked)) };
}

/** The Checked line on a connection's page: when its service last answered, and a way to ask again. */
export function ConnectionCheck({ connectionId, label, lastChecked, failed }: { connectionId: string; label: string; lastChecked?: string; failed?: "no_answer" | "credential_rejected" }) {
  const { busy, said, check, when } = useRecheck(connectionId, label, lastChecked, failed);
  return (
    <div>
      <dt>Checked</dt>
      <dd>
        {when ?? "Not yet"}
        {said ? <span className={`check-said${said.bad ? " bad" : ""}`} role="status">{said.text}</span> : null}
      </dd>
      <button type="button" className="field-act" aria-label={`Check ${label} again`} aria-busy={busy} disabled={busy} onClick={() => void check()}>
        {busy ? "Checking…" : "Check again"}
      </button>
    </div>
  );
}
