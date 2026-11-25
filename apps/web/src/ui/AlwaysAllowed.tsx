import { useState } from "react";

import type { ApprovalRuleV1 } from "../../../../packages/connect/src/contracts/types";
import { useHolds } from "../product-control/Holds";
import { operationName } from "../product-control/tool-words";
import { ago } from "./RoomWakeRows";

/** On a harness's page, each call the owner chose to always allow, with Stop allowing on each. It has the same Undo as a removal. */
export function AlwaysAllowed({ rules }: { readonly rules: readonly ApprovalRuleV1[] }) {
  const holds = useHolds();
  const [why, setWhy] = useState<string | null>(null);
  if (holds === null || rules.length === 0) return null;
  const forget = async (rule: ApprovalRuleV1) => setWhy(await holds.remove({ kind: "approval_rule", itemId: rule.ruleId, label: `Always allow for ${rule.tool}`, input: {} }) ?? null);
  return (
    <section aria-label="Always allowed">
      <h2>Always allowed</h2>
      <div className="list">
        {rules.map((rule) => (
          <div key={rule.ruleId} className="set">
            <span>{operationName({ operationKey: rule.operationKey, label: rule.tool })}{rule.connection || rule.endsAt ? <small>{[rule.connection, rule.endsAt ? `ends ${ago(rule.endsAt)}` : undefined].filter(Boolean).join(", ")}</small> : null}</span>
            <button className="btn sm" type="button" aria-label={`Stop allowing ${rule.tool}`} onClick={() => void forget(rule)}>Stop allowing</button>
          </div>
        ))}
      </div>
      {why ? <p className="line" role="status">{why}</p> : null}
    </section>
  );
}
