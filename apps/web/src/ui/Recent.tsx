import { useEffect, useState } from "react";

import { toolCallName } from "../../../../packages/connect/src/contracts/operation-label";
import type { ToolCallLogEntryV1, ToolCallLogQueryV1, ToolCallLogV1 } from "../../../../packages/connect/src/contracts/tool-call-types";
import { clock } from "../data/say";
import { AgentFace } from "./RoomWakeRows";

export type RecentRead = (query: ToolCallLogQueryV1) => Promise<ToolCallLogV1>;

const WORD: Record<ToolCallLogEntryV1["outcome"], string> = {
  succeeded: "Done", failed: "Failed", waiting_for_approval: "Waiting for you", running: "Running", effect_unknown: "Result unknown",
};

/** The last three calls, so Home says what ran without a trip to Activity. */
export function Recent({ read, onAll }: { read: RecentRead; onAll: () => void }) {
  const [entries, setEntries] = useState<readonly ToolCallLogEntryV1[] | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => read({ limit: 3, offset: 0 }).then((got) => { if (live) setEntries(got.entries); }, () => undefined);
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [read]);
  if (!entries?.length) return null;
  return (
    <section>
      <h2>Recent<span className="grow" /><button type="button" className="btn sm" onClick={onAll}>Show activity</button></h2>
      <div className="list">
        {entries.map((entry) => {
          // A webhook call Connect refused says so with its reason, as Activity does; it is not a failed run.
          const refused = entry.webhook?.accepted === false;
          return (
          <button key={entry.invocationId} type="button" className="row" onClick={onAll}>
            <AgentFace name={entry.agent.label} />
            <span className="what"><b>{toolCallName(entry.tool)}</b><span>{refused ? entry.webhook!.said : [entry.startedBy === "check" ? `Connection check, as ${entry.agent.label}` : entry.agent.label, entry.account?.label].filter(Boolean).join(", ")}</span></span>
            <span className={`state${refused ? " warn" : entry.outcome === "failed" || entry.outcome === "effect_unknown" ? " bad" : ""}`}>{entry.webhook ? refused ? "Refused" : "Accepted" : WORD[entry.outcome]}</span>
            <span className="time num">{clock(Date.parse(entry.occurredAt))}</span>
          </button>
          );
        })}
      </div>
    </section>
  );
}
