import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";

import { HARNESS_LEFT_TEXT, HARNESS_STOPPED_TEXT, refusalForPerson, STOPPED_TEXT, toolCallName } from "../../../../packages/connect/src/contracts/operation-label";
import type { ToolCallLogEntryV1, ToolCallLogQueryV1, ToolCallLogV1 } from "../../../../packages/connect/src/contracts/tool-call-types";
import { clock, dayName, secs } from "../data/say";
import { failureForPerson } from "../product-control/plain";
import { AgentFace } from "./RoomWakeRows";
import { CopyName, WarnNote } from "./Note";
import { Sheet } from "./Sheet";
import { seek } from "./seek";
import { ICONS } from "./icons";
import type { BuiltToolControl } from "./BuiltTools";
import { EventHooks } from "./EventHooks";

export type ToolCallReader = (query: ToolCallLogQueryV1) => Promise<ToolCallLogV1>;
type Entry = ToolCallLogEntryV1;

const OUTCOME: Record<Entry["outcome"], { word: string; tone: string }> = {
  succeeded: { word: "Done", tone: "" },
  failed: { word: "Failed", tone: " warn" },
  waiting_for_approval: { word: "Waiting for you", tone: " warn" },
  running: { word: "Running", tone: " idle" },
  effect_unknown: { word: "Result unknown", tone: " warn" },
};
const APPROVAL: Record<NonNullable<Entry["approval"]>["status"], string> = {
  pending: "", approved: "Approved by you", denied: "Denied by you", not_answered: "Not answered",
};
/* What happened to a tool a harness built, said where a call says how it ended. */
const BUILT: Record<Exclude<NonNullable<Entry["builtTool"]>["event"], "ran">, string> = {
  proposed: "Proposed", made_live: "Made live", declined: "Declined", rolled_back: "Rolled back", retired: "Retired", allow_ended: "Asks again",
};
const STARTED: Record<NonNullable<Entry["startedBy"]>, string> = { schedule: "A schedule", webhook: "A webhook", trial: "Trial", hand: "By hand", screen: "Its screen", check: "Connection check" };
const PAGE = 100;
type GoKey = "built" | "connections" | "agents" | "trust";
/* The page a call belongs to: Permissions for a changed setting, the built tool it ran, the connection it went through, or the harness that asked. */
const whereOf = (entry: Entry): readonly [GoKey, string, string] | undefined =>
  entry.trust ? ["trust", "", "Permissions"]
  : entry.builtTool || entry.account?.connectionId === "built-tools" ? ["built", entry.tool.operationKey, toolCallName(entry.tool)]
    : entry.account && !entry.invocationId.startsWith("revoke-") ? ["connections", entry.account.label, entry.account.label]
      : entry.agent.attachmentId !== "owner" ? ["agents", entry.agent.label, entry.agent.label] : undefined;
/** The harness took back its own request, or left while it waited: it says so, not that nobody answered. */
const byHarness = (entry: Entry): boolean => entry.failure?.message === HARNESS_STOPPED_TEXT || entry.failure?.message === HARNESS_LEFT_TEXT;

const when = (iso: string): string => {
  const at = Date.parse(iso);
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : `${dayName(at)}, ${clock(at)}`;
};
const about = (entry: Entry, kid?: boolean): string => [
  kid ? undefined : entry.startedBy ? `${STARTED[entry.startedBy]}, as ${entry.agent.label}` : entry.scheduled ? `A schedule, as ${entry.agent.label}` : entry.agent.label,
  entry.account?.label,
  entry.approval?.via === "setting" ? "Allowed by your setting"
    : entry.approval && !(entry.approval.status === "not_answered" && byHarness(entry)) ? `${APPROVAL[entry.approval.status]}${entry.approval.via === "notification" ? " from the notification" : entry.approval.via === "press" ? " by your press in Enclavis" : ""}` : undefined,
  entry.builtTool ? `Version ${entry.builtTool.version}` : undefined,
].filter(Boolean).join(" · ");

/** Calls made from inside code sit under the code that made them, oldest first. */
const nest = (entries: readonly Entry[]): { entry: Entry; kids: Entry[] }[] => {
  const ids = new Set(entries.map((entry) => entry.invocationId));
  const kids = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (entry.parentInvocationId && ids.has(entry.parentInvocationId)) kids.set(entry.parentInvocationId, [entry, ...(kids.get(entry.parentInvocationId) ?? [])]);
  }
  return entries.filter((entry) => !entry.parentInvocationId || !ids.has(entry.parentInvocationId)).map((entry) => ({ entry, kids: kids.get(entry.invocationId) ?? [] }));
};

const who = (entry: Entry) => ({ agent: entry.agent.label, account: entry.account?.label ?? "this connection", tool: toolCallName(entry.tool) });
const person = (entry: Entry) => entry.failure ? refusalForPerson(entry.failure.message, who(entry)) : undefined;
const failed = (entry: Entry): string => failureForPerson(entry.failure!, who(entry), entry.scheduled === true);

/* How a call ended, in one word and its tone. */
const outcomeOf = (entry: Entry): { word: string; tone: string; denied: boolean } => {
  const harness = byHarness(entry);
  // A call you denied, or nobody answered in time, did not fail; it never ran, and its detail says why.
  const denied = !harness && (entry.approval?.status === "denied" || entry.approval?.status === "not_answered");
  const change = entry.trust ? "Changed" : entry.builtTool && entry.builtTool.event !== "ran" ? BUILT[entry.builtTool.event] : undefined;
  const said = entry.harnessUpdate ? entry.outcome === "succeeded" ? { word: "Updated", tone: "" } : { word: "Not updated", tone: " warn" } : entry.webhook ? entry.webhook.accepted ? { word: "Accepted", tone: "" } : { word: "Refused", tone: " warn" } : change ? { word: change, tone: "" } : denied ? { word: "Not run", tone: " idle" } : harness || entry.failure?.message.startsWith(STOPPED_TEXT) ? { word: "Stopped", tone: " idle" } : OUTCOME[entry.outcome];
  return { ...said, denied };
};

export const Call = ({ entry, kid, onStop, onOpen }: { entry: Entry; kid?: boolean; onStop?: (invocationId: string) => Promise<void>; onOpen?: (entry: Entry) => void }) => {
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    try { await onStop!(entry.invocationId); toast("The run is stopping"); }
    catch (error) { setStopping(false); toast(error instanceof Error && error.message ? error.message : "Connect did not answer. Try again."); }
  };
  const outcome = outcomeOf(entry);
  const wake = entry.stoppable && entry.tool.kind === "code" && entry.outcome === "succeeded";
  const denied = outcome.denied;
  const Face = onOpen ? "button" : "span";
  return (
    <li className={kid ? "kid" : undefined} data-find={`call:${entry.invocationId}`}>
      <Face {...(onOpen ? { type: "button" as const, onClick: () => onOpen(entry), "aria-label": `${toolCallName(entry.tool)}, details` } : {})} className={`row-face${onOpen ? " call-open" : ""}`}>
        {kid ? null : <AgentFace name={entry.agent.label} />}
        <span className="named">
          <h4>{toolCallName(entry.tool)}</h4>
          <span className="s">{about(entry, kid) || "Called by the code above"}</span>
          {(entry.trust ?? entry.harnessUpdate) ? <span className="s">{(entry.trust ?? entry.harnessUpdate)!.said}</span> : entry.webhook?.accepted === false ? <span className="s">{entry.webhook.said}</span> : null}
          {entry.builtTool?.event === "allow_ended" ? <span className="s">Always allow ended at version {entry.builtTool.version}</span> : null}
        </span>
      </Face>
      <span className="end">
        <span className={`state${outcome.tone}`}>{wake ? "Waking" : outcome.word}</span>
        <span className="s num">{when(entry.occurredAt)}{entry.durationMs === undefined || denied ? "" : ` · ${secs(entry.durationMs)}`}</span>
        {/* The reference a harness was told finds this run in the search box; it is copied, never shown. */}
        {(entry.outcome === "failed" || entry.outcome === "effect_unknown") && !denied && !entry.invocationId.startsWith("revoke-") && !entry.webhook && !entry.harnessUpdate ? <CopyName name={entry.invocationId} label="Copy reference" className="pill" /> : null}
        {entry.stoppable && onStop ? <button type="button" className="pill" disabled={stopping} onClick={() => void stop()}>{stopping ? "Stopping" : "Stop"}</button> : null}
      </span>
    </li>
  );
};

/** Every tool call your agents made through Connect: who, what, through which
 *  account, and how it ended. What was asked and what came back are not kept. */
export function Activity({ read, events, onStop, onGo }: { read?: ToolCallReader; events?: Pick<BuiltToolControl, "events" | "changeEvents">; onStop?: (invocationId: string) => Promise<void>; onGo?: (key: GoKey, name: string) => void }) {
  const [sending, setSending] = useState(false);
  const [only, setOnly] = useState<"all" | "failed" | "waiting">("all");
  const [text, setText] = useState("");
  const [seek, setSeek] = useState("");
  const [page, setPage] = useState(0);
  const [log, setLog] = useState<ToolCallLogV1 | null>(null);
  const [lost, setLost] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<Entry | null>(null);

  // The search runs in Connect's store, so it reaches every call it kept, not only the page on screen.
  useEffect(() => {
    const timer = window.setTimeout(() => { setSeek(text.trim()); setPage(0); }, 250);
    return () => window.clearTimeout(timer);
  }, [text]);

  useEffect(() => {
    if (!read) return;
    let live = true;
    const load = () => read({ limit: PAGE, offset: page * PAGE, ...(seek ? { tool: seek } : {}), ...(only === "all" ? {} : { [only]: true }) }).then(
      (got) => { if (live) { setLog(got); setLost(false); } },
      () => { if (live) setLost(true); },
    );
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [read, only, seek, page]);

  const turn = (to: number) => { setPage(to); scroll.current?.scrollTo({ top: 0 }); };
  const rows = nest(log?.entries ?? []);
  const first = page * PAGE + 1;
  const last = page * PAGE + (log?.entries.length ?? 0);
  const none = !read ? "Activity appears here once Connect is running."
    : lost && !log ? "Connect could not read its activity. It tries again in a moment."
      : !log ? "Reading activity."
        : seek ? `No tool or reference matches “${seek}”.`
          : only === "failed" ? "Nothing failed." : only === "waiting" ? "Nothing waits for you." : "No tool calls yet.";

  return (
    <div className="panel" key="activity">
      <div className="body-top"><h3>Activity</h3></div>
      <div className="tabs" role="tablist" aria-label="Activity">
        {([["all", "All calls"], ["failed", "Failed"], ["waiting", "Waiting"]] as const).map(([value, label]) => (
          <button key={label} role="tab" aria-selected={only === value} className={`tab${only === value ? " on" : ""}`} onClick={() => { setOnly(value); setPage(0); }}>{label}</button>
        ))}
      </div>
      <div className="hunt">
        <input type="search" value={text} placeholder="Search by tool or reference" aria-label="Search by tool or reference" spellCheck={false} autoComplete="off" onChange={(event) => setText(event.target.value)} />
      </div>
      {lost && log ? <p className="acct-note warn" role="status">{ICONS["warn"]}<span>Connect is not answering. What you see may be out of date.</span></p> : null}
      <div className="scroll" ref={scroll}>
        {rows.length === 0 ? <p className="a-none" role="status">{none}</p> : (
          <ul className="rows activity">
            {rows.map(({ entry, kids }) => [
              <Call key={entry.invocationId} entry={entry} onStop={onStop} onOpen={setShown} />,
              ...kids.map((kid) => <Call key={kid.invocationId} entry={kid} kid onStop={onStop} onOpen={setShown} />),
            ])}
          </ul>
        )}
        {log && log.matched > PAGE && rows.length > 0 ? (
          <p className="a-note row">
            <span className="num">{first.toLocaleString("en-GB")} to {last.toLocaleString("en-GB")} of {log.matched.toLocaleString("en-GB")} calls</span>
            <span className="pages">
              {page > 0 ? <button type="button" onClick={() => turn(page - 1)}>Newer</button> : null}
              {last < log.matched ? <button type="button" onClick={() => turn(page + 1)}>Older</button> : null}
            </span>
          </p>
        ) : null}
        {events ? <button type="button" className="btn sm" data-find="send-events" onClick={() => setSending(true)}>Send events</button> : null}
      </div>
      {shown ? <CallDetail entry={shown} onClose={() => setShown(null)} onGo={onGo} /> : null}
      {events && sending ? createPortal(<EventHooks control={events} onClose={() => setSending(false)} />, document.body) : null}
    </div>
  );
}

/** One call in full, over the list: how it ended and why, who ran it, through what, when and for how long. */
function CallDetail({ entry, onClose, onGo }: { entry: Entry; onClose: () => void; onGo?: (key: GoKey, name: string) => void }) {
  const outcome = outcomeOf(entry);
  const to = whereOf(entry);
  const attach = !outcome.denied && entry.agent.attachmentId !== "owner" && person(entry)?.fix === "attach";
  const name = toolCallName(entry.tool);
  const why = entry.failure && !outcome.denied ? failed(entry) : entry.approval?.status === "not_answered" && !byHarness(entry) ? "It was not answered, so it did not run." : undefined;
  const facts: [string, string | undefined][] = [
    ["Result", outcome.word],
    ["Harness", entry.agent.label],
    ["Started by", entry.startedBy ? STARTED[entry.startedBy] : entry.scheduled ? "A schedule" : undefined],
    ["Connection", entry.account?.label],
    ["Approval", entry.approval?.via === "setting" ? "Allowed by your setting" : entry.approval && entry.approval.status !== "pending" ? APPROVAL[entry.approval.status] : undefined],
    ["When", when(entry.occurredAt)],
    ["Took", entry.durationMs === undefined || outcome.denied ? undefined : secs(entry.durationMs)],
    ["Waiting on the tool", entry.upstreamMs === undefined ? undefined : secs(entry.upstreamMs)],
    ["Connect's own time", entry.upstreamMs === undefined || entry.durationMs === undefined || entry.approval ? undefined : secs(entry.durationMs - entry.upstreamMs)],
  ];
  return createPortal(
    <Sheet label={name} onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>{name}</h3></div>
        <div className="scroll">
          {why ? <WarnNote role="status">{why}</WarnNote> : (entry.trust ?? entry.webhook ?? entry.harnessUpdate)?.said ? <p className="line">{(entry.trust ?? entry.webhook ?? entry.harnessUpdate)!.said}</p> : null}
          <dl className="fields">{facts.filter(([, value]) => value).map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl>
        </div>
        <div className="acct-foot"><div className="note-acts">
          {entry.invocationId.startsWith("revoke-") || entry.webhook || entry.harnessUpdate ? null : <CopyName name={entry.invocationId} label="Copy reference" className="btn" />}
          <button type="button" className="btn" onClick={onClose}>Close</button>
          {onGo && attach ? <button type="button" className="btn main" onClick={() => { onClose(); onGo("agents", entry.agent.label); seek("attach", true); }}>Attach {entry.agent.label} again</button>
            : to && onGo ? <button type="button" className="btn main" onClick={() => { onClose(); onGo(to[0], to[1]); }}>Open {to[2]}</button> : null}
        </div></div>
      </div>
    </Sheet>,
    document.body,
  );
}
