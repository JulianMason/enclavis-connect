import { useState } from "react";

import type { PackageHarness } from "../data/types";
import { onDesktop, revealSkillFolder } from "./account-live";
import { FINDER } from "../data/platform";

/** On a Skill's page in the desktop window, a way to see each harness folder
 *  that holds its copy in Finder. The browser cannot reach Finder, so it shows
 *  nothing. */
export function SkillFolders({ harnesses }: { harnesses: readonly PackageHarness[] }) {
  const [said, setSaid] = useState<string | null>(null);
  const holders = harnesses.filter((harness) => harness.copy === "has" && harness.skillRoot !== undefined);
  if (!onDesktop() || holders.length === 0) return null;
  const show = (harness: PackageHarness) => {
    setSaid(null);
    revealSkillFolder(harness.agentId).catch((error: unknown) => setSaid(error instanceof Error ? error.message : `${FINDER} could not show that folder.`));
  };
  return (
    <>
      <div className="thing-do" role="group" aria-label={`Show in ${FINDER}`}>
        {holders.map((harness) => (
          <button key={harness.agentId} type="button" className="quiet" title={`Show ${harness.skillRoot} in ${FINDER}`} onClick={() => show(harness)}>
            {holders.length === 1 ? `Show in ${FINDER}` : `Show ${harness.name}'s folder`}
          </button>
        ))}
      </div>
      {said ? <p className="thing-why" role="status">{said}</p> : null}
    </>
  );
}
