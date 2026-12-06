import type { Field, Key, Thing, Turn } from "./types";
import { THIS_MAC } from "./platform";

/* A place can hold more than one key, and three facts are told about the set:
   which one is home, which one is doing the work, and what Connect does when
   those two have to come apart. They used to be one fact, "In use", which
   meant a key that hit a limit handed its place away for good and nothing ever
   went home again. */

export const inUse = (keys?: Key[]): Key | undefined => (keys ?? []).find((k) => k.state === "In use");

/** The key work starts from and comes back to. A set with none, which is any
 *  set written before there was such a thing, treats the first as home. */
export const homeKey = (keys?: Key[]): Key | undefined =>
  (keys ?? []).find((k) => k.home) ?? (keys ?? [])[0];

/** What to call a key out loud. Nobody memorises a key, so the name you gave
 *  it leads and the last four stand beside it as proof of which one it is. */
export const keyName = (k: Key): string => k.said || k.tail;

/* A limit passes on its own, so it is said as a time. A key the provider has
   stopped accepting does not, so it is said as the one thing to do about it. */
export const keyWord = (k: Key): string =>
  k.limit ? `Rate limited until ${k.limit}`
    : k.state === "Needs attention" ? "Not accepted. Replace it"
      : k.state;

/** A key that could take the work if it were asked to. */
export const canWork = (k: Key): boolean => !k.limit && k.state !== "Needs attention";

/** The one line the provider page shows before you ask for the list. It names
 *  the key rather than counting the set twice, because "3 keys · 3 keys" is
 *  what a count of the working one comes to. */
export const keyLine = (keys: Key[]): string => {
  const now = inUse(keys);
  const many = keys.length === 1 ? "1 key" : `${keys.length} keys`;
  return now ? `${many} · using ${keyName(now)}` : `${many} · none in use`;
};

/** A key wears the name you gave it and the last four of itself, because the
 *  whole of it is a secret and the last four is enough to prove which one the
 *  name is attached to. */
export const aKey = (
  said: string,
  tail: string,
  state: Key["state"] = "Spare",
  limit: string | null = null,
  at: string | null = null,
): Key => ({ said, tail: `…${tail}`, state, limit, at });

/** The one work comes back to. Written as a wrapper rather than a sixth
 *  argument to aKey, because five positional arguments already ask too much of
 *  whoever reads the seed. */
export const atHome = (k: Key): Key => ({ ...k, home: true });

/* ---------------- what happens when a key stops working ---------------- */

/** The three rules, in the order they take control away from Connect and give
 *  it to you. Each says what it does in one line, because a radio labelled
 *  "Automatic failover" is a word, not an answer. */
export const TURNS: Array<{ turn: Turn; word: string; said: string }> = [
  {
    turn: "limit", word: "Move when a key hits a limit",
    said: "Work moves to the next spare and comes back to the default when the limit passes.",
  },
  {
    turn: "spread", word: "Spread work across every key",
    said: "Each turn goes to the next key that works, so no one key reaches a limit first.",
  },
  {
    turn: "stay", word: "Stay on the default key",
    said: "Work never moves on its own. If the default stops, work stops and tells you.",
  },
];

export const turnOf = (turn?: Turn) => TURNS.find((t) => t.turn === (turn ?? "limit")) ?? TURNS[0]!;

/** The line under the list. It says what the rule did if it has run, and what
 *  the rule is if it has not, because a rule nobody can see is a rule nobody
 *  agreed to. */
export const keyNote = (keys: Key[], turn?: Turn): string => {
  const hit = keys.find((k) => k.limit);
  if (!hit) return turnOf(turn).said;
  const at = hit.at ? ` at ${hit.at}` : "";
  return turn === "stay"
    ? `${keyName(hit)} hit its limit${at}. Work stopped, because nothing moves on its own.`
    : `${keyName(hit)} hit its limit${at}. Work moved on its own.`;
};

/** Rotate can only hand the work to a key that is not sitting out a limit. */
export const canTurn = (keys?: Key[]): boolean =>
  (keys ?? []).some((k) => k.state !== "In use" && canWork(k));

/** The last four of whatever was typed in, because the whole of it is a
 *  secret and this is enough to tell one from another. */
export const tail = (text?: string | null): string => (text || "").replace(/\s/g, "").slice(-4) || "0000";

/* ---------------- models ---------------- */

/** Who a model is offered to, said the same way in the list and on its own
 *  page. Two names still fit on the line. More than two is a number, because
 *  a line of seven names is a paragraph. */
export const offerWord = (offer: Thing["offer"]): string =>
  !offer ? "Not offered"
    : offer === "all" ? "Every harness"
      : offer.length > 2 ? `${offer.length} harnesses`
        : offer.join(" · ");

/** A model reads the same way every time, so it is written once. It wears
 *  the mark of the place it comes from, and it carries who may use it. */
export const model = (
  name: string,
  from: string,
  logo: string | undefined,
  context: string,
  cost: string,
  offer: Thing["offer"] = "all",
): Thing => ({
  name, logo, from, offer, context, cost, state: "Ready",
  meta: `${from} · ${context} context`,
  fields: [
    ["Comes from", from],
    ["Context", context],
    ["Cost", cost],
    ["Harness access", offerWord(offer), "Change"],
  ] as Field[],
});

export const LOCAL_COST = `None. It runs on ${THIS_MAC}`;

/** A row offers the whole family, "Claude Pro or Max". Once you are in, you are
 *  in one of them, so the line under the name says the first and shortest. */
/* A place that sells no subscription is never asked this, but the word still
   has to answer for one, because the type says it may not have a plan. */
export const planWord = (p: { plan?: string }): string =>
  (p.plan ?? "a subscription").split(" or ")[0] ?? "a subscription";
