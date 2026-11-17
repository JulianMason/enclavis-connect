import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";

import type { BuiltToolDecisionV1, BuiltToolFileV1, BuiltToolsReadV1, EventHookChangedV1, EventHookChangeV1, EventHooksReadV1, ScheduleChangedV1, ScheduleChangeV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import { CopyName, WarnNote } from "./Note";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { ago, plural } from "./RoomWakeRows";
import { PastRuns, ToolSchedules, nextRun, useInputForm } from "./Schedules";
import { Rename } from "./Rename";
import { Sheet } from "./Sheet";
import { openTrust } from "./Trust";
import type { TrustChangeV1 } from "../../../../packages/connect/src/contracts/trust-types";

/** Reads every built tool version, and applies the owner's decision on one. A refusal throws with Connect's reason. */
export interface BuiltToolControl {
  read(): Promise<BuiltToolsReadV1>;
  decide(name: string, version: number, decision: BuiltToolDecisionV1): Promise<void>;
  /** Adds a copy of one version under a new name, or a tool from a shared file for one harness. It waits for the person's own Make live. */
  add(from: { name: string; version: number; to: string } | { text: string; agentId: string }): Promise<{ name: string; version: number }>;
  /** Renames a tool and everything that names it. A refusal throws with Connect's reason. */
  rename(name: string, to: string): Promise<void>;
  schedule(change: ScheduleChangeV1): Promise<ScheduleChangedV1>;
  /** Runs a version that waits for review once, as the harness that proposed it. It never makes the version live. */
  trial(name: string, version: number, input: Record<string, unknown>): Promise<void>;
  /** Addresses that receive signed events, each with its delivery log. */
  events(): Promise<EventHooksReadV1>;
  changeEvents(change: EventHookChangeV1): Promise<EventHookChangedV1>;
  /** One trust change, such as whether one schedule asks before each run. */
  trust(change: TrustChangeV1): Promise<void>;
}
type Version = BuiltToolsReadV1["tools"][number];
type Line = { kind: "add" | "del" | "same"; text: string };

const STATE: Record<Version["status"], string> = { proposed: "Waits for you", live: "Live", declined: "Declined", retired: "Retired" };
const CLASS: Record<Version["class"], string> = { read: "Reads only", write: "Changes things, after you allow each call" };
const SPOT = { header: "header", query: "query value", body: "body field" } as const;
const DONE: Record<BuiltToolDecisionV1, string> = { make_live: "is live", decline: "is declined", rollback: "is back", retire: "is retired" };
const MARK: Record<Line["kind"], string> = { add: "+", del: "-", same: " " };
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";

const fieldsOf = (schema: string): string => {
  try {
    const parsed = JSON.parse(schema) as { properties?: Record<string, { type?: string }>; required?: string[] };
    const names = Object.entries(parsed.properties ?? {}).map(([name, field]) => `${name}${field.type ? ` (${field.type})` : ""}${parsed.required?.includes(name) ? "" : ", optional"}`);
    return names.length === 0 ? "None" : names.join("\n");
  } catch { return "None"; }
};
const labelOf = (version: Version, alias: string): string => version.connectionLabels[alias] ?? "Removed connection";
const keysOf = (version: Version): string[] => version.connections.map((use) => `${use.alias}: ${labelOf(version, use.alias)}, in the ${use.placement.name} ${SPOT[use.placement.in]}`);

/* One run's limits in words: time and sends, and how many calls the harness may run at once when the person set that. */
const limitWords = (version: Version): string => {
  const { minutes, sends, steps, running } = version.limits;
  const time = minutes >= 1440 ? plural(Math.round(minutes / 1440), "day") : plural(minutes, "minute");
  return `${steps ? "Runs in steps for up to" : "Stops after"} ${time} or ${sends.toLocaleString("en")} sends.${running === undefined ? "" : ` ${version.proposerLabel} may run ${plural(running, "call")} at once.`}`;
};

/* A version as a file to share. Connections go by name, so the file holds no id and no key. */
const fileOf = (version: Version): string => JSON.stringify({
  schema: "EnclavisBuiltToolV1", name: version.name, description: version.description, inputSchema: JSON.parse(version.inputSchema) as unknown, source: version.source, hosts: version.hosts, class: version.class,
  connections: version.connections.map((use) => ({ alias: use.alias, connection: labelOf(version, use.alias), placement: use.placement })),
} satisfies BuiltToolFileV1);

/* A long line wraps under its own code, two places in, so every character shows and the indentation still reads. */
const hang = (text: string): { paddingLeft: string; textIndent: string } => {
  const lead = /^[ \t]*/.exec(text)![0].replace(/\t/g, "  ").length + 2;
  return { paddingLeft: `calc(28px + ${lead}ch)`, textIndent: `calc(-28px - ${lead}ch)` };
};

/* A line diff by longest common run. A source too long to compare shows whole. */
const lineDiff = (from: string, to: string): Line[] | undefined => {
  const a = from.split("\n");
  const b = to.split("\n");
  if (a.length * b.length > 4_000_000) return undefined;
  const run = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) run[i]![j] = a[i] === b[j] ? run[i + 1]![j + 1]! + 1 : Math.max(run[i + 1]![j]!, run[i]![j + 1]!);
  const lines: Line[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { lines.push({ kind: "same", text: a[i]! }); i += 1; j += 1; }
    else if (i < a.length && (j === b.length || run[i + 1]![j]! >= run[i]![j + 1]!)) { lines.push({ kind: "del", text: a[i]! }); i += 1; }
    else { lines.push({ kind: "add", text: b[j]! }); j += 1; }
  }
  return lines;
};

/* What a new version changes about reach first: what it may do, where it may send, whose keys it gets. */
const reachChanges = (live: Version, next: Version): string[] => {
  const keys = (version: Version) => version.connections.map((use) => labelOf(version, use.alias));
  const gone = (from: readonly string[], to: readonly string[]) => from.filter((item) => !to.includes(item));
  return [
    live.class === next.class ? "" : `Was ${CLASS[live.class].toLowerCase()}. Now ${CLASS[next.class].toLowerCase()}.`,
    ...gone(next.hosts, live.hosts).map((host) => `Can now reach ${host}`),
    ...gone(live.hosts, next.hosts).map((host) => `No longer reaches ${host}`),
    ...gone(keys(next), keys(live)).map((label) => `Now gets the key for ${label}`),
    ...gone(keys(live), keys(next)).map((label) => `No longer gets the key for ${label}`),
    JSON.stringify(keysOf(live)) === JSON.stringify(keysOf(next)) || gone(keys(next), keys(live)).length + gone(keys(live), keys(next)).length > 0 ? "" : "Puts its keys in different places",
    live.description === next.description ? "" : "Has a new description",
    live.inputSchema === next.inputSchema ? "" : "Takes different input",
  ].filter(Boolean);
};

/* One run of a version that waits for review, with input from its own schema. Approval and Hold apply as for any call, and Activity marks it Trial. */
function Trial({ version, control }: { version: Version; control: BuiltToolControl }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const { fields, read } = useInputForm(version.inputSchema);
  const run = async () => {
    const input = read();
    if (typeof input === "string") { setRefused(input); return; }
    setBusy(true);
    setRefused(null);
    try { await control.trial(version.name, version.version, input); toast(`${toolWords(version.name)} is running as a trial. See it in Activity.`); setOpen(false); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <section className="acct-diff sched-list" aria-label="Try it">
      <h4>Try it</h4>
      <p className="k-said">Run this version once before you decide. It runs as {version.proposerLabel}, asks as any call does, and stays waiting for review.</p>
      {open ? (
        <div className="sched-form">
          {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
          {fields}
          <div className="note-acts">
            <button type="button" className="cta" disabled={busy} onClick={() => void run()}>{busy ? "Working" : "Run once"}</button>
            <button type="button" className="pill" disabled={busy} onClick={() => { setOpen(false); setRefused(null); }}>Cancel</button>
          </div>
        </div>
      ) : <div className="note-acts"><button type="button" className="pill" onClick={() => setOpen(true)}>Try it once</button></div>}
    </section>
  );
}

const slugOf = (words: string): string => words.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
function Review({ versions, read, control, onDone, onRenamed, onClose }: { versions: readonly Version[]; read: BuiltToolsReadV1; control: BuiltToolControl; onDone: () => void; onRenamed: (name: string) => void; onClose: () => void }) {
  const [form, setForm] = useState<"rename" | "copy" | null>(null);
  const first = versions.find((version) => version.status === "proposed") ?? versions.find((version) => version.status === "live") ?? versions[0]!;
  const [shown, setShown] = useState(first.version);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const version = versions.find((item) => item.version === shown) ?? first;
  const live = versions.find((item) => item.status === "live");
  const against = live !== undefined && live.version !== version.version ? live : undefined;
  const changes = against ? reachChanges(against, version) : [];
  const lines = against ? lineDiff(against.source, version.source) : undefined;
  const title = toolWords(version.name);
  const decide = async (decision: BuiltToolDecisionV1) => {
    setBusy(true);
    setRefused(null);
    try { await control.decide(version.name, version.version, decision); toast(`${title} version ${version.version} ${DONE[decision]}`); onDone(); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <Sheet label={`Review ${title}`} onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>{title}</h3></div>
        <p className="ask">{version.description}</p>
        {versions.length > 1 ? (
          <div className="tabs" role="tablist" aria-label="Versions">
            {versions.map((item) => (
              <button key={item.version} type="button" role="tab" aria-selected={item.version === version.version} className={`tab${item.version === version.version ? " on" : ""}`} onClick={() => { setShown(item.version); setRefused(null); }}>
                Version {item.version} · {STATE[item.status]}
              </button>
            ))}
          </div>
        ) : null}
        {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
        <div className="scroll">
          {form === "rename" ? <Rename name={title} hint="Its versions, schedules and Always allow move with it. Harnesses find it under the new name from their next search."
            onSave={async (words) => { try { const to = slugOf(words); await control.rename(version.name, to); toast(`${title} is now ${toolWords(to)}`); onRenamed(to); return undefined; } catch (error) { return said(error); } }}
            onCancel={() => setForm(null)} /> : null}
          {form === "copy" ? <Rename name={`${title} copy`} hint={`A copy of version ${version.version}, for ${version.proposerLabel}. It waits for you to make it live. Schedules and Always allow stay with ${title}.`}
            onSave={async (words) => { try { const added = await control.add({ name: version.name, version: version.version, to: slugOf(words) }); toast(`Made ${toolWords(added.name)}. It waits for you to make it live.`); onRenamed(added.name); return undefined; } catch (error) { return said(error); } }}
            onCancel={() => setForm(null)} /> : null}
          <dl className="fields">
            <div><dt>Proposed by</dt><dd>{version.proposerLabel}, {ago(version.proposedAt)}</dd></div>
            <div><dt>State</dt><dd>Version {version.version} · {STATE[version.status]}</dd></div>
            {against ? <div><dt>Changes from version {against.version}</dt><dd className="said-value">{changes.length === 0 ? "Same reach. Only the program changed." : changes.join("\n")}</dd></div> : null}
            <div><dt>Does</dt><dd>{CLASS[version.class]}</dd></div>
            <div><dt>Can reach</dt><dd className="said-value">{version.hosts.join("\n")}</dd></div>
            <div><dt>Gets keys for</dt><dd className="said-value">{keysOf(version).join("\n")}</dd></div>
            <div><dt>Input</dt><dd className="said-value">{fieldsOf(version.inputSchema)}</dd></div>
            <div><dt>Each run</dt><dd>{limitWords(version)}</dd></div>
          </dl>
          {version.status === "proposed" ? <Trial key={version.version} version={version} control={control} /> : null}
          <ToolSchedules tool={version.name} schema={(live ?? version).inputSchema} live={live !== undefined} schedules={read.schedules} harnesses={read.harnesses} onChange={async (change) => { const changed = await control.schedule(change); onDone(); return changed; }} onTrust={async (change) => { await control.trust(change); onDone(); }} />
          <section className="acct-diff wraps" aria-label="Program">
            <h4>{against ? `Program, against live version ${against.version}` : "Program"}</h4>
            <CopyName name={version.source} label="Copy program" />
            <pre>{(lines ?? version.source.split("\n").map((text): Line => ({ kind: "same", text }))).map((line, at) => (
              <span key={at} className={`acct-line is-${line.kind}`} style={hang(line.text)}><span className="acct-sign">{MARK[line.kind]}</span>{line.text || " "}{"\n"}</span>
            ))}</pre>
          </section>
        </div>
        {version.status === "declined" ? null : (
          <div className="note-acts acct-foot">
            {version.status === "proposed" ? <button type="button" className="cta" disabled={busy} onClick={() => void decide("make_live")}>{busy ? "Working" : "Make live"}</button> : null}
            {version.status === "proposed" ? <button type="button" className="pill" disabled={busy} onClick={() => void decide("decline")}>Decline</button> : null}
            {version.status === "retired" ? <button type="button" className="cta" disabled={busy} onClick={() => void decide("rollback")}>{busy ? "Working" : "Roll back to this version"}</button> : null}
            {version.status === "live" ? <button type="button" className="pill" disabled={busy} onClick={() => void decide("retire")}>Retire</button> : null}
            <button type="button" className="pill" disabled={busy || form !== null} onClick={() => setForm("rename")}>Rename</button>
            <button type="button" className="pill" disabled={busy || form !== null} onClick={() => setForm("copy")}>Make a copy</button>
            <button type="button" className="pill" onClick={() => void navigator.clipboard?.writeText(fileOf(version)).then(() => toast("Copied. Paste it into Bring in a tool, on this Mac or another."), () => toast("Connect could not copy. Try again."))}>Copy to share</button>
            <button type="button" className="a-more" onClick={() => { onClose(); openTrust(); }}>Trust settings</button>
          </div>
        )}
      </div>
    </Sheet>
  );
}

/* A tool someone shared with Copy to share, brought in for one harness. Connect checks it as it checks any proposal, and it waits for the person. */
function BringIn({ harnesses, control, onDone, onClose }: { harnesses: BuiltToolsReadV1["harnesses"]; control: BuiltToolControl; onDone: (name: string) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const [agentId, setAgentId] = useState(harnesses[0]?.agentId ?? "");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const add = async () => {
    setBusy(true);
    setRefused(null);
    try { const added = await control.add({ text: text.trim(), agentId }); toast(`${toolWords(added.name)} version ${added.version} waits for you to make it live.`); onDone(added.name); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <Sheet label="Bring in a tool" onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>Bring in a tool</h3></div>
        <div className="scroll">
          <form className="sched-form" onSubmit={(event) => { event.preventDefault(); void add(); }}>
            {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
            <div className="field">
              <label htmlFor="bring-text">The tool, as copied with Copy to share</label>
              <input id="bring-text" value={text} spellCheck={false} autoComplete="off" onChange={(event) => setText(event.target.value)} />
            </div>
            <div className="sched-line">
              <span className="k-said">Runs as</span>
              {harnesses.length === 0 ? <span className="k-said">Attach a harness first.</span> : (
                <Select value={agentId} onValueChange={setAgentId}>
                  <SelectTrigger aria-label="Runs as"><SelectValue /></SelectTrigger>
                  <SelectContent>{harnesses.map((harness) => <SelectItem key={harness.agentId} value={harness.agentId}>{harness.label}</SelectItem>)}</SelectContent>
                </Select>
              )}
            </div>
            <p className="k-said">Connect finds each connection here by its name and checks the tool as it checks any proposal. It waits for you to make it live. A tool with a name you already have becomes its next version.</p>
            <div className="note-acts">
              <button type="submit" className="cta" disabled={busy || text.trim() === "" || agentId === ""}>{busy ? "Working" : "Bring in"}</button>
              <button type="button" className="pill" disabled={busy} onClick={onClose}>Cancel</button>
            </div>
          </form>
        </div>
      </div>
    </Sheet>
  );
}

/** Tools your harnesses built for themselves. None runs until you make it live here. */
export function BuiltTools({ control, opens }: { control?: BuiltToolControl; opens?: string }) {
  const [read, setRead] = useState<BuiltToolsReadV1 | null>(null);
  const [lost, setLost] = useState(false);
  const [open, setOpen] = useState<string | null>(opens ?? null);
  useEffect(() => { if (opens) setOpen(opens); }, [opens]);
  const [past, setPast] = useState(false);
  const [bringing, setBringing] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!control) return;
    let live = true;
    const load = () => control.read().then((got) => { if (live) { setRead(got); setLost(false); } }, () => { if (live) setLost(true); });
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [control, tick]);

  const names = [...new Set((read?.tools ?? []).map((tool) => tool.name))];
  const versionsOf = (name: string) => (read?.tools ?? []).filter((tool) => tool.name === name);
  const waiting = (read?.tools ?? []).filter((tool) => tool.status === "proposed").length + (read?.schedules ?? []).filter((item) => item.status === "proposed").length;
  const schedulesOf = (name: string) => (read?.schedules ?? []).filter((item) => item.tool === name);
  const none = !control ? "Built tools appear here once Connect is running."
    : lost && !read ? "Connect could not read its built tools. It tries again in a moment."
      : !read ? "Reading built tools." : "No built tools yet. When a harness proposes one, it waits here for you.";
  const opened = open === null ? [] : versionsOf(open);

  return (
    <div className="panel" key="built">
      <div className="body-top"><h3>Built tools</h3></div>
      {read && names.length > 0 ? <p className="a-note" role="status">{waiting === 0 ? "Nothing waits for you." : `${plural(waiting, "thing")} ${waiting === 1 ? "waits" : "wait"} for you.`}</p> : null}
      {lost && read ? <WarnNote role="status">Connect is not answering. What you see may be out of date.</WarnNote> : null}
      <div className="scroll">
        {names.length === 0 ? <p className="a-none" role="status">{none}</p> : (
          <ul className="rows activity">
            {names.map((name) => {
              const versions = versionsOf(name);
              const wait = versions.find((tool) => tool.status === "proposed") ?? (schedulesOf(name).some((item) => item.status === "proposed") ? versions[0] : undefined);
              const next = nextRun(schedulesOf(name));
              const live = versions.find((tool) => tool.status === "live");
              const top = wait ?? live ?? versions[0]!;
              const state = wait ? STATE.proposed : live ? `Live, version ${live.version}` : STATE[top.status];
              return (
                <li key={name} className="go">
                  <button type="button" className="go-btn" onClick={() => setOpen(name)} onKeyDown={(event) => { if (event.key === " ") event.preventDefault(); }}>
                    <span className="row-face">
                      <span className="named">
                        <h4>{toolWords(name)}</h4>
                        <span className="s">{top.description}</span>
                      </span>
                    </span>
                    <span className="end">
                      <span className={`state${wait ? " warn" : top.status === "live" || live ? "" : " idle"}`}>{state}</span>
                      <span className="s">{top.class === "read" ? "Reads only" : "Changes things"} · {next ?? top.proposerLabel}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <p className="a-note after">A harness can propose a tool for itself. It runs only after you make it live, only on the addresses it names, and it never sees a key.</p>
        {read && read.pastRuns.length > 0 ? <button type="button" className="a-more" onClick={() => setPast(true)}>Past scheduled runs</button> : null}
        {control && read ? <button type="button" className="a-more" onClick={() => setBringing(true)}>Bring in a tool</button> : null}
      </div>
      {/* The dialog sits over the whole window, as the Approval dialog does. Inside the panel its scrim and blur stop at the panel edge. */}
      {control && read && opened.length > 0 ? createPortal(<Review key={open} versions={opened} read={read} control={control} onDone={() => setTick((value) => value + 1)} onRenamed={(name) => { setOpen(name); setTick((value) => value + 1); }} onClose={() => setOpen(null)} />, document.body) : null}
      {bringing && control && read ? createPortal(<BringIn harnesses={read.harnesses} control={control} onDone={(name) => { setBringing(false); setOpen(name); setTick((value) => value + 1); }} onClose={() => setBringing(false)} />, document.body) : null}
      {past && read ? createPortal(<PastRuns runs={read.pastRuns} onClose={() => setPast(false)} />, document.body) : null}
    </div>
  );
}
