import { useEffect, useState } from "react";
import { toast } from "sonner";

import type { ToolCallLogEntryV1 } from "../../../../packages/connect/src/contracts/tool-call-types";
import { Call, type ToolCallReader } from "./Activity";
import type { BuiltToolControl } from "./BuiltTools";
import { CopyName, WarnNote } from "./Note";
import { ago } from "./RoomWakeRows";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Code, STATE, folderOf, lineDiff, plain, reachChanges, said, type Line, type Version } from "./ToolParts";

const size = (text: string): string => `${(new TextEncoder().encode(text).length / 1024).toFixed(1)} KiB`;
const kindOf = (path: string): string => path === "main.js" ? "The program" : path.startsWith("skills/") ? "Skill" : path.startsWith("migrations/") ? "Shapes its data, once" : path.startsWith("ui/") ? "Its screen" : path.endsWith(".js") ? "Code the program loads with use" : "Data the program reads with use";
/* main.js first, then skills last, every other file by path between. */
const order = (paths: readonly string[]): string[] => [...paths].sort((a, b) => (a === "main.js" ? -1 : b === "main.js" ? 1 : 0) || Number(a.startsWith("skills/")) - Number(b.startsWith("skills/")) || a.localeCompare(b));

/** Every file of one version's folder, and the one picked, whole. */
export function FilesTab({ version }: { version: Version }) {
  const folder = folderOf(version);
  const paths = order(Object.keys(folder));
  const [picked, setPicked] = useState("main.js");
  const shown = folder[picked] === undefined ? "main.js" : picked;
  const total = Object.values(folder).reduce((sum, text) => sum + new TextEncoder().encode(text).length, 0);
  return (
    <div className="scroll">
      <p className="a-note">Version {version.version} · {STATE[version.status]}. {paths.length} of {version.limits.files.toLocaleString("en")} files. {(total / 1024).toFixed(1)} KiB of {version.limits.kib.toLocaleString("en")} KiB. Trust sets both.</p>
      <ul className="rows activity">
        {paths.map((path) => (
          <li key={path} className="go">
            <button type="button" className="go-btn" aria-pressed={path === shown} onClick={() => setPicked(path)}>
              <span className="row-face"><span className="named"><h4>{path}</h4><span className="s">{kindOf(path)}</span></span></span>
              <span className="end"><span className={`state${path === shown ? "" : " idle"}`}>{path === shown ? "Shown" : size(folder[path]!)}</span></span>
            </button>
          </li>
        ))}
      </ul>
      <section className="acct-diff wraps" aria-label={shown}>
        <h4>{shown}</h4>
        <CopyName name={folder[shown]!} label="Copy file" />
        <Code lines={plain(folder[shown]!)} />
      </section>
    </div>
  );
}

/* Each file that differs between two folders, with its line diff. A file too long to compare shows whole. */
export const folderDiff = (from: Version, to: Version): { path: string; lines: Line[]; said: string }[] => {
  const a = folderOf(from);
  const b = folderOf(to);
  return order([...new Set([...Object.keys(a), ...Object.keys(b)])]).filter((path) => a[path] !== b[path]).map((path) => {
    if (a[path] === undefined) return { path, lines: plain(b[path]!).map((line): Line => ({ ...line, kind: "add" })), said: "Added" };
    if (b[path] === undefined) return { path, lines: plain(a[path]!).map((line): Line => ({ ...line, kind: "del" })), said: "Removed" };
    return { path, lines: lineDiff(a[path]!, b[path]!) ?? plain(b[path]!), said: "Changed" };
  });
};

/** Every saved version, with its message, who saved it and when; any two compared; any one put back live. */
export function HistoryTab({ versions, control, onDone, compare }: { versions: readonly Version[]; control: BuiltToolControl; onDone: () => void; compare?: readonly [number, number] }) {
  const newest = versions[0]!;
  const [from, setFrom] = useState(compare?.[0] ?? versions[1]?.version ?? newest.version);
  const [to, setTo] = useState(compare?.[1] ?? newest.version);
  const [busy, setBusy] = useState<number | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const a = versions.find((item) => item.version === from) ?? newest;
  const b = versions.find((item) => item.version === to) ?? newest;
  const files = a.version === b.version ? [] : folderDiff(a, b);
  const reach = a.version === b.version ? [] : reachChanges(a, b);
  const restore = async (version: Version) => {
    setBusy(version.version);
    setRefused(null);
    try { await control.restore(version.name, version.version); toast(`Version ${version.version} is back, saved as a new version`); onDone(); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(null); }
  };
  const pick = (label: string, value: number, set: (value: number) => void) => (
    <Select value={String(value)} onValueChange={(next) => set(Number(next))}>
      <SelectTrigger aria-label={label}><SelectValue /></SelectTrigger>
      <SelectContent>{versions.map((item) => <SelectItem key={item.version} value={String(item.version)}>Version {item.version}</SelectItem>)}</SelectContent>
    </Select>
  );
  return (
    <div className="scroll">
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      <ul className="rows activity">
        {versions.map((version) => (
          <li key={version.version}>
            <span className="row-face">
              <span className="named">
                <h4>Version {version.version} · {STATE[version.status]}</h4>
                <span className="s">{version.message ?? "Saved without a message"}</span>
                <span className="s">{version.savedByLabel}, {ago(version.proposedAt)}</span>
              </span>
            </span>
            {version.status === "live" ? null : (
              <span className="end"><button type="button" className="pill" disabled={busy !== null} onClick={() => void restore(version)}>{busy === version.version ? "Working" : "Restore"}</button></span>
            )}
          </li>
        ))}
      </ul>
      {versions.length > 1 ? (
        <section className="acct-diff wraps" aria-label="Compare">
          <h4>Compare</h4>
          <div className="sched-line"><span className="k-said">From</span>{pick("Compare from", from, setFrom)}<span className="k-said">to</span>{pick("Compare to", to, setTo)}</div>
          <p className="k-said">{a.version === b.version ? "Pick two different versions." : `${reach.length === 0 ? "Same reach." : reach.join(". ")}${reach.length === 0 || /[.]$/.test(reach.at(-1)!) ? "" : "."} ${files.length === 0 ? "No file changed." : files.length === 1 ? "1 file changed." : `${files.length} files changed.`}`}</p>
          {files.map((file) => (
            <div key={file.path}>
              <h4>{file.path} · {file.said}</h4>
              <Code lines={file.lines} />
            </div>
          ))}
        </section>
      ) : <p className="a-note after">Each version a harness or you save shows here with what changed.</p>}
    </div>
  );
}

const skillName = (path: string): string => { const words = path.slice("skills/".length).replace(/\.md$/, "").replace(/[-_/]+/g, " "); return `${words.charAt(0).toUpperCase()}${words.slice(1)}`; };

/* One skill being written: a new one with its name, or one already there. */
function SkillForm({ tool, path, control, onDone, onCancel }: { tool: Version; path?: string; control: BuiltToolControl; onDone: () => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [text, setText] = useState(path === undefined ? "" : tool.files[path] ?? "");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const skill = path === undefined ? name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") : path.slice("skills/".length, -".md".length);
  const save = async () => {
    if (skill === "") { setRefused("Give the skill a name."); return; }
    if (path === undefined && tool.files[`skills/${skill}.md`] !== undefined) { setRefused("This tool has a skill with that name. Edit it instead."); return; }
    setBusy(true);
    setRefused(null);
    try { await control.skill(tool.name, tool.version, skill, text); toast(`${path === undefined ? "Added" : "Saved"} ${skillName(`skills/${skill}.md`)}, as a new version`); onDone(); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <form className="sched-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      {path === undefined ? (
        <div className="field">
          <label htmlFor="skill-name">Name</label>
          <input id="skill-name" value={name} spellCheck={false} autoComplete="off" placeholder="Reply to a customer" onChange={(event) => setName(event.target.value)} />
        </div>
      ) : null}
      <div className="field">
        <label htmlFor="skill-text">What a harness should know, in Markdown</label>
        <textarea id="skill-text" value={text} spellCheck={false} onChange={(event) => setText(event.target.value)} />
      </div>
      <div className="note-acts">
        <button type="submit" className="cta" disabled={busy || text.trim() === ""}>{busy ? "Working" : "Save"}</button>
        <button type="button" className="pill" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** The skills that ship in the tool's folder: how a harness should use it, in the harness's own words. The person adds, edits or removes one, and each change saves a new version. */
export function SkillsTab({ version, control, onDone }: { version: Version; control: BuiltToolControl; onDone: () => void }) {
  const skills = Object.keys(version.files).filter((path) => /^skills\/[^/]+\.md$/.test(path)).sort();
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const done = () => { setEditing(null); onDone(); };
  const remove = async (path: string) => {
    setBusy(true);
    setRefused(null);
    try { await control.skill(version.name, version.version, path.slice("skills/".length, -".md".length)); toast(`Removed ${skillName(path)}, as a new version`); onDone(); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  return (
    <div className="scroll">
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      {editing === "" ? <section className="acct-diff sched-list" aria-label="New skill"><h4>New skill</h4><SkillForm tool={version} control={control} onDone={done} onCancel={() => setEditing(null)} /></section> : null}
      {skills.length === 0 && editing !== "" ? <p className="a-none">This tool has no skills yet.</p> : skills.map((path) => (
        <section key={path} className="acct-diff wraps" aria-label={skillName(path)}>
          <h4>{skillName(path)}</h4>
          {editing === path ? <SkillForm tool={version} path={path} control={control} onDone={done} onCancel={() => setEditing(null)} /> : (
            <div className="sched-form">
              <div className="note-acts">
                <button type="button" className="pill" disabled={busy || editing !== null} onClick={() => setEditing(path)}>Edit</button>
                <button type="button" className="pill" disabled={busy || editing !== null} onClick={() => void remove(path)}>Remove</button>
              </div>
              <Code lines={plain(version.files[path]!)} />
            </div>
          )}
        </section>
      ))}
      {editing === null ? <div className="acct-diff note-acts"><button type="button" className="pill" disabled={busy} onClick={() => setEditing("")}>Add a skill</button></div> : null}
      <p className="a-note after">A skill is a file in skills, beside main.js. Every harness that can call the tool reads its skills. Each change you or a harness saves is a new version{version.status === "live" ? ", live at once" : ""}.</p>
    </div>
  );
}

/** The latest calls of this tool, by anyone, with the reference that finds each in Activity. */
export function RunsTab({ name, calls }: { name: string; calls?: ToolCallReader }) {
  const [entries, setEntries] = useState<readonly ToolCallLogEntryV1[] | null>(null);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (!calls) return;
    let live = true;
    const load = () => calls({ tool: name, limit: 50 }).then((got) => { if (live) { setEntries(got.entries.filter((entry) => entry.tool.operationKey === name && !entry.parentInvocationId)); setLost(false); } }, () => { if (live) setLost(true); });
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [calls, name]);
  return (
    <div className="scroll">
      {lost ? <WarnNote role="status">Connect is not answering. What you see may be out of date.</WarnNote> : null}
      {entries === null ? <p className="a-none">{calls ? "Reading runs." : "Runs appear here once Connect is running."}</p>
        : entries.length === 0 ? <p className="a-none">No runs yet.</p>
          : <ul className="rows activity">{entries.map((entry) => <Call key={entry.invocationId} entry={entry} />)}</ul>}
    </div>
  );
}
