import { useEffect, useId, useState, type ReactNode } from "react";
import type { ThemedToken } from "shiki/core";
import { toast } from "sonner";

import type { BuiltToolDecisionV1, BuiltToolFileV1, BuiltToolFilesV1, BuiltToolsReadV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import { durationWords } from "../../../../packages/connect/src/contracts/trust-types";
import type { BuiltToolControl } from "./BuiltTools";
import { WarnNote } from "./Note";
import { plural } from "./RoomWakeRows";
import { useInputForm } from "./Schedules";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";

export type Version = BuiltToolsReadV1["tools"][number];
export type Line = { kind: "add" | "del" | "same"; text: string };

export const STATE: Record<Version["status"], string> = { proposed: "Waits for you", live: "Live", declined: "Declined", retired: "Retired" };
export const CLASS: Record<Version["class"], string> = { read: "Reads only", write: "Changes things, after you allow each call" };
const SPOT = { header: "header", query: "query value", body: "body field" } as const;
export const DONE: Record<BuiltToolDecisionV1, string> = { make_live: "is live", decline: "is declined", rollback: "is back", retire: "is retired" };
export const MARK: Record<Line["kind"], string> = { add: "+", del: "-", same: " " };
export const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";

export const fieldsOf = (schema: string): string => {
  try {
    const parsed = JSON.parse(schema) as { properties?: Record<string, { type?: string }>; required?: string[] };
    const names = Object.entries(parsed.properties ?? {}).map(([name, field]) => `${name}${field.type ? ` (${field.type})` : ""}${parsed.required?.includes(name) ? "" : ", optional"}`);
    return names.length === 0 ? "None" : names.join("\n");
  } catch { return "None"; }
};
export const labelOf = (version: Version, alias: string): string => version.connectionLabels[alias] ?? "Removed connection";
export const keysOf = (version: Version): string[] => version.connections.map((use) => `${use.alias}: ${labelOf(version, use.alias)}, in the ${use.placement.name} ${SPOT[use.placement.in]}`);

/* One run's limits in words: time and sends, and how many calls the harness may run at once when the person set that. */
export const limitWords = (version: Version): string => {
  const { minutes, sends, steps, running } = version.limits;
  const time = durationWords(Math.round(minutes * 60_000));
  return `${steps ? "Runs in steps for up to" : "Stops after"} ${time} or ${sends.toLocaleString("en")} sends.${running === undefined ? "" : ` ${version.proposerLabel} may run ${plural(running, "call")} at once.`}`;
};

/* A version as a file to share, from its whole folder. Connections go by name, so the file holds no id and no key. */
export const fileOf = (version: Version, folder: BuiltToolFilesV1): string => {
  const { "main.js": source = "", ...files } = folder.texts;
  return JSON.stringify({
    schema: "EnclavisBuiltToolV1", name: version.name, description: version.description, inputSchema: JSON.parse(folder.inputSchema) as unknown, source, hosts: version.hosts, class: version.class,
    connections: version.connections.map((use) => ({ alias: use.alias, connection: labelOf(version, use.alias), placement: use.placement })),
    ...(Object.keys(files).length === 0 ? {} : { files }),
  } satisfies BuiltToolFileV1);
};

/** One version's folder from Connect, read again when what is asked changes: null while it reads or with no version, words when it cannot. */
export const useFiles = (control: BuiltToolControl, name: string, version: number | undefined, texts?: "all" | "skills" | readonly string[], against?: number): BuiltToolFilesV1 | string | null => {
  const [got, setGot] = useState<{ readonly base: string; readonly value: BuiltToolFilesV1 | string } | null>(null);
  const base = JSON.stringify([name, version, texts ?? null, against ?? null]);
  useEffect(() => {
    let on = true;
    if (version === undefined) return;
    control.files(name, version, texts, against).then((value) => { if (on) setGot({ base, value }); }, (error: unknown) => { if (on) setGot({ base, value: said(error) }); });
    return () => { on = false; };
  }, [control, base]);
  return got?.base === base ? got.value : null;
};

/** Code, or a diff of it, one line at a time with its mark, in colour when its tokens are given. */
export function Code({ lines, tokens }: { lines: readonly Line[]; tokens?: ThemedToken[][] | null }) {
  const paint = tokens?.length === lines.length ? tokens : null;
  return <pre>{lines.map((line, at) => <span key={at} className={`acct-line is-${line.kind}`} style={hang(line.text)}><span className="acct-sign">{MARK[line.kind]}</span>{paint && line.text ? paint[at]!.map((token, n) => <span key={n} style={{ color: token.color }}>{token.content}</span>) : line.text || " "}{"\n"}</span>)}</pre>;
}
export const plain = (text: string): Line[] => text.split("\n").map((line): Line => ({ kind: "same", text: line }));

/* A long line wraps under its own code, two places in, so every character shows and the indentation still reads. */
export const hang = (text: string): { paddingLeft: string; textIndent: string } => {
  const lead = /^[ \t]*/.exec(text)![0].replace(/\t/g, "  ").length + 2;
  return { paddingLeft: `calc(28px + ${lead}ch)`, textIndent: `calc(-28px - ${lead}ch)` };
};

/* A line diff by longest common run. A source too long to compare shows whole. */
export const lineDiff = (from: string, to: string): Line[] | undefined => {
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
export const reachChanges = (live: Version, next: Version): string[] => {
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
    live.inputSha256 === next.inputSha256 ? "" : "Takes different input",
  ].filter(Boolean);
};

/** For a tool with actions, which one a run calls and that action's input; for one without, the tool's own input. */
export const useAction = (actions: BuiltToolFilesV1["actions"], schema: string): { action?: string; schema: string; pick: ReactNode } => {
  const id = useId();
  const [name, setName] = useState(actions?.[0]?.name);
  const chosen = actions?.find((each) => each.name === name);
  const pick = actions === undefined ? null : (
    <div className="field">
      <label htmlFor={id}>Action</label>
      <Select value={name} onValueChange={setName}>
        <SelectTrigger id={id}><SelectValue /></SelectTrigger>
        <SelectContent>{actions.map((each) => <SelectItem key={each.name} value={each.name}>{toolWords(each.name)}</SelectItem>)}</SelectContent>
      </Select>
    </div>
  );
  return { ...(chosen === undefined ? {} : { action: chosen.name }), schema: chosen?.inputSchema ?? schema, pick };
};

/* One run of a version that waits for review, with input from its own schema. Approval and Hold apply as for any call, and Activity marks it Trial. */
export function Trial({ version, schema: toolSchema, actions, control }: { version: Version; schema: string; actions: BuiltToolFilesV1["actions"]; control: BuiltToolControl }) {
  const { action, schema, pick } = useAction(actions, toolSchema);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const { fields, read } = useInputForm(schema);
  const run = async () => {
    const input = read();
    if (typeof input === "string") { setRefused(input); return; }
    setBusy(true);
    setRefused(null);
    try { await control.trial(version.name, version.version, input, action); toast(`${toolWords(version.name)} is running as a trial. See it in Activity.`); setOpen(false); }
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
          {pick}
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

export const slugOf = (words: string): string => words.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
