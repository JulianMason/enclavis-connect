import { count, money, tokens } from "../../data/say";
import { ICONS, markIn } from "../icons";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../Menu";
import type { UsageFaces } from "../usage-faces";
import type { UsageDimensionV1, UsageGroupV1, UsageReportV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { PARTS, partsOf, partsSum } from "./parts";
import { groupTitle } from "./rows";
import { DIMENSIONS, ICON, split, trouble } from "./words";

/** What a group cost, said once: reported first, then an estimate, then what plan use was worth.
 *  Model calls with none of the three have no known price. */
const worth = (group: UsageGroupV1): string => group.costUsd.value !== undefined ? `${money(group.costUsd.value)} spent` : group.estimatedCostUsd.value !== undefined ? `${money(group.estimatedCostUsd.value)} estimated` : group.apiValueUsd.value !== undefined ? `${money(group.apiValueUsd.value)} API value` : group.modelCalls ? "No known price" : "";
const by = (label: string): string => `By ${label.toLowerCase()}`;
/** A row wears the warning mark only when at least this share of its calls failed or ended with no known result.
 *  Fewer is the usual retry noise of a busy model; the count stays in the row's title either way. */
const FLAG_SHARE = 0.05;
const flagged = (group: UsageGroupV1): boolean => { const bad = group.failed + group.effectUnknown; return bad > 0 && bad >= FLAG_SHARE * (group.modelCalls + group.toolCalls); };

/** Where the period went, by one dimension at a time: a name, a bar and one figure a row, the rest on hover.
 *  Picking a row narrows the whole screen to it. */
export function Breakdown({ report, groupBy, onGroupBy, faces, onPick }: {
  readonly report: UsageReportV1;
  readonly groupBy: UsageDimensionV1;
  readonly onGroupBy: (dimension: UsageDimensionV1) => void;
  readonly faces?: UsageFaces | undefined;
  readonly onPick: (group: UsageGroupV1) => void;
}) {
  const parts = (group: UsageGroupV1) => partsOf(group.inputTokens.value, group.cachedInputTokens.value, group.cacheWriteTokens.value, group.outputTokens.value);
  const byTokens = report.totals.modelCalls > 0 && report.groups.some((group) => partsSum(parts(group)));
  const size = (group: UsageGroupV1): number => byTokens ? partsSum(parts(group)) : group.modelCalls + group.toolCalls;
  const top = Math.max(...report.groups.map(size), 1);
  return <section aria-label="Breakdown">
    <Menu>
      <MenuTrigger asChild><button type="button" className="add group-by" title="Break down by">{ICONS.filter}{by(DIMENSIONS.find(([dimension]) => dimension === groupBy)?.[1] ?? "")}</button></MenuTrigger>
      <MenuContent align="start">
        <MenuRadioGroup value={groupBy} onValueChange={(value) => { const picked = DIMENSIONS.find(([dimension]) => dimension === value); if (picked) onGroupBy(picked[0]); }}>
          {DIMENSIONS.map(([dimension, label]) => <MenuRadioItem key={dimension} value={dimension}>{by(label)}</MenuRadioItem>)}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
    {report.groups.length === 0 ? <p className="a-none">Nothing in this period.</p> : <ul className="rows bars lean">
      {[...report.groups].sort((a, b) => Number(a.folded !== undefined) - Number(b.folded !== undefined) || size(b) - size(a)).map((group) => {
        const pick = group.key === undefined ? undefined : () => onPick(group);
        const { face } = faces?.group(report.groupBy, group) ?? {};
        const name = groupTitle(group, report.groupBy, faces);
        const calls = group.modelCalls + group.toolCalls;
        const tip = [name, group.modelCalls ? split(group.inputTokens.value, group.cachedInputTokens.value, group.cacheWriteTokens.value, group.outputTokens.value, group.reasoningTokens.value) : "", [worth(group), count(calls, "call"), trouble(group)].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
        const body = <>
          <span className="row-face"><span className="ava solo">{markIn(face ?? { icon: ICON[report.groupBy] })}</span><span className="named"><h4>{name}</h4></span></span>
          <span className="gauge">{byTokens ? <span className="parts" style={{ width: `${size(group) / top * 100}%` }}>{PARTS.map((kind) => <i key={kind.key} style={{ width: `${parts(group)[kind.key] / (size(group) || 1) * 100}%`, background: kind.tone }} />)}</span> : <span style={{ width: `${size(group) / top * 100}%` }} />}</span>
          <span className="val num">{byTokens ? tokens(size(group)) : count(calls, "call")}{flagged(group) ? <span className="row-flag" role="img" aria-label={trouble(group)}>{ICONS.warn}</span> : null}</span>
        </>;
        const key = group.folded === undefined ? group.key ?? "" : "other";
        return pick ? <li key={key} className="go"><button type="button" className="go-btn" title={tip} onClick={pick}>{body}</button></li> : <li key={key} title={tip}>{body}</li>;
      })}
    </ul>}
    {report.groupBy === "skill" ? <p className="a-note">These are tool calls through connections a skill brought. Connect cannot yet see when a harness reads a skill on its own.</p> : null}
  </section>;
}
