import { useState } from "react";

import type { ApprovalRuleV1 } from "../../../../packages/connect/src/contracts/types";
import { useHolds } from "../product-control/Holds";
import { operationName } from "../product-control/tool-words";
import { endsIn } from "./RoomWakeRows";

/** On a harness's page, each call the owner chose to always allow, with Stop allowing on each. It has the same Undo as a removal. */
export function AlwaysAllowed({ rules }: { readonly rules: readonly ApprovalRuleV1[] }) {
  const holds = useHolds();
  const [why, setWhy] = useState<string | null>(null);
  if (holds === null || rules.length === 0) return null;
  // The tool rows' own words, so the name, the button and the Undo all say what the row says.
  const nameOf = (rule: ApprovalRuleV1) => operationName({ operationKey: rule.operationKey, label: rule.tool });
  const forget = async (rule: ApprovalRuleV1) => setWhy(await holds.remove({ kind: "approval_rule", itemId: rule.ruleId, label: `Always allow for ${nameOf(rule)}`, input: {} }) ?? null);
  return (
    <section aria-label="Always allowed">
      <h2>Always allowed</h2>
      <div className="list">
        {rules.map((rule) => (
          <div key={rule.ruleId} className="set">
            <span>{nameOf(rule)}{rule.connection || rule.endsAt ? <small>{[rule.connection, rule.endsAt ? `ends ${endsIn(rule.endsAt)}` : undefined].filter(Boolean).join(", ")}</small> : null}</span>
            <button className="btn sm" type="button" aria-label={`Stop allowing ${nameOf(rule)}`} onClick={() => void forget(rule)}>Stop allowing</button>
          </div>
        ))}
      </div>
      {why ? <p className="line" role="status">{why}</p> : null}
    </section>
  );
}
