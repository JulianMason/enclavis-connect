import { UPDATE } from "../data/connect";
import type { Stage, World } from "../data/types";
import type { Flow, Snag } from "./types";
import { THIS_MAC } from "../data/platform";

/* ==================== updating Connect ====================

   Connect updates Connect. It does not update the models, the agents, the
   skills or the packages, and the review says so in its own line, because
   "update" is a word people have been trained to read as "everything".
   Somebody who expected their agent to come up to date would install this,
   find the agent exactly as it was, and conclude the update had failed.

   The four ways it goes wrong are written down beside the way it goes right,
   because each of them leaves the machine somewhere different and only one of
   them is a thing the reader has to act on. */

/** What is left running after each failure. This is the sentence somebody
 *  actually needs: not what stopped, but what they have now. */
const SNAGS: Record<string, Snag> = {
  download: {
    say: "The download did not finish",
    why: `Connect ${UPDATE.from} is still running and is untouched. Nothing was installed.`,
    tech: "Fetching update-0.9.5.tar.gz from enclavis.ai stopped at 22 of 38 MB after the connection reset. The partial file was removed.",
    fix: "Try it again",
  },
  signature: {
    say: "The signature did not match, so nothing was installed",
    why: `Connect refused the file rather than run it. Connect ${UPDATE.from} is still running and is untouched.`,
    tech: "The archive is signed by a key this copy of Connect was not installed with. Connect does not install an update it cannot attribute, even from its own address. The file was deleted.",
    fix: "Check again",
  },
  interrupted: {
    say: "The installation was interrupted, and the version you had was put back",
    why: `Connect ${UPDATE.from} is running again, exactly as it was. Nothing of yours was touched at any point.`,
    tech: "Writing the new application was cut short. Connect restored the copy it had kept aside and verified it before starting it.",
    fix: "Try it again",
  },
  restart: {
    say: `Connect ${UPDATE.to} is installed, but it did not start`,
    why: `The new version is on ${THIS_MAC} and will run when you start it. Your harnesses have no models and no connections until then.`,
    tech: "The new application was written and verified. connectd exited immediately on first start with status 1 and wrote nothing to its log.",
    fix: "Start Connect",
  },
};

/** The review. Everything that decides the answer is on one screen: which
 *  version, what changed, where it came from, whether the signature holds,
 *  whether Connect has to restart, and what is emphatically not included. */
export const updateFlow = (stage: Stage): Flow => {
  const ending = stage.updateEnd;
  return {
    title: "Update Connect",
    /* Only a clean run leaves Connect ready. The one failure that leaves it
       down says so and offers the way back up. */
    becomes: ending === undefined ? "Ready" : ending === "restart" ? "Stopped" : undefined,
    steps: [
      {
        kind: "note",
        title: `Connect ${UPDATE.from} would become ${UPDATE.to}.`,
        lines: [
          ...UPDATE.changed,
          /* The line the whole screen exists for. It sits with the changes
             rather than under a fold, because it is the thing most likely to
             be assumed wrongly. */
          "Only Connect is updated. Your models, your harnesses, your skills and your packages are left exactly as they are",
          UPDATE.restarts
            ? "Connect restarts to swap itself over. Anything a harness is doing at that moment stops"
            : "Connect does not need to restart",
        ],
        cta: "Install update",
        no: "Later",
        moreWord: "Where it came from",
        more: [
          `From ${UPDATE.source}`,
          UPDATE.signature,
          `${UPDATE.size}, published 29 August 2026`,
          "Connect will not install an update whose signature it cannot check, even from its own address",
        ],
        /* Later is an answer, not a way out. It closes and leaves the notice
           where it was, so the update is still there to come back to. */
        then: (ok: boolean) => (ok
          ? [{
            kind: "wait" as const, title: "Updating",
            working: `Installing Connect ${UPDATE.to}`,
            list: ["Download the update", "Check the signature", "Install it", "Restart Connect"],
            done: `Connect ${UPDATE.to} is installed and running. Nothing else was changed.`,
            cta: "Close",
            snag: ending ? SNAGS[ending] ?? null : null,
          }]
          : [{
            kind: "note" as const, title: "Left for later.",
            lines: [
              `Connect ${UPDATE.from} keeps running`,
              "The update stays on Home and in Needs you until you install it",
            ],
            cta: "Close",
          }]),
      },
    ],
    end: (world: World) => ({ world }),
  };
};
