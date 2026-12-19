import { useEffect, useRef, useState } from "react";

import type { RepairDoctorV1, RepairFileV1, RepairFixV1, RepairProgressV1, RepairStepEventV1, RepairStepV1 } from "../../../../packages/connect/src/contracts/types";

import { ICONS } from "../ui/icons";
import { WarnNote } from "../ui/Note";
import { envelope } from "./change";
import type { ControlTransport } from "./types";

/* ==================== a repair, step by step ====================

   While a Repair runs, the sheet reads the steps Connect reports for it and
   shows each one as it starts, passes or fails. Every line comes from Connect:
   nothing here is timed or made up, and the bar moves only when a step is done.
   A Connect that cannot report steps leaves the sheet as it was. */

type Seen = { readonly progress: RepairProgressV1; readonly at: number };

/** The steps Connect has reported for this plan, asked again each time one changes, until the repair ends. */
export const useRepairProgress = (transport: ControlTransport, planId: string | null, settled: boolean): Seen | undefined => {
  const [seen, setSeen] = useState<Seen | undefined>(undefined);
  const answered = useRef(settled);
  answered.current = settled;
  useEffect(() => {
    setSeen(undefined);
    if (planId === null) return;
    let open = true;
    void (async () => {
      let after = 0;
      while (open) {
        let answer: RepairProgressV1;
        try { answer = await transport.action<RepairProgressV1>(envelope("agents.progress", "query", { planId, after })); }
        catch { return; }
        if (!open || answer?.schema !== "RepairProgressV1") return;
        if (answer.events.length > 0) setSeen({ progress: answer, at: Date.now() });
        /* A change refused before its repair began has no steps, so the wait ends once its answer is in. */
        /* A failed repair may wait on the owner's model, so the sheet asks until that answer is in too. */
        const thinking = answer.doctor?.state === "thinking";
        if (!thinking && (answer.ended || (answer.events.length === after && answered.current))) return;
        after = answer.events.length;
      }
    })();
    return () => { open = false; };
  }, [transport, planId]);
  return seen;
};

/** How the repair ended, from the answer to its commit. */
export type RepairEnd = { readonly ok: true; readonly after?: string } | { readonly ok: false; readonly message: string };

const SIX: readonly RepairStepV1[] = ["copy", "write", "start", "model", "tool", "check"];
const title = (step: RepairStepV1, name: string): string => ({
  copy: `Keep a copy of your ${name} settings`,
  write: "Write the Connect settings",
  start: `Start a test copy of ${name}`,
  model: "Test a model reply",
  tool: `Test that ${name} can use Connect tools`,
  check: "Check the settings file once more",
  restore: "Put your settings back",
})[step];
const stopped = (step: RepairStepV1, name: string): readonly [string, string] => ({
  copy: ["Connect could not keep a copy of your settings.", "Try again. If it happens again, restart Connect."],
  write: ["Connect could not write its settings.", "Try again. If it happens again, restart Connect."],
  start: [`The test copy of ${name} did not start.`, `Open ${name} once on its own to check that it works, then try again.`],
  model: ["The model test did not pass.", "Check that the model answers in Models, then try again."],
  tool: ["The tool test did not pass.", "Check that your tools answer in Connections, then try again."],
  check: ["The settings file changed during the tests.", `Close other ${name} windows, then try again.`],
  restore: ["Connect could not put your settings back.", "Try again. If it happens again, restart Connect."],
} as const)[step];

type Row = { readonly step: RepairStepV1; readonly state: "wait" | "run" | "done" | "fail" | "back"; readonly say?: string; readonly known?: boolean; readonly startMs?: number; readonly endMs?: number };

const rowsOf = (events: readonly RepairStepEventV1[]): Map<RepairStepV1, Row> => {
  const rows = new Map<RepairStepV1, Row>();
  for (const event of events) {
    const was = rows.get(event.step);
    if (event.state === "skipped") { rows.delete(event.step); continue; }
    const state = event.state === "started" ? "run" : event.state === "failed" ? "fail" : event.step === "restore" ? "back" : "done";
    rows.set(event.step, { step: event.step, state, ...(event.say ?? was?.say ? { say: event.say ?? was?.say } : {}), ...(event.cause ? { known: true } : {}), startMs: was?.startMs ?? event.atMs, ...(event.state === "started" ? {} : { endMs: event.atMs }) });
  }
  return rows;
};

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const clock = (ms: number): string => { const all = Math.floor(ms / 1000); return `${Math.floor(all / 60)}:${String(all % 60).padStart(2, "0")}`; };
const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const files = (count: number): string => count === 1 ? "the file" : count === 2 ? "both files" : "the files";

export function RepairProgress({ name, seen, end, onTryAgain, onApplyFix, onClose }: { name: string; seen: Seen; end: RepairEnd | undefined; onTryAgain: () => void; onApplyFix: (fix: RepairFixV1) => void; onClose: () => void }) {
  const { progress } = seen;
  const [, tick] = useState(0);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [more, setMore] = useState(false);
  const working = end === undefined;
  /* Only the clocks move between reports. */
  useEffect(() => { if (!working) return; const timer = window.setInterval(() => tick((n) => n + 1), 1000); return () => window.clearInterval(timer); }, [working]);
  const nowMs = progress.nowMs + (working ? Date.now() - seen.at : 0);
  const rows = rowsOf(progress.events);
  const skipped = new Set(progress.events.filter((event) => event.state === "skipped").map((event) => event.step));
  const six = SIX.filter((step) => !skipped.has(step));
  const failed = six.find((step) => rows.get(step)?.state === "fail");
  const state: "working" | "done" | "failed" = end === undefined ? "working" : end.ok && failed === undefined ? "done" : "failed";
  const shown = six.filter((step) => state === "working" || rows.has(step)).map((step) => rows.get(step) ?? { step, state: "wait" as const });
  const restore = rows.get("restore");
  const steps = restore ? [...shown, restore] : shown;
  const finished = six.filter((step) => rows.get(step)?.state === "done").length;
  const running = shown.find((row) => row.state === "run");
  const written = progress.events.find((event) => event.step === "write" && event.state === "done")?.files ?? [];
  const back = restore?.state === "back";

  const top = state === "done" ? <><b>Repaired.</b> {`${six.length} of ${six.length} steps done`}</>
    : state === "failed" ? <><b>{failed ? `Stopped at step ${six.indexOf(failed) + 1}.` : "Stopped."}</b>{back ? " Your settings are back as they were" : ""}</>
    : <b>{running ? title(running.step, name) : `Repairing ${name}`}</b>;
  const reached = (["model", "tool"] as const).filter((step) => rows.get(step)?.state === "done");
  const lead = state === "working" ? <p className="ask" role="status">{`Connect is putting its settings back, then testing that ${name} still reaches them. This can take up to a minute.`}</p>
    : state === "done" ? <p className="acct-note ok" role="status">{ICONS["done"]}<span><strong>{`${name} is repaired.`}</strong> {[reached.length ? `It reached your ${reached.map((step) => step === "model" ? "models" : "tools").join(" and ")} through Connect.` : "Connect wrote its settings.", end?.ok ? end.after : undefined].filter(Boolean).join(" ")}</span></p>
    : failed === undefined ? <WarnNote role="alert">{end?.ok === false ? end.message : "Connect stopped the repair."}</WarnNote>
    : <WarnNote role="alert"><strong>{stopped(failed, name)[0]}</strong> {[rows.get(failed)?.say, back ? `Connect put ${files(written.length)} back, so ${name} works as it did before.` : restore?.say, rows.get(failed)?.known ? undefined : stopped(failed, name)[1]].filter(Boolean).join(" ")}</WarnNote>;
  const doctor = state === "failed" ? progress.doctor : undefined;
  const proposed = doctor?.state === "proposed" ? doctor.fix : undefined;
  const failedRow = failed === undefined ? undefined : rows.get(failed);
  const details = [
    failedRow?.startMs !== undefined && failedRow.endMs !== undefined ? `Step ${six.indexOf(failedRow.step) + 1} ran for ${seconds(failedRow.endMs - failedRow.startMs).replace(" s", " seconds")}.` : undefined,
    back && restore?.endMs !== undefined && written.length ? `Connect put back ${written.map((file) => nameOf(file.path)).join(" and ")} at ${new Date(seen.at - (progress.nowMs - restore.endMs)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.` : undefined,
    "To send what happened, export diagnostics from Settings.",
  ].filter((line): line is string => line !== undefined);

  return <>
    {lead}
    {doctor ? <DoctorNote name={name} doctor={doctor} /> : null}
    <section className="scroll">
      <div className={`rp-progress${state === "failed" ? " off" : ""}`} role="progressbar" aria-valuemin={0} aria-valuemax={six.length} aria-valuenow={finished} aria-label={`${finished} of ${six.length} steps done`}>
        <div className="rp-progress-top"><span>{top}</span><span>{state === "working" ? `${finished} of ${six.length} done · ${clock(nowMs)}` : clock(nowMs)}</span></div>
        <div className="rp-bar"><i style={{ width: `${six.length ? (finished / six.length) * 100 : 0}%` }} /></div>
      </div>
      <ol className="rp-steps" aria-live="polite">{steps.map((row) => {
        const what = title(row.step, name);
        const mark = row.state === "done" || row.state === "back" ? ICONS["done"] : row.state === "fail" ? ICONS["warn"] : row.state === "run" ? <span className="spin" aria-hidden="true" /> : <span className="wait" />;
        const said = row.state === "run" ? "Working" : row.state === "fail" ? "Did not pass" : row.state === "wait" ? "Waiting" : "Done";
        const time = row.startMs === undefined ? "" : seconds((row.endMs ?? nowMs) - row.startMs);
        return <li key={row.step} className={`rp-step ${row.state === "back" ? "rp-back" : row.state}${row.step === "restore" ? " enter" : ""}`} aria-label={`${what}. ${said}`}>
          <span className="rp-mark">{mark}</span>
          <span className="rp-what">{what}{row.say ? <span className="rp-say">{row.say}</span> : null}</span>
          <span className="rp-time">{time}</span>
        </li>;
      })}</ol>
      {written.length ? <>
        <p className="rp-files-head">Files Connect changes</p>
        <ul className="rp-files">{written.map((file, at) => {
          const open = opened[file.path] ?? (state === "working" && at === 0);
          return <li key={file.path} className="rp-file">
            <button type="button" className="rp-file-face" aria-expanded={open} onClick={() => setOpened((now) => ({ ...now, [file.path]: !open }))}>
              <span className={`twist${open ? " open" : ""}`}>{ICONS["twist"]}</span>
              <span className="rp-path"><span className="dir">{file.path.slice(0, file.path.length - nameOf(file.path).length)}</span>{nameOf(file.path)}</span>
              <span className={`rp-state${back ? " rp-back" : ""}`}>{fileSay(file, back)}</span>
            </button>
            {open ? <Diff file={file} /> : null}
          </li>;
        })}</ul>
      </> : null}
      {state === "failed" && more ? <ul className="lines rp-more" id="rp-more">{details.map((line) => <li key={line}>{line}</li>)}</ul> : null}
    </section>
    <div className="note-acts">
      {state === "working" ? <><button className="cta" type="button" aria-busy="true" disabled><span className="spin" aria-hidden="true" />Repairing…</button><button className="pill" type="button" disabled>Cancel</button></>
        : state === "failed" ? <>{proposed ? <button className="cta" type="button" data-first="" onClick={() => onApplyFix(proposed)}>Apply the fix</button> : <button className="cta" type="button" data-first="" onClick={onTryAgain}>Try again</button>}<button className="pill" type="button" aria-expanded={more} aria-controls="rp-more" onClick={() => setMore(!more)}><span className="swap"><span>Show details</span><span>Hide details</span></span></button><button className="pill" type="button" onClick={onClose}>Close</button></>
        : <button className="cta" type="button" data-first="" onClick={onClose}>Done</button>}
    </div>
  </>;
}

/** What the owner's model said about the failed repair. Connect makes the fix only when the owner presses Apply. */
function DoctorNote({ name, doctor }: { name: string; doctor: RepairDoctorV1 }) {
  if (doctor.state === "thinking") return <p className="ask" role="status"><span className="spin" aria-hidden="true" /> Connect is asking your model how to fix this.</p>;
  if (doctor.state !== "proposed") return <p className="ask" role="status">{doctor.why}</p>;
  const fix = doctor.fix === "new_pass" ? `Give ${name} a new pass, then test it again.` : `Repair ${name} again.`;
  return <p className="ask" role="status"><strong>Your model proposes a fix.</strong> {[fix, doctor.why].filter(Boolean).join(" ")}</p>;
}

const fileSay = (file: RepairFileV1, back: boolean) => back ? "Put back as it was"
  : file.fresh ? <span className="rp-add">{`New file, ${file.added} ${file.added === 1 ? "line" : "lines"}`}</span>
  : <span><span className="rp-add">{`${file.added} added`}</span>, <span className="rp-del">{`${file.removed} removed`}</span></span>;

/** One file's change, line by line, as Connect wrote it. Connect hides every secret before it sends a line. */
function Diff({ file }: { file: RepairFileV1 }) {
  return <div className="rp-diff">{file.lines.map((line, at) => <div key={at} className={`rp-line${line.kind === "same" ? "" : ` rp-${line.kind}`}`}>
    <span className="n">{file.excerpt ? "" : line.line}</span>
    <span className="g" {...(line.kind === "same" ? {} : { role: "img", "aria-label": line.kind === "add" ? "Added" : "Removed" })}>{line.kind === "add" ? ICONS["plus"] : line.kind === "del" ? ICONS["minus"] : null}</span>
    <code title={line.text}>{line.text}</code>
  </div>)}</div>;
}
