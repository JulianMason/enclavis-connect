import { useState } from "react";
import { toast } from "sonner";

import type { BuiltToolDecisionV1, BuiltToolRunV1, BuiltToolsReadV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import type { ToolCallReader } from "./Activity";
import type { BuiltToolControl } from "./BuiltTools";
import { CopyName, WarnNote } from "./Note";
import { Rename } from "./Rename";
import { ago } from "./RoomWakeRows";
import { ToolSchedules, useInputForm } from "./Schedules";
import { Sheet } from "./Sheet";
import { CLASS, Code, DONE, STATE, Trial, fieldsOf, fileOf, keysOf, limitWords, plain, reachChanges, said, slugOf, type Version } from "./ToolParts";
import { DataTab } from "./ToolData";
import { ScreenTab } from "./ToolScreen";
import { FilesTab, HistoryTab, RunsTab, SkillsTab, folderDiff } from "./ToolTabs";
import { openTrust } from "./Trust";

const TABS = ["Overview", "Files", "Data", "Screen", "History", "Skills", "Schedules", "Triggers", "Runs"] as const;
type Tab = (typeof TABS)[number];
const RAN: Record<BuiltToolRunV1["status"], string> = { completed: "Done", failed: "Failed", waiting: "Waits for your answer", running: "Still running", unknown: "Did not finish cleanly" };
const asJson = "Write the input as a JSON object, such as {}.";
/* A result that is JSON reads better spread over lines. */
const spread = (text: string): string => { try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; } };

/* One run of the live version by hand, from a form built from its input, or as JSON. It runs as the harness that proposed it and asks as any call does. */
function RunByHand({ tool, control, onClose }: { tool: Version; control: BuiltToolControl; onClose: () => void }) {
  const { fields, read, formed } = useInputForm(tool.inputSchema);
  const [mode, setMode] = useState<"form" | "json">("form");
  const [json, setJson] = useState("{}");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [ran, setRan] = useState<BuiltToolRunV1 | null>(null);
  const inputOf = (): Record<string, unknown> | string => {
    if (!formed || mode === "form") return read();
    try { const parsed = JSON.parse(json) as unknown; return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : asJson; } catch { return asJson; }
  };
  const toJson = () => { const input = read(); if (typeof input !== "string") setJson(JSON.stringify(input, null, 2)); setMode("json"); };
  const run = async () => {
    const input = inputOf();
    if (typeof input === "string") { setRefused(input); return; }
    setBusy(true);
    setRefused(null);
    try { setRan(await control.run(tool.name, input)); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <>
      <section className="acct-diff sched-list" aria-label="Run">
        <h4>Run</h4>
        <div className="sched-form">
          {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
          {formed ? (
            <div className="seg" role="group" aria-label="Input as">
              <button type="button" aria-pressed={mode === "form"} onClick={() => setMode("form")}>Form</button>
              <button type="button" aria-pressed={mode === "json"} onClick={toJson}>JSON</button>
            </div>
          ) : null}
          {formed && mode === "json" ? (
            <div className="field">
              <label htmlFor="run-json">Input, as JSON</label>
              <input id="run-json" value={json} onChange={(event) => setJson(event.target.value)} spellCheck={false} autoComplete="off" />
            </div>
          ) : fields}
          <p className="k-said">{fieldsOf(tool.inputSchema) === "None" ? "It takes no input. " : ""}It runs version {tool.version} as {tool.proposerLabel} and asks as any call does.</p>
          <div className="note-acts">
            <button type="button" className="cta" disabled={busy} onClick={() => void run()}>{busy ? "Running" : ran ? "Run again" : "Run"}</button>
            <button type="button" className="pill" disabled={busy} onClick={onClose}>Close</button>
          </div>
        </div>
      </section>
      {ran ? (
        <section className="acct-diff wraps" aria-label="Result">
          <h4>Result · {RAN[ran.status]}</h4>
          <div className="note-acts">
            {ran.result === undefined ? null : <CopyName name={ran.result} label="Copy result" className="pill" />}
            {ran.reference === undefined ? null : <CopyName name={ran.reference} label="Copy reference" className="pill" />}
          </div>
          {ran.result === undefined ? null : <Code lines={plain(spread(ran.result))} />}
          <p className="k-said">{ran.message ? `${ran.message} ` : ""}Activity shows this run as By hand, as {tool.proposerLabel}.</p>
        </section>
      ) : null}
    </>
  );
}

/** One built tool: what it does and its one main action first, then its files, history, skills, schedules, triggers and runs. */
export function ToolSheet({ versions, read, control, calls, onDone, onRenamed, onClose }: { versions: readonly Version[]; read: BuiltToolsReadV1; control: BuiltToolControl; calls?: ToolCallReader; onDone: () => void; onRenamed: (name: string) => void; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>("Overview");
  const [form, setForm] = useState<"rename" | "copy" | null>(null);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const live = versions.find((item) => item.status === "live");
  const version = versions.find((item) => item.status === "proposed") ?? live ?? versions[0]!;
  const against = live !== undefined && live.version !== version.version ? live : undefined;
  const changes = against ? reachChanges(against, version) : [];
  const title = toolWords(version.name);
  const decide = async (decision: BuiltToolDecisionV1) => {
    setBusy(true);
    setRefused(null);
    try { await control.decide(version.name, version.version, decision); toast(`${title} version ${version.version} ${DONE[decision]}`); onDone(); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  const schedules = (only: "timed" | "webhook") => (
    <div className="scroll">
      <ToolSchedules tool={version.name} schema={(live ?? version).inputSchema} live={live !== undefined} schedules={read.schedules} harnesses={read.harnesses} only={only} events={read.events[version.name]} eventNames={read.eventNames} onChange={async (change) => { const changed = await control.schedule(change); onDone(); return changed; }} onTrust={async (change) => { await control.trust(change); onDone(); }} />
    </div>
  );
  const overview = (
    <div className="scroll">
      <p className="ask">{version.description}</p>
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      {form === "rename" ? <Rename name={title} hint="Its versions, schedules and Always allow move with it. Harnesses find it under the new name from their next search."
        onSave={async (words) => { try { const to = slugOf(words); await control.rename(version.name, to); toast(`${title} is now ${toolWords(to)}`); onRenamed(to); return undefined; } catch (error) { return said(error); } }}
        onCancel={() => setForm(null)} /> : null}
      {form === "copy" ? <Rename name={`${title} copy`} hint={`A copy of version ${version.version}, for ${version.proposerLabel}. It waits for you to make it live. Schedules and Always allow stay with ${title}.`}
        onSave={async (words) => { try { const added = await control.add({ name: version.name, version: version.version, to: slugOf(words) }); toast(`Made ${toolWords(added.name)}. It waits for you to make it live.`); onRenamed(added.name); return undefined; } catch (error) { return said(error); } }}
        onCancel={() => setForm(null)} /> : null}
      {running && live ? <RunByHand tool={live} control={control} onClose={() => setRunning(false)} /> : null}
      <dl className="fields">
        <div><dt>State</dt><dd>Version {version.version} · {STATE[version.status]}{against ? `. Version ${against.version} is live` : ""}</dd></div>
        <div><dt>Saved by</dt><dd>{version.savedByLabel}, {ago(version.proposedAt)}</dd></div>
        {version.message ? <div><dt>Message</dt><dd>{version.message}</dd></div> : null}
        {against ? <div><dt>Changes from version {against.version}</dt><dd className="said-value">{changes.length === 0 ? "Same reach. Only its files changed." : changes.join("\n")}</dd></div> : null}
        <div><dt>Does</dt><dd>{CLASS[version.class]}</dd></div>
        <div><dt>Can reach</dt><dd className="said-value">{version.hosts.join("\n")}</dd></div>
        {version.connections.length === 0 ? null : <div><dt>Gets keys for</dt><dd className="said-value">{keysOf(version).join("\n")}</dd></div>}
        <div><dt>Input</dt><dd className="said-value">{fieldsOf(version.inputSchema)}</dd></div>
        <div><dt>Each run</dt><dd>{limitWords(version)}</dd></div>
      </dl>
      {version.status === "proposed" ? <Trial key={version.version} version={version} control={control} /> : null}
      {version.status === "proposed" ? (
        <section className="acct-diff wraps" aria-label="What changed">
          <h4>{against ? `What changed from version ${against.version}` : "Program"}</h4>
          {against ? folderDiff(against, version).map((file) => <div key={file.path}><h4>{file.path} · {file.said}</h4><Code lines={file.lines} /></div>) : <Code lines={plain(version.source)} />}
        </section>
      ) : null}
      <section className="acct-diff sched-list" aria-label="More">
        <h4>More</h4>
        <div className="note-acts">
          {version.status === "proposed" ? <button type="button" className="pill" disabled={busy} onClick={() => void decide("decline")}>Decline</button> : null}
          {against && !running ? <button type="button" className="pill" onClick={() => setRunning(true)}>Run version {against.version}</button> : null}
          <button type="button" className="pill" disabled={busy || form !== null} onClick={() => setForm("rename")}>Rename</button>
          <button type="button" className="pill" disabled={busy || form !== null} onClick={() => setForm("copy")}>Make a copy</button>
          <button type="button" className="pill" onClick={() => void navigator.clipboard?.writeText(fileOf(version)).then(() => toast("Copied. Paste it into Bring in a tool, on this Mac or another."), () => toast("Connect could not copy. Try again."))}>Copy to share</button>
          {version.status === "live" ? <button type="button" className="pill" disabled={busy} onClick={() => void decide("retire")}>Retire</button> : null}
          <button type="button" className="a-more" onClick={() => { onClose(); openTrust(); }}>Trust settings</button>
        </div>
      </section>
    </div>
  );
  /* The one main button: decide a waiting version, run the live one, or bring a retired one back. */
  const main = version.status === "proposed" ? <button type="button" className="cta" disabled={busy} onClick={() => void decide("make_live")}>{busy ? "Working" : "Make live"}</button>
    : version.status === "live" && !running ? <button type="button" className="cta" onClick={() => setRunning(true)}>Run</button>
      : version.status === "retired" ? <button type="button" className="cta" disabled={busy} onClick={() => void decide("rollback")}>{busy ? "Working" : "Roll back to this version"}</button> : null;
  return (
    <Sheet label={title} onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>{title}</h3></div>
        <div className="tabs window" role="tablist" aria-label="Tool">
          {TABS.map((item) => <button key={item} type="button" role="tab" aria-selected={item === tab} className={`tab${item === tab ? " on" : ""}`} onClick={() => setTab(item)}>{item}</button>)}
        </div>
        {tab === "Overview" ? overview
          : tab === "Files" ? <FilesTab key={version.version} version={version} />
            : tab === "Data" ? <DataTab name={version.name} control={control} />
            : tab === "Screen" ? <ScreenTab key={version.name} name={version.name} control={control} />
            : tab === "History" ? <HistoryTab versions={versions} control={control} onDone={onDone} {...(against ? { compare: [against.version, version.version] as const } : {})} />
              : tab === "Skills" ? <SkillsTab key={versions[0]!.version} version={versions[0]!} control={control} onDone={onDone} />
                : tab === "Schedules" ? schedules("timed")
                  : tab === "Triggers" ? schedules("webhook")
                    : <RunsTab name={version.name} calls={calls} />}
        {tab === "Overview" && main ? <div className="note-acts acct-foot">{main}</div> : null}
      </div>
    </Sheet>
  );
}
