import { count, money, tokens } from "../../data/say";
import { markIn } from "../icons";
import type { UsageFaces } from "../usage-faces";
import type { UsageDimensionV1, UsageGroupV1, UsageReportV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { groupTitle } from "./rows";
import { DIMENSIONS, ICON, trouble } from "./words";

/** What a group cost, said once: reported first, then an estimate, then what plan use was worth. */
const worth = (group: UsageGroupV1): string => group.costUsd.value !== undefined ? `${money(group.costUsd.value)} spent` : group.estimatedCostUsd.value !== undefined ? `${money(group.estimatedCostUsd.value)} estimated` : group.apiValueUsd.value !== undefined ? `${money(group.apiValueUsd.value)} API value` : count(group.modelCalls + group.toolCalls, "call");

/** Where the period went, by one dimension at a time. Picking a row narrows the whole screen to it. */
export function Breakdown({ report, groupBy, onGroupBy, faces, onPick }: {
  readonly report: UsageReportV1;
  readonly groupBy: UsageDimensionV1;
  readonly onGroupBy: (dimension: UsageDimensionV1) => void;
  readonly faces?: UsageFaces | undefined;
  readonly onPick: (group: UsageGroupV1) => void;
}) {
  const byTokens = report.totals.modelCalls > 0 && report.groups.some((group) => group.totalTokens.value);
  const size = (group: UsageGroupV1): number => byTokens ? group.totalTokens.value ?? 0 : group.modelCalls + group.toolCalls;
  const top = Math.max(...report.groups.map(size), 1);
  return <section aria-label="Breakdown">
    <div className="seg group-by" role="tablist" aria-label="Break down by">{DIMENSIONS.map(([dimension, label]) => <button key={dimension} type="button" role="tab" aria-selected={groupBy === dimension} onClick={() => onGroupBy(dimension)}>{`By ${label.toLowerCase()}`}</button>)}</div>
    {report.groups.length === 0 ? <p className="a-none">Nothing in this period.</p> : <ul className="rows bars">
      {[...report.groups].sort((a, b) => Number(a.folded !== undefined) - Number(b.folded !== undefined) || size(b) - size(a)).map((group) => {
        const pick = group.key === undefined ? undefined : () => onPick(group);
        const { face } = faces?.group(report.groupBy, group) ?? {};
        const body = <>
          <span className="row-face"><span className="ava solo">{markIn(face ?? { icon: ICON[report.groupBy] })}</span><span className="named"><h4>{groupTitle(group, report.groupBy, faces)}</h4>{trouble(group) ? <span className="s">{trouble(group)}</span> : null}</span></span>
          <span className="gauge"><span style={{ width: `${size(group) / top * 100}%` }} /></span>
          <span className="val num">{byTokens ? `${tokens(size(group))} tokens` : count(size(group), "call")}<span className="s">{worth(group)}</span></span>
        </>;
        const key = group.folded === undefined ? group.key ?? "" : "other";
        return pick ? <li key={key} className="go"><button type="button" className="go-btn" onClick={pick}>{body}</button></li> : <li key={key}>{body}</li>;
      })}
    </ul>}
    {report.groupBy === "skill" ? <p className="a-note">These are tool calls through connections a skill brought. Connect cannot yet see when a harness reads a skill on its own.</p> : null}
  </section>;
}
