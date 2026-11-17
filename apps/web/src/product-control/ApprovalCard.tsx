import { useState } from "react";

import type { ApprovalCardV1 } from "../../../../packages/connect/src/contracts/types";

const SHORT = 160;

/* One argument: its label and what the harness sends. A long value shows its start, and the rest on request. */
const Field = ({ label, value }: { label: string; value: string }) => {
  const [open, setOpen] = useState(false);
  const long = value.length > SHORT;
  return <div>
    <dt>{label}</dt>
    <dd className="said-value">{long && !open ? `${value.slice(0, SHORT)}…` : value || "Empty"}</dd>
    {long ? <button className="field-act" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button> : <span></span>}
  </div>;
};

/** What a waiting call would do, read before the owner answers: who asks, which tool, where, and with what. */
export const ApprovalCard = ({ card }: { card: ApprovalCardV1 }) => <dl className="fields">
  <div><dt>Harness</dt><dd>{card.harness}</dd><span></span></div>
  <div><dt>Tool</dt><dd>{card.tool}</dd><span></span></div>
  {card.destructive ? <div><dt>Effect</dt><dd className="bad">Deletes</dd><span></span></div> : null}
  {card.connection ? <div><dt>Connection</dt><dd>{card.connection}</dd><span></span></div> : null}
  {card.sendsTo ? <div><dt>Sends to</dt><dd>{card.sendsTo}</dd><span></span></div> : null}
  {card.fields.map((field, index) => <Field key={`${field.label}-${index}`} label={field.label} value={field.value} />)}
</dl>;
