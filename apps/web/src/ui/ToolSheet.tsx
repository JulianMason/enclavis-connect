import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import type { BuiltToolDecisionV1, BuiltToolFilesV1, BuiltToolRunV1, BuiltToolsReadV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { actionWords, refusalForPerson, toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import type { ToolCallReader } from "./Activity";
import type { BuiltToolControl } from "./BuiltTools";
import { CopyName, WarnNote } from "./Note";
import { Rename } from "./Rename";
import { ago } from "./RoomWakeRows";
import { ToolSchedules, useAction, useInputForm } from "./Schedules";
import { Sheet } from "./Sheet";
import { CLASS, Code, DONE, STATE, Trial, fieldsOf, fileOf, keysOf, limitWords, plain, reachChanges, said, slugOf, useFiles, type Version } from "./ToolParts";
import { DataTab } from "./ToolData";
import { ScreenTab } from "./ToolScreen";
import { FilesTab, FolderDiff, HistoryTab, RunsTab, SkillsTab } from "./ToolTabs";
import { openScope } from "./ToolScope";
import { openTrust } from "./Trust";
import { THIS_MAC } from "../data/platform";

/* Three tabs: what it is and when it runs, what it is made of, and what it keeps. Its screen opens from its own button. */
const TABS = ["Overview", "Files", "Data"] as const;
type Tab = (typeof TABS)[number] | "Screen";
const part = (name: string, body: ReactNode) => <section className="tool-part" aria-label={name}><h4 className="a-head">{name}</h4>{body}</section>;
const RAN: Record<BuiltToolRunV1["status"], string> = { completed: "Done", failed: "Failed", waiting: "Waits for your answer", running: "Still running", unknown: "Did not finish cleanly" };
/* The connection built tools sit under, as the harness page names it. */
const BUILT_TOOLS = "Built tools";
const asJson = "Write the input as a JSON object, such as {}.";
/* A result that is JSON reads better spread over lines. */
const spread = (text: string): string => { try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; } };

/* One run of the live version by hand, from a form built from its input, or as JSON. It runs as the harness that proposed it and asks as any call does. */
function RunByHand({ tool, schema: toolSchema, actions, control, onClose }: { tool: Version; schema: string; actions: BuiltToolFilesV1["actions"]; control: BuiltToolControl; onClose: () => void }) {
  const { action, schema, pick } = useAction(actions, toolSchema);
  const { fields, read, formed } = useInputForm(schema);
  const [mode, setMode] = useState<"form" | "json">("form");
  const [json, setJson] = useState("{}");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [ran, setRan] = useState<BuiltToolRunV1 | null>(null);
  const inputOf = (): Record<string, unknown> | string => {
    if (!formed || mode === "form") return read();
    try { const parsed = JSON.parse(json) as unknown; return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : asJson; } catch { return asJson; }
  };
  // A refusal reads with the names; its code stays in Copy reference and in what the harness reads.
  const person = ran?.status === "failed" ? refusalForPerson(ran.message ?? "", { agent: tool.proposerLabel, account: BUILT_TOOLS, tool: action ? actionWords(tool.name, action) : toolWords(tool.name) }) : undefined;
  const toJson = () => { const input = read(); if (typeof input !== "string") setJson(JSON.stringify(input, null, 2)); setMode("json"); };
  const run = async () => {
    const input = inputOf();
    if (typeof input === "string") { setRefused(input); return; }
    setBusy(true);
    setRefused(null);
    try { setRan(await control.run(tool.name, input, action)); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <>
      <section className="acct-diff sched-list" aria-label="Run">
        <h4>Run</h4>
        <div className="sched-form">
          {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
          {pick}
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
          <p className="k-said">{fieldsOf(schema) === "None" ? "It takes no input. " : ""}It runs version {tool.version} as {tool.proposerLabel} and asks as any call does.</p>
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
            {person?.fix === "scope" || person?.fix === "access_ended" ? <button type="button" className="pill" onClick={() => openScope(tool.proposerAgent, BUILT_TOOLS)}>Change {tool.proposerLabel} access</button> : null}
            {ran.result === undefined ? null : <CopyName name={ran.result} label="Copy result" className="pill" />}
            {ran.reference === undefined ? null : <CopyName name={person ? `${ran.reference} ${ran.message}` : ran.reference} label="Copy reference" className="pill" />}
          </div>
          {ran.result === undefined ? null : <Code lines={plain(spread(ran.result))} />}
          <p className="k-said">{person ? `${person.text} ` : ran.message ? `${ran.message} ` : ""}Activity shows this run as By hand, as {tool.proposerLabel}.</p>
        </section>
      ) : null}
    </>
  );
}

/** One built tool: what it does, its one main action, schedules, triggers and runs first; then its files, versions and skills; then its data. */
/* What one need of the tool waits on, in a few words. */
const NEED = { named: "The tool uses it", connected: "Waits for the tool to use it", missing: "Connect it with its key" } as const;

export function ToolSheet({ versions, read, control, calls, onDone, onRenamed, onClose }: { versions: readonly Version[]; read: BuiltToolsReadV1; control: BuiltToolControl; calls?: ToolCallReader; onDone: () => void; onRenamed: (name: string) => void; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>("Overview");
  const [form, setForm] = useState<"rename" | "copy" | "share" | null>(null);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [away, setAway] = useState(false);
  const live = versions.find((item) => item.status === "live");
  const version = versions.find((item) => item.status === "proposed") ?? live ?? versions[0]!;
  const against = live !== undefined && live.version !== version.version ? live : undefined;
  const changes = against ? reachChanges(against, version) : [];
  // The input and program of the version shown, and of the live one when another version waits, come from Connect when the sheet opens.
  // The shown one is read again with the list, so a need reads Connected once its connection is added and checked.
  const shown = useFiles(control, version.name, version.version, version.status === "proposed" && !against ? ["main.js"] : undefined, undefined, read);
  const otherLive = useFiles(control, version.name, against?.version);
  const liveFiles = against ? otherLive : shown;
  const schemaOf = (got: typeof shown): string | undefined => got !== null && typeof got !== "string" ? got.inputSchema : undefined;
  const actionsOf = (got: typeof shown): BuiltToolFilesV1["actions"] => got !== null && typeof got !== "string" ? got.actions : undefined;
  const actions = actionsOf(shown);
  const needs = shown !== null && typeof shown !== "string" ? shown.needs : undefined;
  const copy = async () => {
    try {
      const folder = await control.files(version.name, version.version, "all");
      if (folder.left > 0 || folder.unlisted > 0) { toast("This tool is too big to copy here. A harness can copy it with the connect command."); return; }
      await navigator.clipboard.writeText(fileOf(version, folder));
      toast(`Copied. Paste it into Bring in a tool, on ${THIS_MAC} or another.`);
    } catch { toast("Connect could not copy. Try again."); }
  };
  const title = toolWords(version.name);
  const decide = async (decision: BuiltToolDecisionV1) => {
    setBusy(true);
    setRefused(null);
    try { await control.decide(version.name, version.version, decision); toast(`${title} version ${version.version} ${DONE[decision]}`); onDone(); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  const share = async (shared: number) => {
    setBusy(true);
    setRefused(null);
    try { await control.changeCommunity({ op: "publish", name: version.name, version: shared }); toast(`${title} version ${shared} is shared. Anyone can install it.`); setForm(null); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  const schedules = (only: "timed" | "webhook") => (
    <div className="scroll">
      {schemaOf(liveFiles) === undefined ? <p className="a-none">{typeof liveFiles === "string" ? liveFiles : "Reading the tool."}</p> : <ToolSchedules tool={version.name} schema={schemaOf(liveFiles)!} actions={actionsOf(liveFiles)} live={live !== undefined} schedules={read.schedules} left={read.schedulesLeft[version.name] ?? 0} harnesses={read.harnesses} only={only} events={read.events[version.name]} eventNames={read.eventNames} {...(read.publicUnavailable ? { publicUnavailable: read.publicUnavailable } : {})} publicSetup={read.publicSetup} onChange={async (change) => { const changed = await control.schedule(change); onDone(); return changed; }} onTrust={async (change) => { await control.trust(change); onDone(); }} />}
    </div>
  );
  const overview = (
    <div className="scroll">
      <p className="ask">{version.description}</p>
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      {form === "rename" ? <Rename name={title}
        onSave={async (words) => { try { const to = slugOf(words); await control.rename(version.name, to); toast(`${title} is now ${toolWords(to)}`); onRenamed(to); return undefined; } catch (error) { return said(error); } }}
        onCancel={() => setForm(null)} /> : null}
      {form === "copy" ? <Rename name={`${title} copy`} hint={`A copy of version ${version.version}, for ${version.proposerLabel}. It waits for you to make it live. Schedules and Always allow stay with ${title}.`}
        onSave={async (words) => { try { const added = await control.add({ name: version.name, version: version.version, to: slugOf(words) }); toast(`Made ${toolWords(added.name)}. It waits for you to make it live.`); onRenamed(added.name); return undefined; } catch (error) { return said(error); } }}
        onCancel={() => setForm(null)} /> : null}
      {form === "share" && live ? (
        <section className="acct-diff sched-list" aria-label="Share to community">
          <h4>Share to community</h4>
          <p className="k-said">{`Anyone can find and install version ${live.version} of ${title}. Connect shares its program, input and skills, with your name from Enclavis. It names the services the tool needs, so others connect their own. It never shares keys or the data the tool keeps. Connect looks for secrets first and stops if it finds one.`}</p>
          <div className="note-acts">
            <button type="button" className="cta" disabled={busy} onClick={() => void share(live.version)}>{busy ? "Working" : "Share"}</button>
            <button type="button" className="pill" disabled={busy} onClick={() => setForm(null)}>Cancel</button>
          </div>
        </section>
      ) : null}
      {running && live && schemaOf(liveFiles) !== undefined ? <RunByHand tool={live} schema={schemaOf(liveFiles)!} actions={actionsOf(liveFiles)} control={control} onClose={() => setRunning(false)} /> : null}
      <dl className="fields">
        <div><dt>State</dt><dd>Version {version.version} · {STATE[version.status]}{against ? `. Version ${against.version} is live` : ""}</dd></div>
        <div><dt>Saved by</dt><dd>{version.savedByLabel}, {ago(version.proposedAt)}</dd></div>
        {version.message ? <div><dt>Message</dt><dd>{version.message}</dd></div> : null}
        {against ? <div><dt>Changes from version {against.version}</dt><dd className="said-value">{changes.length === 0 ? "Same reach. Only its files changed." : changes.join("\n")}</dd></div> : null}
        <div><dt>Does</dt><dd>{CLASS[version.class]}</dd></div>
        {version.hosts.length === 0 ? null : <div><dt>Can reach</dt><dd className="said-value">{version.hosts.join("\n")}</dd></div>}
        {version.connections.length === 0 ? null : <div><dt>Gets keys for</dt><dd className="said-value">{keysOf(version).join("\n")}</dd></div>}
        {actions ? <>
          <div><dt>Actions</dt><dd>{actions.length}</dd></div>
          <div className="keys"><ul>{actions.map((each) => <li key={each.name} className={`k${each.class === "write" ? " out" : ""}`}>
            <span className="k-said">{toolWords(each.name)}</span><span className="k-tail">{each.description}</span><span className="k-word">{each.class === "write" ? "Changes things" : "Reads only"}</span>
          </li>)}</ul></div>
        </> : <div><dt>Input</dt><dd className="said-value">{schemaOf(shown) === undefined ? typeof shown === "string" ? shown : "Reading" : fieldsOf(schemaOf(shown)!)}</dd></div>}
        {needs ? <>
          <div><dt>Needs</dt><dd>{needs.length}</dd></div>
          <div className="keys"><ul>{needs.map((need) => <li key={need.alias}><div className="k sign-in">
            <span className="k-face"><span className="k-said">{need.name}</span><span className="k-tail">{NEED[need.state]}</span><span className={`k-word state${need.state === "missing" ? " warn" : ""}`}>{need.state === "missing" ? "Not connected" : "Connected"}</span></span>
            {need.state === "missing" ? <button type="button" className="field-act" onClick={() => { setAway(true); control.connect(need, () => { setAway(false); onDone(); }); }}>Connect {need.name}</button> : null}
          </div></li>)}</ul></div>
        </> : null}
        <div><dt>Each run</dt><dd>{limitWords(version)}</dd></div>
      </dl>
      {version.status === "proposed" && schemaOf(shown) !== undefined ? <Trial key={version.version} version={version} schema={schemaOf(shown)!} actions={actions} control={control} /> : null}
      {version.status === "proposed" ? (
        <section className="acct-diff wraps" aria-label="What changed">
          <h4>{against ? `What changed from version ${against.version}` : "Program"}</h4>
          {against ? <FolderDiff control={control} from={against} to={version} />
            : shown === null || typeof shown === "string" ? <p className="k-said">{shown ?? "Reading the program."}</p> : shown.texts["main.js"] === undefined ? <p className="k-said">The program is too big to show here.</p> : <Code lines={plain(shown.texts["main.js"])} />}
        </section>
      ) : null}
      <section className="acct-diff sched-list" aria-label="More">
        <h4>More</h4>
        <div className="note-acts">
          {version.status === "proposed" ? <button type="button" className="pill" disabled={busy} onClick={() => void decide("decline")}>Decline</button> : null}
          {against && !running ? <button type="button" className="pill" onClick={() => setRunning(true)}>Run version {against.version}</button> : null}
          <button type="button" className="pill" disabled={busy || form !== null} onClick={() => setForm("rename")}>Rename</button>
          <button type="button" className="pill" disabled={busy || form !== null} onClick={() => setForm("copy")}>Make a copy</button>
          <button type="button" className="pill" onClick={() => void copy()}>Copy to share</button>
          {live ? <button type="button" className="pill" disabled={busy || form !== null} onClick={() => setForm("share")}>Share to community</button> : null}
          {version.status === "live" ? <button type="button" className="pill" disabled={busy} onClick={() => void decide("retire")}>Retire</button> : null}
          <button type="button" className="a-more" onClick={() => { onClose(); openTrust(); }}>Edit permissions</button>
        </div>
      </section>
      {part("Schedules", schedules("timed"))}
      {part("Triggers", schedules("webhook"))}
      {part("Runs", <RunsTab name={version.name} calls={calls} />)}
    </div>
  );
  /* The one main button: decide a waiting version, run the live one, or bring a retired one back. */
  const main = version.status === "proposed" ? <button type="button" className="cta" disabled={busy} onClick={() => void decide("make_live")}>{busy ? "Working" : "Make live"}</button>
    : version.status === "live" && !running ? <button type="button" className="cta" onClick={() => setRunning(true)}>Run</button>
      : version.status === "retired" ? <button type="button" className="cta" disabled={busy} onClick={() => void decide("rollback")}>{busy ? "Working" : "Roll back"}</button> : null;
  // The add sheet takes the screen while it is open, and this one comes back when it closes.
  if (away) return null;
  return (
    <Sheet label={title} onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>{title}</h3></div>
        <div className="tabs window" role="tablist" aria-label="Tool">
          {TABS.map((item) => <button key={item} type="button" role="tab" aria-selected={item === tab} className={`tab${item === tab ? " on" : ""}`} onClick={() => setTab(item)}>{item}</button>)}
          <span className="grow" />
          <button type="button" className="btn sm" aria-pressed={tab === "Screen"} onClick={() => setTab(tab === "Screen" ? "Overview" : "Screen")}>{tab === "Screen" ? "Close screen" : "Open screen"}</button>
        </div>
        {tab === "Overview" ? overview
          : tab === "Files" ? (
            <div className="scroll">
              {part("Files", <FilesTab key={version.version} version={version} control={control} />)}
              {part("Versions", <HistoryTab versions={versions} older={read.older[version.name] ?? 0} control={control} onDone={onDone} {...(against ? { compare: [against.version, version.version] as const } : {})} />)}
              {part("Skills", <SkillsTab key={versions[0]!.version} version={versions[0]!} control={control} onDone={onDone} />)}
            </div>
          ) : tab === "Data" ? <DataTab name={version.name} control={control} />
            : <ScreenTab key={version.name} name={version.name} control={control} />}
        {tab === "Overview" && main ? <div className="note-acts acct-foot">{main}</div> : null}
      </div>
    </Sheet>
  );
}
