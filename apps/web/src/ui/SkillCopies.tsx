import { copyHurt, copyLine, type Copy } from "../data/skill-state";
import type { Thing } from "../data/types";
import type { Flow } from "../flows/types";
import { settleCopyFlow } from "../flows/skill-manage";

/* ==================== where a skill is actually written ====================

   Enabled is one word, and Connect writes a copy of the skill into each
   agent's own folder, so enabled is really one fact per agent. A single word
   over five agents hid the one whose copy never landed and the one somebody
   edited on disk, and both of those are the only reason anybody opens this.

   The words are the plain ones. Nothing here says "projection", because the
   person reading it has a file in a folder and not a mechanism. */
export const SkillCopies = ({ thing, start }: {
  thing: Thing;
  start: (flow: Flow | Promise<Flow>) => void;
}) => {
  const copies: Copy[] = thing.copies ?? [];
  return (
    <div className="keys" key="copies">
      {copies.length ? (
        <ul>
          {copies.map((c) => {
            const hurt = copyHurt(c);
            return (
              <li key={c.agent} className={`k${hurt ? " out" : " on"}`}>
                <span className="k-said">{c.agent}</span>
                <span className="k-word">{copyLine(c)}</span>
                {/* Only a copy that wants somebody has a button. A copy that
                    matches Connect has nothing to settle, and a button under
                    it would be an offer to fix what is not broken. */}
                {hurt ? (
                  <button className="pill" onClick={() => start(settleCopyFlow(thing, c))}>
                    {c.state === "edited" ? "Choose which to keep" : "Settle it"}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="k-note">No harness holds a copy of this skill.</p>
      )}
      {/* One line, and it is the whole reason a skill is safe to take from a
          stranger. It sits under the copies because that is where somebody is
          looking at files landing on their disk. */}
      <p className="k-note">
        A copy is the writing, and nothing else. It carries no key and no
        permission of its own.
      </p>
    </div>
  );
};
