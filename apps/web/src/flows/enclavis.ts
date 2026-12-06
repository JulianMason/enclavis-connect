import { HOST, hostedFor, hostedNow, hostedOut } from "../data/enclavis";
import type { World } from "../data/types";
import type { Flow } from "./types";
import { THIS_MAC } from "../data/platform";

/* Signing out of the Enclavis Account.
 *
 * Signing out is not a settings toggle. It takes away every hosted model and
 * every managed integration at once, and an agent that was leaning on one
 * stops. So it is a screen that says what goes, names who is affected, and
 * only then offers the word.
 *
 * What it must never do is quietly repair itself. Connect does not move an
 * agent onto a different model to keep it running: that would be Connect
 * choosing, in silence, which model reads that agent's work. */

/** A list of names, read the way somebody would say it. Joining ten agents
 *  with "and" was a sentence nobody could get to the end of. */
const named = (list: string[]): string =>
  list.length < 3 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;

/** Who is standing on hosted work right now.
 *
 *  An agent that would stop is named, however many there are, because that is
 *  the fact somebody has to weigh. An agent that merely has less to reach for
 *  is counted once it is a crowd: ten names in a row is a list nobody reads,
 *  and it buries the one line that mattered. */
const standing = (world: World): string[] => {
  const on = hostedFor(world);
  if (!on.length) return [`Nothing is running on ${HOST} right now.`];
  const stops = on.filter((r) => r.only).map((r) => r.agent);
  const thins = on.filter((r) => !r.only).map((r) => r.agent);
  return [
    ...(stops.length
      ? [`${named(stops)} ${stops.length > 1 ? "have" : "has"} no local model to fall back on and will stop.`]
      : []),
    ...(thins.length
      ? [thins.length > 3
        ? `${thins.length} harnesses keep working on what is on ${THIS_MAC}, with less to reach for.`
        : `${named(thins)} ${thins.length > 1 ? "keep" : "keeps"} working on what is on ${THIS_MAC}, with less to reach for.`]
      : []),
  ];
};

export const signOutFlow = (world: World): Flow => {
  const held = hostedNow(world);
  return {
    title: `Sign out of ${HOST}`,
    steps: [{
      kind: "note",
      id: "out",
      title: `Sign out of ${HOST}?`,
      danger: true,
      lines: [
        `${held.models.length} hosted models and ${held.links.length === 1 ? "1 managed integration" : `${held.links.length} managed integrations`} become unavailable straight away.`,
        "Your local models, Connections, Skills, Packages and every harness attachment stay exactly as they are.",
        ...standing(world),
        `Nothing is deleted from your ${HOST} Account. Signing back in brings all of it back.`,
      ],
      more: [
        "Hosted rows leave the Models and Connections lists. Nothing local moves.",
        "No harness is rewritten. A harness that was granted a hosted model keeps that grant, waiting.",
        "Connect will not put a different model in its place. A silent substitution would change who reads that harness's work without asking you.",
        "The application menu goes back to reading Sign in to Enclavis.",
      ],
      moreWord: "Exactly what changes",
      cta: "Sign out",
      no: "Stay signed in",
    }],
    end: (w, v) =>
      v["out"] === false
        ? { world: w, land: null }
        : { world: hostedOut(w), land: null, signs: "out" },
  };
};
