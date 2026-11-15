import { useState } from "react";

import type { Thing } from "../data/types";
import type { ProductIntent } from "../product-control/Ceremony";
import { keptSay, settleEdit } from "../product-control/skill-readers";

/** On a harness's page or a Skill's page, each edited copy a detach left on
 *  disk that Connect still manages, with the owner's two answers: keep the
 *  edit, so Connect lets go of it, or, once the harness is attached again,
 *  have Connect write its own copy over it. One line per Package, because
 *  Connect lets go of a Package's copies for a harness together. */
export function KeptCopies({ rows, agentId, onIntent }: { readonly rows: readonly Thing[]; readonly agentId?: string; readonly onIntent: (intent: ProductIntent) => void }) {
  const [why, setWhy] = useState<string | null>(null);
  const seen = new Set<string>();
  const kept = rows.flatMap((row) => {
    const control = row.packageControl;
    if (control === undefined || seen.has(control.packageId)) return [];
    seen.add(control.packageId);
    return (control.harnesses ?? []).filter((harness) => harness.kept?.length && (agentId === undefined || harness.agentId === agentId)).map((harness) => ({ row, harness, label: control.label ?? row.name }));
  });
  if (!kept.length) return null;
  const ask = (change: ReturnType<typeof settleEdit>) => {
    if ("why" in change) { setWhy(change.why); return; }
    setWhy(null);
    onIntent(change.intent);
  };
  return (
    <>
      {kept.map(({ row, harness, label }) => (
        <div key={`${label}:${harness.agentId}`} role="group" aria-label={`${harness.name}'s kept copy of ${label}`}>
          <p className="thing-why">{keptSay(harness, agentId === undefined ? undefined : label)}</p>
          <div className="thing-do">
            <button className="quiet" type="button" onClick={() => ask(settleEdit(row, harness, true))}>Keep my edit</button>
            {harness.attached ? <button className="quiet" type="button" onClick={() => ask(settleEdit(row, harness, false))}>Replace it</button> : null}
          </div>
        </div>
      ))}
      {why ? <p className="thing-why" role="status">{why}</p> : null}
    </>
  );
}
