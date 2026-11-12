import { useEffect, useState } from "react";

import { versionLabel } from "./plain";
import type { ControlTransport, ProductControlEnvelope } from "./types";

/* The shapes the Updater answers with. They live behind the daemon's private
   boundary, so the parts this sheet reads are written out here. */
type Ready = { readonly status: "ready"; readonly planId: string; readonly planDigest: string; readonly fromVersion: string; readonly toVersion: string; readonly checks: readonly string[] };
type AppUpdatePlanV1 = Ready | { readonly status: "unavailable" | "current"; readonly reason: string; readonly installedVersion?: string };
type AppUpdateResultV1 = { readonly status: "applied" | "rolled_back" | "failed"; readonly message: string };
type Stage =
  | { readonly at: "checking" } | { readonly at: "applying" } | { readonly at: "restarting" }
  | { readonly at: "plan"; readonly plan: AppUpdatePlanV1 }
  | { readonly at: "done"; readonly result: AppUpdateResultV1 }
  | { readonly at: "lost"; readonly message: string; readonly again?: "restart" };

const envelope = (operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): ProductControlEnvelope => ({ schema: "connect.control.v1", actionId: "product.update", operation, input });
/** Two builds of one version read the same once cleaned, so they keep their full names. */
const versions = (plan: Ready): [string, string] => versionLabel(plan.fromVersion) === versionLabel(plan.toVersion)
  ? [plan.fromVersion, plan.toVersion] : [versionLabel(plan.fromVersion), versionLabel(plan.toVersion)];

/** Check, review, update, then restart. Nothing is replaced until the owner says Update. */
export function ProductUpdate({ transport, onDone, onRestarted }: { transport: ControlTransport; onDone: () => void; onRestarted?: (health: "Ready" | "Stopped") => void }) {
  const [stage, setStage] = useState<Stage>({ at: "checking" });
  const fail = (error: unknown) => setStage({ at: "lost", message: error instanceof Error ? error.message : "Connect could not check for an update. Try again." });

  const check = () => {
    setStage({ at: "checking" });
    transport.action<AppUpdatePlanV1>(envelope("prepare", {})).then((plan) => setStage({ at: "plan", plan }), fail);
  };
  useEffect(check, [transport]);

  const decide = async (plan: Ready, decision: "approve" | "deny") => {
    if (decision === "approve") setStage({ at: "applying" });
    try {
      const result = await transport.action<AppUpdateResultV1>(envelope("commit", { planId: plan.planId, planDigest: plan.planDigest, decision }));
      if (decision === "deny") { onDone(); return; }
      setStage({ at: "done", result });
    } catch (error) { if (decision === "deny") onDone(); else fail(error); }
  };
  const restart = async () => {
    setStage({ at: "restarting" });
    try {
      const answer = await transport.action<{ terminal?: string; status?: string }>({ schema: "connect.control.v1", actionId: "product.lifecycle", operation: "commit", input: { action: "restart" } });
      onRestarted?.(answer.terminal === "stopped" ? "Stopped" : "Ready");
      if (answer.status !== "failed") { onDone(); return; }
      setStage(answer.terminal === "stopped"
        ? { at: "lost", message: "Connect did not come back. Start Connect again. Your setup is safe." }
        : { at: "lost", message: "Connect could not restart. The update is installed and starts the next time Connect opens.", again: "restart" });
    } catch (error) { fail(error); }
  };

  const working = (text: string) => <p className="working" role="status" aria-live="polite"><span className="beat" />{text}</p>;
  const close = (word = "Close") => <button className="pill" type="button" onClick={onDone}>{word}</button>;
  const body = () => {
    if (stage.at === "checking") return working("Checking for an update");
    if (stage.at === "applying") return working("Installing the update. This can take a minute.");
    if (stage.at === "restarting") return working("Restarting Connect");
    if (stage.at === "lost") return <><p className="acct-note warn">{stage.message}</p><div className="note-acts"><button className="cta" type="button" onClick={() => void (stage.again === "restart" ? restart() : check())}>Try again</button>{close()}</div></>;
    if (stage.at === "done") {
      const applied = stage.result.status === "applied";
      return <>
        <p className={applied ? "ask" : "acct-note warn"} role="status">{stage.result.message}</p>
        <div className="note-acts">{applied ? <button className="cta" type="button" onClick={() => void restart()}>Restart</button> : null}{close(applied ? "Later" : "Close")}</div>
      </>;
    }
    const { plan } = stage;
    if (plan.status !== "ready") {
      const current = plan.status === "current";
      return <>
        <p className="ask" role="status">{current ? "Connect is up to date." : plan.reason}</p>
        {plan.installedVersion ? <p className="field-note">You have version {versionLabel(plan.installedVersion)}.</p> : null}
        <div className="note-acts">{close("Done")}</div>
      </>;
    }
    const [from, to] = versions(plan);
    return <>
      <p className="ask">Version {to} is ready. You have version {from}. Your setup and data stay as they are.</p>
      <ul className="lines">{plan.checks.map((line) => <li key={line}>{line}</li>)}</ul>
      <div className="note-acts">
        <button className="cta" type="button" onClick={() => void decide(plan, "approve")}>Update</button>
        <button className="pill" type="button" onClick={() => void decide(plan, "deny")}>Not now</button>
      </div>
    </>;
  };

  return <div className="panel" aria-label="Updates">
    <div className="body-top"><h3>Updates</h3></div>
    <section className="scroll">{body()}</section>
  </div>;
}
