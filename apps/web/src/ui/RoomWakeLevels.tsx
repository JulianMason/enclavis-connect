import { useEffect, useRef, useState } from "react";
import type { EnclavisAccountSnapshotV1, EnclavisRoomWakeAgentV1, EnclavisRoomWakeFinishV1, EnclavisRoomWakeLandingV1, EnclavisRoomWakeLevelsV1, EnclavisRoomWakeSnapshotV1, EnclavisRoomWakeWorkV1 } from "../../../../packages/connect/src/contracts/types";
import type { RoomWakeChange } from "./account-live";
import { Confirm } from "./AccountSheets";
import { Face } from "./Cluster";
import { CopyName } from "./Note";
import { AgentFace, ago } from "./RoomWakeRows";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Sheet } from "./Sheet";
import { ICONS } from "./icons";
import { THIS_MAC, YOUR_MAC } from "../data/platform";

type Run = (key: string, input: RoomWakeChange) => Promise<EnclavisAccountSnapshotV1 | string>;
type Teammate = EnclavisRoomWakeSnapshotV1["teammates"][number];
type Levels = EnclavisRoomWakeLevelsV1;
type Row = { readonly audience: string; readonly who: string; readonly levels: Levels; readonly named?: boolean };
type Ask = { readonly row: Row; readonly next: Levels };

const WORK: Record<EnclavisRoomWakeWorkV1, string> = { read: "Read only", edit: "Edit files", run: "Edit and run commands", full: "Full access" };
const FINISH: Record<EnclavisRoomWakeFinishV1, string> = { ask: "Ask me", branch: "Add a branch", merge: "Merge into my branch" };

/** What teammates get now, in one line under the levels. */
const teammatesSay = (levels: Levels): string =>
  levels.work === "read" ? "Teammates get an answer. Nothing they ask for is kept."
    : levels.finish === "ask" ? "What a teammate asks for waits under Waiting for you until you accept or discard it."
      : levels.finish === "branch" ? "A teammate's change is added to your folder as a branch without asking. Nothing is merged."
        : "A teammate's change is merged into your checked out branch when your folder is clean. Otherwise it stays a branch.";

/** The plain words of the one confirmation a newly risky level needs. */
const askSays = (agent: string, ask: Ask): { title: string; say: string; act: string } => {
  const { row, next } = ask;
  if (next.work === "full" && row.levels.work !== "full") return row.audience === "own"
    ? { title: "Give your own requests full access?", say: `When you ask ${agent} from a room, it can run any command on ${THIS_MAC} as you, with no limits.`, act: "Give full access" }
    : { title: `Give ${row.who} full access?`, say: `A message from ${row.who} can make ${agent} run any command on ${THIS_MAC} as you, with no limits. Choose this only for someone you trust with ${YOUR_MAC}.`, act: "Give full access" };
  const whose = row.audience === "own" ? "Your own change" : row.audience === "teammates" ? "A teammate's change" : `A change ${row.who} asks for`;
  return { title: "Merge changes without asking?", say: `${whose} lands in your checked out branch. Connect merges only when your folder is clean and nothing conflicts, and otherwise adds a branch. Nothing is pushed.`, act: "Merge without asking" };
};

/** One agent's levels: teammates, the owner's own requests, then each teammate with a rule of their own. */
export function AgentLevels({ agent, teammates, busy, run }: { agent: EnclavisRoomWakeAgentV1; teammates: readonly Teammate[]; busy: string | null; run?: Run }) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [adding, setAdding] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const triggers = useRef(new Map<string, HTMLElement>());
  const rows: Row[] = [
    { audience: "teammates", who: "Teammates", levels: agent.teammates },
    { audience: "own", who: "My own requests", levels: agent.own },
    ...agent.rules.map((rule) => ({ audience: `account:${rule.accountId}`, who: rule.name, levels: rule, named: true })),
  ];
  const ruled = new Set(agent.rules.map((rule) => rule.accountId));
  const choices = teammates.filter((teammate) => !ruled.has(teammate.accountId));

  const back = () => requestAnimationFrame(() => { if (opener.current?.isConnected) opener.current.focus(); });
  const commit = async (row: Row, next: Levels | null, confirmed = false) => {
    if (!run) return;
    setRefused(null);
    const result = await run(`${agent.agentKey}:${row.audience}`, next === null
      ? { agentKey: agent.agentKey, audience: row.audience, remove: true }
      : { agentKey: agent.agentKey, audience: row.audience, work: next.work, finish: next.finish, ...(confirmed ? { confirmed: true } : {}) });
    if (typeof result === "string") setRefused(result);
  };
  const pick = (row: Row, next: Levels, from: string) => {
    if ((next.work === "full" && row.levels.work !== "full") || (next.finish === "merge" && row.levels.finish !== "merge")) { opener.current = triggers.current.get(from) ?? null; setAsk({ row, next }); return; }
    void commit(row, next);
  };
  const add = (teammate: Teammate) => {
    setAdding(false); back();
    // A new rule starts where teammates are, so it needs no confirmation of its own.
    void commit({ audience: `account:${teammate.accountId}`, who: teammate.name, levels: agent.teammates }, agent.teammates, agent.teammates.finish === "merge");
  };
  const asked = ask === null ? undefined : askSays(agent.displayName, ask);

  return (
    <div className="acct-levels" role="group" aria-label={`${agent.displayName}: what it may do`}>
      <div className="acct-level acct-level-head" aria-hidden>
        <span className="acct-level-who" />
        <span>While it works</span>
        <span>When it finishes</span>
        <span />
      </div>
      {rows.map((row) => {
        const working = busy === `${agent.agentKey}:${row.audience}`;
        const works = row.audience === "own" ? agent.ownWorks : agent.works.filter((work) => row.audience !== "teammates" || work !== "full");
        const shown = works.includes(row.levels.work) ? works : [...works, row.levels.work];
        const reads = row.levels.work === "read";
        const unset = row.audience === "teammates" && agent.teammatesUnset === true;
        const label = row.named ? `Rule for ${row.who}` : row.who;
        return (
          <div className="acct-level" key={row.audience}>
            <span className="acct-level-who">{label}</span>
            <Select value={unset ? "" : row.levels.work} disabled={!run || working} onValueChange={(work) => pick(row, { ...row.levels, work: work as EnclavisRoomWakeWorkV1 }, `${row.audience}:work`)}>
              <SelectTrigger ref={(node) => { if (node) triggers.current.set(`${row.audience}:work`, node); }} className={row.levels.work === "full" ? "risky" : undefined} aria-label={`${label}: while it works`}><SelectValue placeholder="Off" /></SelectTrigger>
              <SelectContent>{shown.map((work) => <SelectItem key={work} value={work}>{WORK[work]}</SelectItem>)}</SelectContent>
            </Select>
            <Select value={reads ? "none" : row.levels.finish} disabled={!run || working || reads} onValueChange={(finish) => pick(row, { ...row.levels, finish: finish as EnclavisRoomWakeFinishV1 }, `${row.audience}:finish`)}>
              <SelectTrigger ref={(node) => { if (node) triggers.current.set(`${row.audience}:finish`, node); }} className={!reads && row.levels.finish === "merge" ? "risky" : undefined} aria-label={`${label}: when it finishes`}><SelectValue /></SelectTrigger>
              <SelectContent>{reads ? <SelectItem value="none">Nothing is kept</SelectItem> : (Object.keys(FINISH) as EnclavisRoomWakeFinishV1[]).map((finish) => <SelectItem key={finish} value={finish}>{FINISH[finish]}</SelectItem>)}</SelectContent>
            </Select>
            <span className="acct-level-end">
              {row.named && run ? <button type="button" className="pill" disabled={working} aria-label={`Remove the rule for ${row.who}`} onClick={() => void commit(row, null)}>Remove</button> : null}
            </span>
          </div>
        );
      })}
      <p className="acct-level-say">{agent.teammatesUnset ? `Teammates get nothing from ${agent.displayName} until you choose a level.` : teammatesSay(agent.teammates)}</p>
      <p className="acct-level-say">Your own requests use your own {agent.displayName} settings. Requests from teammates do not.</p>
      {refused ? <p className="acct-note warn acct-level-say" role="alert">{ICONS.warn}<span>{refused}</span></p> : null}
      {run ? <button type="button" className="pill acct-level-add" onClick={(event) => { opener.current = event.currentTarget; setAdding(true); }}>Add a rule for a teammate</button> : null}

      {ask && asked ? (
        <Confirm title={asked.title} say={asked.say} act={asked.act}
          onConfirm={() => { const { row, next } = ask; setAsk(null); back(); void commit(row, next, true); }}
          onClose={() => { setAsk(null); back(); }} />
      ) : null}
      {adding ? (
        <Sheet label="Add a rule for a teammate" onClose={() => { setAdding(false); back(); }}>
          <div className="panel acct-sheet">
            <div className="body-top"><h3>Add a rule for a teammate</h3></div>
            <p className="ask">Choose who gets their own levels with {agent.displayName}. The rule starts at the teammates levels, and you change it after.</p>
            {choices.length > 0 ? (
              <div className="scroll">
                <ul className="rows acct-pick">
                  {choices.map((teammate) => (
                    <li key={teammate.accountId} className="go">
                      <button type="button" className="go-btn" onClick={() => add(teammate)}>
                        <span className="row-face"><Face item={{ icon: "who" }} /><span className="row-say"><h4>{teammate.name}</h4></span></span>
                        <span className="note">Add rule</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : <p className="acct-say">Connect knows a teammate once they ask one of your harnesses in a room. {teammates.length > 0 ? "Everyone it knows already has a rule." : "Nobody has asked yet."}</p>}
          </div>
        </Sheet>
      ) : null}
    </div>
  );
}

const SHOWN = 5;
const landed = (item: EnclavisRoomWakeLandingV1, place: string): string => item.result === "merged"
  ? `Merged the change into ${item.into} in ${place} automatically.`
  : `Added the change to ${place} as a new branch automatically.`;

/** What Connect accepted or merged on its own, newest first, each with an honest way back. */
export function Landings({ landings, linked, agentName, hidden, busy, run }: {
  landings: readonly EnclavisRoomWakeLandingV1[];
  linked?: string;
  agentName: (agentKey: string) => string | undefined;
  hidden: (landing: EnclavisRoomWakeLandingV1) => boolean;
  busy: string | null;
  run?: Run;
}) {
  const [undoing, setUndoing] = useState<EnclavisRoomWakeLandingV1 | null>(null);
  const [said, setSaid] = useState<{ text: string; warn: boolean } | null>(null);
  const [all, setAll] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const kept = landings.filter((item) => item.undone === undefined).reverse();
  // A merge that fell back to a branch waits in the bell until the owner has seen it here, so it is shown even when older.
  const [pinned] = useState(() => new Set(kept.filter((item) => item.fellBack !== undefined && item.seen !== true).map((item) => item.landingId)));
  const shown = all ? kept : kept.filter((item, index) => index < SHOWN || pinned.has(item.landingId) || item.wakeId === linked);
  const unseen = shown.filter((item) => item.fellBack !== undefined && item.seen !== true).map((item) => item.landingId).join();
  useEffect(() => { if (run && unseen) for (const landingId of unseen.split(",")) void run(`seen:${landingId}`, { landingId, seen: true }); }, [unseen]);
  if (shown.length === 0 && said === null) return null;

  const undo = async (item: EnclavisRoomWakeLandingV1) => {
    setUndoing(null);
    requestAnimationFrame(() => { if (opener.current?.isConnected) opener.current.focus(); });
    if (!run) return;
    const result = await run(item.landingId, { landingId: item.landingId, undo: true });
    setSaid(typeof result === "string" ? { text: result, warn: true }
      : { text: item.result === "merged" ? `Undid the merge into ${item.into} with a new commit. Nothing was pushed.` : `Deleted the new branch from ${item.projectName}.`, warn: false });
  };

  return <>
    <h4 className="a-head">Done automatically</h4>
    {said ? <p className={`acct-note${said.warn ? " warn" : ""}`} role={said.warn ? "alert" : "status"}>{ICONS[said.warn ? "warn" : "done"]}<span>{said.text}</span></p> : null}
    <ul className="rows acct-waiting acct-landed">
      {shown.map((item) => {
        const shut = hidden(item);
        return (
          <li key={item.landingId} data-wake={item.wakeId} tabIndex={-1}>
            <span className="row-face">
              <AgentFace name={agentName(item.agentKey)} />
              <span className="row-say">
                <h4>{landed(item, shut ? "a Project you cannot open" : item.projectName)}</h4>
                <p>{item.own ? "You" : item.requestedBy || "A teammate"} asked {agentName(item.agentKey) ?? "your harness"}, {ago(item.at)}</p>
                {item.fellBack ? <p className="acct-fell"><span className="acct-fell-mark" aria-hidden>{ICONS.info}</span><span>Not merged because {item.fellBack}.</span></p> : null}
              </span>
            </span>
            {shut || !run ? null : (
              <span className="row-end">
                {item.result === "branch" ? <CopyName name={item.branch} /> : null}
                <button type="button" className="pill" disabled={busy === item.landingId} onClick={(event) => { opener.current = event.currentTarget; setUndoing(item); }}>Undo</button>
              </span>
            )}
          </li>
        );
      })}
    </ul>
    {all || kept.length > shown.length ? <button type="button" className="pill acct-older" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${kept.length - shown.length} older`}</button> : null}
    {undoing ? (
      <Confirm
        title={undoing.result === "merged" ? `Undo the merge into ${undoing.into}?` : "Delete the new branch?"}
        say={`${undoing.result === "merged"
          ? `Connect adds a commit on ${undoing.into} that reverses this change, only if that is clean. Nothing is pushed.`
          : `The branch is deleted from your ${undoing.projectName} folder, unless it has new commits.`} ${undoing.own ? "The room still shows this change." : "The room still shows this change as accepted."}`}
        act={undoing.result === "merged" ? "Undo the merge" : "Delete branch"}
        onConfirm={() => undo(undoing)} onClose={() => { setUndoing(null); requestAnimationFrame(() => opener.current?.focus()); }}
      />
    ) : null}
  </>;
}
