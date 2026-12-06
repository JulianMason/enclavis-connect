import { doorShort } from "../data/doors";
import { aliasFor, headOf, reachOf, revokeOf, serviceOf, showHead, titleOf, underOf } from "../data/links";
import type { Thing, World } from "../data/types";
import { listed as commaList } from "../data/say";
import { dropFrom, linkIn } from "../data/world";
import type { Flow, FlowStep, Option, Values } from "./types";
import { THIS_MAC } from "../data/platform";

/* Taking a connection away, and the four true things about doing it.
 *
 * It goes here and it goes now. Nothing has to be reached for that to be true,
 * which is why removal never waits on a provider answering.
 *
 * Its siblings are not it. Gmail and Drive under one address are two passes and
 * two sets of permissions, so removing one leaves the other working. The list
 * groups them and the removal does not.
 *
 * The provider is a separate machine and Connect does not control it. Where
 * its pass covers this connection alone, Connect asks it to drop the pass and
 * then says what it knows, which is that it asked. Where one permission covers
 * several of the account's services, or where Connect cannot tell, it does not
 * ask at all: a request that reaches Drive and Calendar because somebody
 * pressed remove on Gmail took authority nobody offered, and no button here
 * can give it back.
 *
 * The profile goes too. A name and a picture Connect never asked anybody for
 * belong to the connection that carried them and to nothing else. */

/** The other connections standing under the same verified identity. */
const kinOf = (world: World, thing: Thing): Thing[] => {
  const head = headOf(thing);
  if (!head) return [];
  return world.connections.marks.filter((t) => t !== thing && headOf(t) === head);
};

/** What Connect will say, and do, about the pass the provider still holds.
 *  One sentence per case, and the case decides whether anything is asked at
 *  all. */
const upstream = (house: string, reach: ReturnType<typeof reachOf>): string | null => {
  switch (reach) {
    case "none": return null;
    case "one":
      return `Connect will ask ${house} to drop this connection's pass. That pass covers this connection and nothing else, and the removal here is done either way.`;
    case "wider":
      return `Connect will not ask ${house} to drop the pass. ${house} holds one permission across several of its services, so dropping it would reach connections you have not asked to remove. Remove it on ${house}'s own connected apps page if you want the permission itself gone.`;
    case "unknown":
      return `Connect will not ask ${house} to drop the pass. It cannot tell whether that pass covers this connection alone, and it will not take that guess with somebody else's permissions. ${house}'s own connected apps page is where the pass can be dropped.`;
  }
};

/** What removal means, in the words of the one being removed. */
const meansFor = (world: World, thing: Thing): string[] => {
  const link = thing.link;
  const house = link?.signed?.house ?? serviceOf(thing);
  const kin = kinOf(world, thing);
  const said = [
    "Your harnesses lose it the moment you press this. Nothing is checked first and nothing has to answer.",
    link?.signed
      ? `Its pass, its list of actions, and the name and picture ${house} returned for it are deleted from ${THIS_MAC}.`
      : `Its way in and its list of actions are deleted from ${THIS_MAC}.`,
  ];
  if (kin.length) {
    said.push(`${commaList(kin.map(serviceOf))} for ${link?.signed?.mail} keep working. Each holds its own pass.`);
  }
  const up = upstream(house, reachOf(thing));
  if (up) said.push(up);
  return said;
};

/** The part that is finished, and is finished the same way in every ending.
 *  It is said first and said whole, because a provider answering no is not a
 *  removal that failed: nothing here waited on the answer. */
const LOCAL = `It is gone from ${THIS_MAC}. The pass, the permissions and the profile are deleted, and your harnesses lost it the moment you pressed remove.`;

const houseOf = (thing: Thing): string => thing.link?.signed?.house ?? serviceOf(thing);

/** What Connect can honestly say once it is done, where nobody was asked. */
const doneFor = (thing: Thing): string => {
  const house = houseOf(thing);
  switch (reachOf(thing)) {
    case "none":
      return `Removed. The way in is deleted from ${THIS_MAC}. Nothing was signed in, so there is nothing to revoke.`;
    case "one":
      return `Removed from ${THIS_MAC}.`;
    default:
      return `Removed here. The pass at ${house} was left alone on purpose, because Connect could not drop it without reaching connections you did not name. Its own connected apps page is where that pass can go.`;
  }
};

/* What came back from the provider, as three endings rather than one.
 *
 * They used to be a single sentence saying the provider had been asked and had
 * not said whether it did. That sentence is true of exactly one of the three,
 * and it read as a shrug over the other two: a provider that confirmed, and a
 * provider that plainly refused and left work to do.
 *
 * Nothing here retries. A refusal repeated is the same refusal, and a request
 * whose outcome cannot be read is not made readable by sending it twice: the
 * second one may be a second revocation of a pass that already went. So the
 * screen says what is left to do and who can do it, and leaves the doing to a
 * person. */
const RESULT: Record<string, (house: string) => { title: string; lines: string[] }> = {
  confirmed: (house) => ({
    title: `${house} confirmed the pass is revoked`,
    lines: [
      LOCAL,
      `${house} answered, and the answer was that the pass is gone from its side too. Nothing is left for you to do.`,
    ],
  }),
  refused: (house) => ({
    title: `${house} refused to drop the pass`,
    lines: [
      LOCAL,
      `${house} answered, and the answer was no. Connect will not ask again on its own. Asking again does not change a refusal.`,
      `Finish it on ${house}'s own connected apps page. That page holds the pass now, and it is the only place that can drop it.`,
    ],
  }),
  unknown: (house) => ({
    title: `${house} did not say what it did`,
    lines: [
      LOCAL,
      `Connect asked ${house} to drop the pass and got back nothing it can read. It cannot prove the pass was revoked, so it does not say it was.`,
      "It will not ask again on its own. A second attempt has the same unreadable answer, and it may be a second revocation of a pass that already went.",
      `Check ${house}'s own connected apps page. If the pass is still listed there, drop it there.`,
    ],
  }),
};

/** The ending, for one connection Connect actually asked about. */
const resultStep = (thing: Thing): FlowStep => {
  const said = RESULT[revokeOf(thing)]!(houseOf(thing));
  return {
    kind: "note",
    title: said.title,
    lines: said.lines,
    more: [
      `Asked: drop the pass held for ${serviceOf(thing)}`,
      "Removal here does not wait on this answer, and is not undone by it.",
    ],
    moreWord: "What was asked",
    cta: "Done",
  };
};

/* The checks a removal is actually made of. The third one is on the list only
   where it happens: a tick reading "Asking the provider to forget it" over a
   removal that deliberately asks nobody is the window claiming the one thing
   this screen exists to be careful about. */
const takeStep = (title: string, done: string, ask: boolean, cta = "Done"): FlowStep => ({
  kind: "wait",
  title,
  list: [
    "Taking it away from your harnesses",
    "Deleting the pass and the profile",
    ...(ask ? ["Asking the provider to drop the pass"] : []),
  ],
  working: "Removing",
  done,
  cta,
});

/** Remove one connection. */
export const dropLinkFlow = (world: World, thing: Thing): Flow => ({
  title: `Remove ${titleOf(thing)}`,
  steps: [
    {
      kind: "note",
      title: `Remove ${titleOf(thing)} for ${underOf(thing)}?`,
      lines: meansFor(world, thing),
      more: [
        `Stored name: ${thing.name}`,
        thing.link?.signed
          ? `Profile held: ${thing.link.signed.name ?? "no name"}, ${thing.link.signed.mail}, from ${thing.link.signed.from}`
          : "No profile held.",
        "Connect deletes its copy. What the provider keeps is the provider's to say.",
      ],
      moreWord: "What is deleted",
      cta: "Remove it",
      danger: true,
    },
    takeStep(
      `Removing ${titleOf(thing)}`,
      doneFor(thing),
      reachOf(thing) === "one",
      reachOf(thing) === "one" ? `What ${houseOf(thing)} said` : "Done",
    ),
    ...(reachOf(thing) === "one" ? [resultStep(thing)] : []),
  ],
  end: (w) => ({ world: dropFrom(w, "connections", thing.name), land: null }),
});

/* Removing several at once, without the words "this group" doing any of the
   work. A heading is a convenience of reading. It holds no pass, so it cannot
   be revoked, and a button that took the heading away would be one press
   standing in for three separate revocations of three separate permissions.
   So: the connections are listed, none is ticked, and what happens is exactly
   what was ticked. */
export const dropGroupFlow = (head: string, rows: Thing[]): Flow => ({
  title: `Remove connections for ${head}`,
  steps: [
    {
      id: "which",
      kind: "multi",
      title: "Which of these should go?",
      options: rows.map((t) => ({
        name: t.name,
        /* The name is the key the connection is stored under, which carries the
           address so a second account cannot overwrite the first. On a list
           standing under that address it would be the address said twice. */
        show: serviceOf(t),
        logo: t.logo,
        icon: t.icon,
        note: `${underOf(t)} · ${t.state}`,
        /* Nothing starts ticked. A list of revocations with the boxes already
           filled is a list that removes three things when somebody meant to
           read it. */
        off: true,
      })) as Option[],
      least: 1,
      needs: "Tick the ones to remove, or cancel.",
      cta: "Next",
    },
    {
      kind: "note",
      title: (v) => `${(v.which as string[])?.length ?? 0} to remove`,
      lines: (v) => {
        const picked = (v.which as string[]) ?? [];
        const going = rows.filter((t) => picked.includes(t.name));
        const staying = rows.filter((t) => !picked.includes(t.name));
        return [
          going.length > 1
            ? `Going: ${commaList(going.map(serviceOf))}. Each is removed on its own, with its own pass deleted.`
            : `Going: ${serviceOf(going[0]!)}. Its pass is deleted with it.`,
          ...(staying.length
            ? [`Staying: ${commaList(staying.map(serviceOf))}. Untouched, and still signed in.`]
            : ["Nothing under this address stays, so the heading goes with them."]),
          /* Asked per connection, because the answer is per connection. One
             sentence about "the provider" over a list of three passes is the
             sentence that made this screen wrong. */
          ...(going.some((t) => reachOf(t) === "one")
            ? [`Connect will ask for the passes it can drop on their own: ${commaList(going.filter((t) => reachOf(t) === "one").map(serviceOf))}.`]
            : []),
          ...(going.some((t) => reachOf(t) !== "one" && reachOf(t) !== "none")
            ? [(() => {
              const quiet = going.filter((t) => reachOf(t) !== "one" && reachOf(t) !== "none");
              const house = head.slice(head.lastIndexOf(" · ") + 3);
              return quiet.length > 1
                ? `${commaList(quiet.map(serviceOf))} are removed here only. Their pass at ${house} covers more than one service, so Connect will not drop it for you.`
                : `${serviceOf(quiet[0]!)} is removed here only. Its pass at ${house} covers more than one service, so Connect will not drop it for you.`;
            })()]
            : []),
        ];
      },
      cta: "Remove them",
      danger: true,
    },
    takeStep(
      "Removing",
      `Removed from ${THIS_MAC}.`,
      rows.some((t) => reachOf(t) === "one"),
      "Next",
    ),
    /* One line per connection, because one line for all of them is the thing
       this screen was wrong about: three passes can end three different ways
       in the same removal. */
    {
      kind: "note",
      /* Only the rows that were asked about get this heading. A screen titled
         "What each provider said" over three passes nobody was asked about is
         the same one-answer-for-everything this file exists to undo. */
      title: (v) => {
        const picked = (v.which as string[]) ?? [];
        return rows.filter((t) => picked.includes(t.name)).some((t) => reachOf(t) === "one")
          ? "What each provider said"
          : "Removed here, and nobody was asked";
      },
      lines: (v) => {
        const picked = (v.which as string[]) ?? [];
        const going = rows.filter((t) => picked.includes(t.name));
        const asked = going.filter((t) => reachOf(t) === "one");
        const quiet = going.filter((t) => reachOf(t) !== "one");
        const owed = asked.filter((t) => revokeOf(t) !== "confirmed");
        return [
          going.length > 1
            ? `They are gone from ${THIS_MAC}. Their passes, permissions and profiles are deleted, and your harnesses lost them the moment you pressed remove.`
            : LOCAL,
          ...asked.map((t) => {
            const house = houseOf(t);
            switch (revokeOf(t)) {
              case "confirmed": return `${serviceOf(t)}: ${house} confirmed the pass is revoked.`;
              case "refused": return `${serviceOf(t)}: ${house} refused to drop the pass.`;
              default: return `${serviceOf(t)}: ${house} said nothing Connect can read.`;
            }
          }),
          ...(quiet.length
            ? [`${commaList(quiet.map(serviceOf))}: removed here only. Connect asked nobody, because that pass covers more than this connection.`]
            : []),
          ...(owed.length
            ? [`Connect will not ask again on its own. For ${commaList(owed.map((t) => serviceOf(t)))}, the provider's own connected apps page is where the pass can still be dropped.`]
            : []),
        ];
      },
      cta: "Done",
    },
  ],
  end: (w: World, v: Values) => {
    const picked = (v.which as string[]) ?? [];
    return {
      world: picked.reduce((acc, name) => dropFrom(acc, "connections", name), w),
      land: null,
    };
  },
});

/* Reading the heading, rather than acting on it.
 *
 * A heading gathers several connections, and until now the only way to learn
 * what stood under it was to open each one and hold the answers in your head.
 * So this says them together: what each is, how it gets in, what it is called
 * by an agent, and when it was last known to work.
 *
 * It writes nothing. That is the point of it. */
export const readGroupFlow = (head: string, rows: Thing[]): Flow => ({
  title: `Everything under ${showHead(rows) ?? head}`,
  steps: [{
    kind: "note",
    title: `${rows.length} connections under this account`,
    lines: rows.map((t) => `${serviceOf(t)} · ${t.state} · ${t.link ? doorShort(t.link.by) : "no way in"} · ${t.link?.checked ? `checked ${t.link.checked}` : "never checked"}`),
    more: [
      ...rows.map((t) => `${serviceOf(t)} · harnesses call it ${t.link?.alias || aliasFor(serviceOf(t), t.link?.signed?.mail)}`),
      "Each holds its own pass and its own permissions. The heading holds none.",
    ],
    moreWord: "What harnesses call them",
    cta: "Close",
  }],
});

/* Naming the heading, and being plain that it is only the heading.
 *
 * There is no group to rename. The words are written onto each connection
 * under the heading, and every one of them keeps its own label, its own alias
 * and its own address. Somebody who reads this as renaming the account would
 * be wrong in a way that matters later, so the screen says which it is. */
export const nameGroupFlow = (head: string, rows: Thing[]): Flow => ({
  title: `Name the heading for ${head}`,
  steps: [{
    id: "said", kind: "field",
    title: "What should this heading say?",
    label: "Heading",
    ...(rows[0]?.link?.head ? { value: rows[0].link.head } : {}),
    placeholder: head,
    mayBeBlank: true,
    note: `Only the words above these ${rows.length} rows. Each connection keeps its own label, its own alias, and the account the provider verified. Empty it to go back to the address.`,
    cta: "Save it",
  }],
  end: (w: World, v: Values) => {
    const said = String(v.said || "").trim();
    return {
      /* Empty puts the verified address back, rather than leaving a blank
         heading over rows that need one. */
      world: rows.reduce((acc, t) => linkIn(acc, t.name, { head: said || undefined }), w),
      land: null,
    };
  },
});
