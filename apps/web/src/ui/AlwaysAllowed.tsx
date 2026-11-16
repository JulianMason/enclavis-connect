import { useState } from "react";

import type { ApprovalRuleV1 } from "../../../../packages/connect/src/contracts/types";
import { useHolds } from "../product-control/Holds";

/** On a harness's page, each call the owner chose to always allow, with Forget on each. Forget has the same Undo as a removal. */
export function AlwaysAllowed({ rules }: { readonly rules: readonly ApprovalRuleV1[] }) {
  const holds = useHolds();
  const [why, setWhy] = useState<string | null>(null);
  if (holds === null) return null;
  const forget = async (rule: ApprovalRuleV1) => setWhy(await holds.remove({ kind: "approval_rule", itemId: rule.ruleId, label: `Always allow for ${rule.tool}`, input: {} }) ?? null);
  return (
    <div role="group" aria-label="Always allowed">
      <p className="thing-why">Always allowed. These calls run without asking you.</p>
      <dl className="fields">
        {rules.map((rule) => (
          <div key={rule.ruleId}>
            <dt>{rule.tool}</dt>
            <dd>{rule.connection ?? ""}</dd>
            <button className="field-act" type="button" aria-label={`Forget always allow for ${rule.tool}`} onClick={() => void forget(rule)}>Forget</button>
          </div>
        ))}
      </dl>
      {why ? <p className="thing-why" role="status">{why}</p> : null}
    </div>
  );
}
