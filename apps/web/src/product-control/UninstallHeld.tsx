import { WarnNote } from "../ui/Note";
import type { ProductIntent } from "./Ceremony";
import { heldBack, planNotes, settleInstead } from "./skill-readers";

type PackageIntent = Extract<ProductIntent, { kind: "package_action" }>;

/** On a removal an edited copy holds back, Connect's own warning, and next to
 *  the remove action the two ways out for each copy it names: keep the edit or
 *  have Connect write its copy over it. Either one comes back here to remove. */
export function UninstallHeld({ intent, plan, onSwitch }: { readonly intent: PackageIntent; readonly plan: unknown; readonly onSwitch?: (intent: ProductIntent) => void }) {
  const notes = planNotes(plan);
  if (!notes.length) return null;
  const held = heldBack(intent, plan);
  return (
    <>
      {notes.map((note) => <WarnNote key={note}>{note}</WarnNote>)}
      {onSwitch ? held.map((harness) => {
        const keep = settleInstead(intent, harness, true);
        const replace = settleInstead(intent, harness, false);
        return (
          <div key={harness.agentId} className="note-acts" role="group" aria-label={`${harness.name}'s edited copy`}>
            {keep ? <button className="pill" type="button" onClick={() => onSwitch(keep)}>{held.length > 1 ? `Keep my edit in ${harness.name}` : "Keep my edit"}</button> : null}
            {replace ? <button className="pill" type="button" onClick={() => onSwitch(replace)}>{held.length > 1 ? `Replace it in ${harness.name}` : "Replace it"}</button> : null}
          </div>
        );
      }) : null}
    </>
  );
}
