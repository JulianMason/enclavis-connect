import { useEffect, useRef, useState } from "react";

import type { ConnectionSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { WarnNote } from "../ui/Note";
import { plain } from "./plain";
import type { ControlTransport } from "./types";

/** A plan sign in that went to the browser. The plan stays here so Connect can finish it. */
export type SignInWaiting = { readonly actionId: "connections.add" | "connections.reauthorize"; readonly planId: string; readonly planDigest: string; readonly label: string; readonly connectionId?: string };
type Stage = { readonly at: "waiting" | "finishing" | "connected" | "ended" } | { readonly at: "failed"; readonly message: string };
type Answer = { readonly status?: unknown; readonly reason?: unknown; readonly authorizationUrl?: unknown };

/* A new connection is finished when its row says the browser sign in worked. A
   sign in again has no row of its own, so it asks the plan itself on a beat;
   that answer only reads and opens nothing. */
export function SignInWait({ title, waiting, connections, transport, refresh, onDone }: { title: string; waiting: SignInWaiting; connections: ConnectionSnapshotV1 | undefined; transport: ControlTransport; refresh: () => Promise<void>; onDone: () => void }) {
  const [stage, setStage] = useState<Stage>({ at: "waiting" });
  const [busy, setBusy] = useState(false);
  const adding = waiting.actionId === "connections.add";
  const entry = adding ? connections?.pendingAuthorizations?.find((item) => item.planId === waiting.planId) : undefined;
  const seen = useRef(false);
  const connectionId = useRef(waiting.connectionId);
  if (entry) { seen.current = true; connectionId.current = entry.connectionId; }
  const model = connections?.models.find((item) => item.connectionId === connectionId.current);
  const label = entry?.label ?? model?.label ?? waiting.label;

  const commit = (decision: "approve" | "deny") => transport.action<Answer>({ schema: "connect.control.v1", actionId: waiting.actionId, operation: "commit", input: { planId: waiting.planId, planDigest: waiting.planDigest, decision } });
  const failed = (reason: unknown) => setStage({ at: "failed", message: reason instanceof Error ? reason.message : plain(typeof reason === "string" ? reason : "apply_failed") });
  const answered = async (answer: Answer): Promise<boolean> => {
    if (answer.status === "authorization_pending") return false;
    await refresh();
    if (answer.status === "applied") setStage({ at: "connected" }); else failed(answer.reason);
    return true;
  };
  const finish = async () => {
    setStage({ at: "finishing" });
    try { if (!await answered(await commit("approve"))) setStage({ at: "waiting" }); } catch (error) { failed(error); }
  };
  const reopen = async () => {
    setBusy(true);
    try {
      const answer = await commit("approve");
      if (answer.status === "authorization_pending" && typeof answer.authorizationUrl === "string") await transport.openAuthorization(answer.authorizationUrl);
      else await answered(answer);
    } catch (error) { failed(error); } finally { setBusy(false); }
  };
  const cancel = async () => {
    setBusy(true);
    try { await commit("deny"); await refresh(); onDone(); } catch (error) { failed(error); } finally { setBusy(false); }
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
  const button = (word: string, run: () => void, kind = "pill") => <button className={kind} type="button" disabled={busy} onClick={run}>{word}</button>;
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
        {adding ? button("Try again", () => void finish(), "cta") : null}
        {adding ? button("Remove", () => void cancel()) : button("Close", onDone)}
      </div>
    </>;
    return <>
      {working(entry?.state === "authorized" ? `You signed in. Connect is finishing ${label}.` : "Waiting for you to sign in.")}
      <p className="ask">Sign in on the page that opened in your browser. Connect then finishes the setup by itself. You can close this.</p>
      <div className="note-acts">
        {button("Open the sign in page again", () => void reopen(), "cta")}
        {button("Cancel sign in", () => void cancel())}
      </div>
    </>;
  };

  return <div className="panel" aria-label={title}>
    <div className="body-top"><h3>{title}</h3></div>
    <section className="scroll">{body()}</section>
  </div>;
}
