import { useState } from "react";

import { splitBy } from "../data/stats";
import { ownerOf, toolCalls, whyOf } from "../data/tool-log";
import type { Reading } from "../data/ways";
import type { Call, Split, Spot, ToolCall } from "../data/types";
import { Bars, type SizeKey } from "./charts";

/* What a page was showing when you left it. Going back should land on the page
   you remember, and the reading you had chosen is part of what you remember. */
const READING = new Map<string, View>();

interface View {
  at: number;
  /** Hide the tools an agent carries itself, leaving only what went out. */
  bare: boolean;
  /** The list is capped until you ask for the whole of it. */
  all: boolean;
}

/* create_issue is a Linear tool, a GitHub tool and a Jira tool, and they are
   three different tools, so each is counted under its own door. The row still
   says the short name, because the mark it wears says the rest and a row that
   wraps stops being a row. */
const toolRows = (made: ToolCall[]): Split[] => {
  const found = splitBy(
    made,
    /* Owner and operation are joined by something that cannot occur in either,
       because an owner is now an exact Connection and carries a separator of
       its own. Splitting on a character the name itself uses would have cut
       the owner in half and shown an address where a service belongs. */
    (t) => `${ownerOf(t)}\u0000${t.name}`,
    (t) => ({
      own: !!t.own,
      sub: ownerOf(t),
      /* A tool the agent carries leads back to the agent. A tool asked through
         a door leads back to that exact Connection. Nothing leads to a
         Connection named after the tool, because no such Connection exists. */
      to: t.own || !t.door ? { kind: "agent", name: t.agent } : { kind: "conn", name: t.door },
    }),
  ).sort((a, b) => b.read - a.read);
  /* search_issues is a Linear tool and a Jira tool, and read is a tool of four
     agents, so a name alone is not always enough. A list says who owns a row
     only where owners differ; on Linear's own page it would otherwise say
     Linear five times over. */
  const spread = (own: boolean) => new Set(found.filter((r) => r.own === own).map((r) => r.sub)).size > 1;
  const doors = spread(false);
  const agents = spread(true);
  return found.map((r) => ({
    ...r,
    name: r.name.split("\u0000")[1] as string,
    mark: r.sub ?? undefined,
    sub: r.own ? (agents ? `${r.sub} · built in` : "built in") : doors ? r.sub : null,
  }));
};

/* One list of calls, read down whichever column you ask for. The label of the
   chart is the switch, so a second reading costs a word and not a chart. */
export function Ways({ list, ways, cap, onSpot, memo }: {
  list: Call[];
  ways: Reading[];
  cap?: number;
  onSpot: (spot: Spot) => void;
  memo?: string;
}) {
  const [view, setView] = useState<View>(
    () => (memo ? READING.get(memo) : undefined) ?? { at: 0, bare: false, all: false },
  );
  const { at, bare, all } = view;
  const keep = (next: Partial<View>) => {
    const now = { ...view, ...next };
    if (memo) READING.set(memo, now);
    setView(now);
  };
  const way = ways[Math.min(at, ways.length - 1)]!;
  /* Read and Bash and Edit crowd out everything asked through a door, because
     that is the truth of the day. One word puts them away when the question is
     the other one: what did it reach outside itself for. */
  const owned = !!way.tools && !way.door;
  const rows = way.fail
    ? splitBy(list.filter((c) => c.failed), whyOf).sort((a, b) => b.calls - a.calls)
    : way.tools
      ? toolRows(toolCalls(list, owned && !bare))
      : splitBy(list, (c) => (way.of ? (c[way.of] as string | null) : null));
  const shown = cap && !all ? rows.slice(0, cap) : rows;
  const by: SizeKey = way.fail ? "calls" : way.tools ? "read" : "tokens";
  /* A different question wants a different list, so a switch starts clean. */
  const turn = (i: number) => keep({ at: i, all: false, bare: false });
  return (
    <>
      <div className="a-tabs">
        {ways.map((w, i) => (
          <button key={w.label} aria-pressed={w === way} onClick={() => turn(i)}>{w.label}</button>
        ))}
      </div>
      {way.tools && shown.length ? (
        <p className="a-note row">
          <span>Sized by the tokens read back.</span>
          {owned
            ? <button onClick={() => keep({ bare: !bare })}>{bare ? "Show built in" : "Hide built in"}</button>
            : null}
        </p>
      ) : null}
      {!shown.length ? (
        <p className="a-none">It never reached for one.</p>
      ) : (
        <>
          <Bars
            rows={shown} icon={way.icon} by={by} denom={list.length}
            onPick={way.fail ? null : (row) => onSpot(row.to || { kind: way.kind!, name: row.mark || row.name })}
          />
          {cap && rows.length > cap ? (
            <button className="a-more" onClick={() => keep({ all: !all })}>
              {all ? "Show fewer" : `View all ${rows.length}`}
            </button>
          ) : null}
        </>
      )}
    </>
  );
}
