import { useEffect, useRef, useState } from "react";

import type { ConnectionSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { CopyName, WarnNote } from "../ui/Note";
import { useOnce } from "../ui/use-once";
import { plain } from "./plain";
import { mayHaveRun } from "./transport";
import type { ControlTransport } from "./types";

/** A plan sign in that went to the browser. The plan stays here so Connect can finish it. */
export type SignInWaiting = { readonly actionId: "connections.add" | "connections.add_tool_source" | "connections.reauthorize"; readonly planId: string; readonly planDigest: string; readonly label: string; readonly connectionId?: string; /** The sign in page, when the browser did not open it. */ readonly missed?: string };
type Decision = "approve" | "deny";
type Stage = { readonly at: "waiting" | "finishing" | "connected" | "ended" } | { readonly at: "failed"; readonly message: string; readonly replan: boolean; /** Sent and not answered, so sending it again reads the answer Connect kept. */ readonly resend?: Decision };
type Answer = { readonly status?: unknown; readonly reason?: unknown; readonly detail?: unknown; readonly authorizationUrl?: unknown };
/* A plan that ran out, one a newer sign in replaced, or one Connect no longer holds changed nothing, so only a new plan goes on. */
const REPLAN = ["plan_expired", "generation_conflict", "invalid_confirmation"];

/* A new connection is finished when its row says the browser sign in worked. A
   sign in again has no row of its own, so it asks the plan itself on a beat;
   that answer only reads and opens nothing. */
/* A sign in through an app the owner typed leads back to its details when it fails or they stop it, so a mistyped one is changed, not kept. */
export function SignInWait({ title, waiting, connections, transport, refresh, onDone, onPlanAgain, onBack }: { title: string; waiting: SignInWaiting; connections: ConnectionSnapshotV1 | undefined; transport: ControlTransport; refresh: () => Promise<void>; onDone: () => void; onPlanAgain: () => unknown; onBack?: () => void }) {
  const [stage, setStage] = useState<Stage>({ at: "waiting" });
  const { working: busy, once } = useOnce();
  const [missed, setMissed] = useState(waiting.missed);
  const adding = waiting.actionId === "connections.add";
  const entry = adding ? connections?.pendingAuthorizations?.find((item) => item.planId === waiting.planId) : undefined;
  const seen = useRef(false);
  const connectionId = useRef(waiting.connectionId);
  if (entry) { seen.current = true; connectionId.current = entry.connectionId; }
  const model = connections?.models.find((item) => item.connectionId === connectionId.current);
  const label = entry?.label ?? model?.label ?? waiting.label;

  const commit = (decision: Decision) => transport.action<Answer>({ schema: "connect.control.v1", actionId: waiting.actionId, operation: "commit", input: { planId: waiting.planId, planDigest: waiting.planDigest, decision } });
  const failed = (reason: unknown, detail?: unknown, decision: Decision = "approve") => setStage({ at: "failed", message: reason instanceof Error ? reason.message : typeof detail === "string" ? detail : plain(typeof reason === "string" ? reason : "apply_failed"), replan: !adding && REPLAN.includes(String(reason)), ...(mayHaveRun(reason) ? { resend: decision } : {}) });
  const answered = async (answer: Answer): Promise<boolean> => {
    if (answer.status === "authorization_pending") return false;
    await refresh();
    if (answer.status === "applied") setStage({ at: "connected" }); else failed(answer.reason, answer.detail);
    return true;
  };
  const finish = async () => {
    setStage({ at: "finishing" });
    try { if (!await answered(await commit("approve"))) setStage({ at: "waiting" }); } catch (error) { failed(error); }
  };
  const reopen = async () => {
    try {
      const answer = await commit("approve");
      if (answer.status === "authorization_pending" && typeof answer.authorizationUrl === "string") setMissed(await transport.openAuthorization(answer.authorizationUrl).catch(() => false) ? undefined : answer.authorizationUrl);
      else await answered(answer);
    } catch (error) { failed(error); }
  };
  const cancel = async () => {
    try { await commit("deny"); await refresh(); (onBack ?? onDone)(); } catch (error) { failed(error, undefined, "deny"); }
  };

  useEffect(() => {
    if (stage.at !== "waiting" || !adding) return;
    if (entry?.state === "authorized") void finish();
    else if (entry === undefined && seen.current) setStage({ at: model ? "connected" : "ended" });
  }, [stage.at, entry?.state, entry === undefined, model === undefined]);
  useEffect(() => {
    if (stage.at !== "waiting" || adding) return;
    let asking = false;
    const beat = window.setInterval(() => {
      if (asking) return;
      asking = true;
      commit("approve").then(answered, failed).finally(() => { asking = false; });
    }, 3_000);
    return () => window.clearInterval(beat);
  }, [stage.at]);

  const working = (text: string) => <p className="working" role="status" aria-live="polite"><span className="beat" />{text}</p>;
  const button = (word: string, run: () => unknown, kind = "pill") => <button className={kind} type="button" disabled={busy} onClick={() => once(run)}>{word}</button>;
  const body = () => {
    if (stage.at === "finishing") return working(`You signed in. Connect is checking ${label} and getting its models.`);
    if (stage.at === "connected") {
      const models = model?.detail?.models ?? [];
      return <>
        <p className="ask" role="status">{models.length ? `${label} is connected. Your harnesses can use these models.` : `${label} is connected.`}</p>
        {models.length ? <ul className="lines">{models.map((item) => <li key={item.operationKey}>{item.label}</li>)}</ul> : null}
        <div className="note-acts">{button("Done", onDone, "cta")}</div>
      </>;
    }
    if (stage.at === "ended") return <>
      <WarnNote role="status">The sign in stopped before it was done. Connect removed it. Add {label} again to start a new sign in.</WarnNote>
      <div className="note-acts">{button("Close", onDone)}</div>
    </>;
    if (stage.at === "failed") return <>
      <WarnNote role="alert">{stage.message}</WarnNote>
      <div className="note-acts">
        {stage.resend === "deny" ? button("Try again", cancel, "cta") : adding || stage.resend ? button("Try again", finish, "cta") : stage.replan ? button("Plan again", onPlanAgain, "cta") : onBack ? button("Change the app details", cancel, "cta") : null}
        {adding && stage.resend !== "deny" ? button("Remove", cancel) : button("Close", onDone)}
      </div>
    </>;
    return <>
      {working(entry?.state === "authorized" ? `You signed in. Connect is finishing ${label}.` : "Waiting for you to sign in.")}
      {missed ? <WarnNote role="alert" fix={<CopyName name={missed} label="Copy link" className="pill" />}>Your browser did not open.</WarnNote> : <p className="ask">Sign in on the page that opened in your browser. You can close this.</p>}
      <div className="note-acts">
        {button(missed ? "Open again" : "Open the sign in page again", reopen, "cta")}
        {button("Cancel sign in", cancel)}
      </div>
    </>;
  };

  return <div className="panel" aria-label={title}>
    <div className="body-top"><h3>{title}</h3></div>
    <section className="scroll">{body()}</section>
  </div>;
}
