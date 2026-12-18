import { useEffect, useRef, useState } from "react";

import { WarnNote } from "../ui/Note";
import { useOnce } from "../ui/use-once";
import type { ControlTransport, LifecycleAcceptedV1, ProductControlEnvelope } from "./types";

/* The shapes the Updater answers with. They live behind the daemon's private
   boundary, so the parts this sheet reads are written out here. */
type Ready = { readonly status: "ready"; readonly planId: string; readonly planDigest: string; readonly fromVersion: string; readonly toVersion: string; readonly checks: readonly string[] };
type AppUpdatePlanV1 = Ready | { readonly status: "unavailable" | "current"; readonly reason: string; readonly reasonCode?: string; readonly installedVersion?: string };
type AppUpdateResultV1 = { readonly status: "applied" | "rolled_back" | "failed" | "rejected"; readonly message?: string; readonly reason?: string };

/* The causes this sheet words for itself: what happened, what to do, and a
   code to quote. Any other cause keeps the Updater's own sentence. A declined
   update closes the sheet, so it needs no words here. */
interface Said { readonly what: string; readonly todo: string; readonly code: string }
const SAID: Readonly<Record<string, Said>> = {
  update_address_insecure: { what: "This build of Connect has an update address that does not use HTTPS, so it does not check for updates.", todo: "Install the newest Connect from the Enclavis website. That build checks for updates over HTTPS.", code: "CONNECT_UPDATE_ADDRESS" },
  download_insecure: { what: "The update list points to a download that does not use HTTPS, so Connect did not download it.", todo: "Check for updates again later. If this happens again, install the newest Connect from the Enclavis website.", code: "CONNECT_UPDATE_DOWNLOAD" },
  plan_withdrawn: { what: "A newer update check replaced this one, so Connect did not install from it. Nothing changed.", todo: "Check for updates again.", code: "CONNECT_UPDATE_REPLACED" },
};
const saidNote = (said: Said) => <WarnNote role="status"><strong>{said.what}</strong> {said.todo}<span className="unavailable-code">{said.code}</span></WarnNote>;
type Stage =
  | { readonly at: "checking" } | { readonly at: "applying" } | { readonly at: "restarting" }
  | { readonly at: "plan"; readonly plan: AppUpdatePlanV1 }
  | { readonly at: "done"; readonly result: AppUpdateResultV1 }
  | { readonly at: "lost"; readonly message: string; readonly again?: "restart" };

const envelope = (operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): ProductControlEnvelope => ({ schema: "connect.control.v1", actionId: "product.update", operation, input });

/** Check, review, update, then restart. Nothing is replaced until the owner says Update. */
export function ProductUpdate({ transport, onDone }: { transport: ControlTransport; onDone: () => void }) {
  const [stage, setStage] = useState<Stage>({ at: "checking" });
  const installed = useRef<string | undefined>(undefined);
  const { working: pressing, once } = useOnce();
  const fail = (fallback: string) => (error: unknown) => setStage({ at: "lost", message: error instanceof Error ? error.message : fallback });

  const check = () => {
    setStage({ at: "checking" });
    return transport.action<AppUpdatePlanV1>(envelope("prepare", {})).then((plan) => setStage({ at: "plan", plan }), fail("Connect did not answer, so it could not check for an update. Try again. If it happens again, restart Connect."));
  };
  useEffect(() => { void check(); }, [transport]);

  const decide = async (plan: Ready, decision: "approve" | "deny") => {
    if (decision === "approve") setStage({ at: "applying" });
    try {
      const result = await transport.action<AppUpdateResultV1>(envelope("commit", { planId: plan.planId, planDigest: plan.planDigest, decision }));
      if (decision === "deny") { onDone(); return; }
      if (result.status === "applied") installed.current = plan.toVersion;
      setStage({ at: "done", result });
    } catch (error) { if (decision === "deny") onDone(); else fail("Connect stopped answering while it installed the update. Check for updates again to see whether it finished.")(error); }
  };
  const restart = async () => {
    setStage({ at: "restarting" });
    try {
      const answer = await transport.action<LifecycleAcceptedV1>({ schema: "connect.control.v1", actionId: "product.lifecycle", operation: "commit", input: { action: "restart" } });
      if (answer.schema === "LifecycleAcceptedV1" && answer.action === "restart" && answer.status !== "failed" && answer.terminal === "ready") {
        const actual = (await transport.status()).product.daemon.diagnostics.version;
        if (installed.current && actual === installed.current) {
          // The same signing identity can keep the old window's seat across a daemon restart.
          try {
            if (!transport.service) throw new Error("No desktop window");
            await transport.service.relaunch();
            onDone();
          } catch { setStage({ at: "lost", message: `The service is running version ${actual}. Quit Connect and open it again to reload the window.` }); }
          return;
        }
        setStage({ at: "lost", message: `The service is running version ${actual}. Check the saved versions before switching to ${installed.current}.` });
        return;
      }
      setStage(answer.terminal === "stopped"
        ? { at: "lost", message: "The service stopped. Open Connect again and check which version starts." }
        : { at: "lost", message: "Connect could not confirm the new version is running. Check the service version before trying again.", again: "restart" });
    } catch { setStage({ at: "lost", message: "Connect did not answer after the restart. Check the service version before trying again.", again: "restart" }); }
  };

  const working = (text: string) => <p className="working" role="status" aria-live="polite"><span className="beat" />{text}</p>;
  const close = (word = "Close") => <button className="pill" type="button" onClick={onDone}>{word}</button>;
  const body = () => {
    if (stage.at === "checking") return working("Checking for an update");
    if (stage.at === "applying") return working("Installing the update. This can take a minute.");
    if (stage.at === "restarting") return working("Restarting Connect");
    if (stage.at === "lost") return <><WarnNote>{stage.message}</WarnNote><div className="note-acts"><button className="cta" type="button" disabled={pressing} onClick={() => once(stage.again === "restart" ? restart : check)}>Try again</button>{close()}</div></>;
    if (stage.at === "done") {
      const applied = stage.result.status === "applied";
      const said = stage.result.reason === undefined ? undefined : SAID[stage.result.reason];
      /* An update that did not start, because another was being applied or Connect no longer holds this check, is checked for again from here. */
      const again = !applied && stage.result.status !== "rolled_back" && stage.result.reason !== "owner_denied";
      return <>
        {applied ? <p className="ask" role="status">{stage.result.message}</p> : said ? saidNote(said) : <WarnNote role="status">{stage.result.message ?? "Connect no longer holds this update check, so nothing changed. Check for updates again."}</WarnNote>}
        <div className="note-acts">{applied ? <button className="cta" type="button" disabled={pressing} onClick={() => once(restart)}>Restart</button> : again ? <button className="cta" type="button" disabled={pressing} onClick={() => once(check)}>Check again</button> : null}{close(applied ? "Later" : "Close")}</div>
      </>;
    }
    const { plan } = stage;
    if (plan.status !== "ready") {
      const current = plan.status === "current";
      const said = plan.reasonCode === undefined ? undefined : SAID[plan.reasonCode];
      return <>
        {said ? saidNote(said) : <p className="ask" role="status">{current ? "Connect is up to date." : plan.reason}</p>}
        {plan.installedVersion ? <p className="field-note">You have version {plan.installedVersion}.</p> : null}
        <div className="note-acts">{close("Done")}</div>
      </>;
    }
    const { fromVersion: from, toVersion: to } = plan;
    return <>
      <p className="ask">Version {to} is ready. You have version {from}. Connect saves a copy of the app and database before replacing the app.</p>
      <ul className="lines">{plan.checks.map((line) => <li key={line}>{line}</li>)}</ul>
      <div className="note-acts">
        <button className="cta" type="button" disabled={pressing} onClick={() => once(() => decide(plan, "approve"))}>Update</button>
        <button className="pill" type="button" disabled={pressing} onClick={() => once(() => decide(plan, "deny"))}>Not now</button>
      </div>
    </>;
  };

  return <div className="panel" aria-label="Updates">
    <div className="body-top"><h3>Updates</h3></div>
    <section className="scroll">{body()}</section>
  </div>;
}
