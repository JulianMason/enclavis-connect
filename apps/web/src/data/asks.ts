import { limitFor, LIMIT_WORD, mayUse } from "./access";
import { ASKS, limitRule, standFor, SHUT } from "./acts";
import { accountOf, serviceOf, titleOf } from "./links";
import type { Act, Attend, Thing, World } from "./types";

/* An agent stopped part way through, and it is standing there until you say.
 *
 * The queue is seeded, and nothing about the answer is. Every one of these is
 * worked out against the world at the moment you open it: who may use the
 * account now, how far they may go now, what the connection says about this
 * one action now. So narrowing access, blocking the action or removing the
 * account while a request waits ends it by itself, and the ending is a fact
 * rather than a scripted screen.
 *
 * Nothing here owns a credential, a package or an attachment. A waiting
 * request is a paused operation and a set of arguments, and answering it is
 * the only thing this file writes. */

/** One agent, stopped at one action on one account. */
export interface Ask {
  id: string;
  /** The agent that is asking, by the name it is attached under. */
  agent: string;
  /** The connection, stored under service and account together, so two
   *  mailboxes at one provider are never one row. */
  conn: string;
  area: string;
  act: string;
  /** What will change if this goes ahead. One sentence, in the words of the
   *  thing that changes rather than the call that changes it. */
  does: string;
  /** The arguments that decide whether you would say yes. Not the whole call:
   *  a page of JSON is a page nobody reads before pressing Approve. */
  args: Array<[string, string]>;
  /** How long it has stood there. */
  waited: string;
  /** Seeded already past its life, so an expiry can be walked rather than
   *  described. */
  late?: boolean;
}

export type AskEnd = "waiting" | "gone" | "changed" | "expired";

/** What the world says about this request right now. */
export interface AskNow {
  end: AskEnd;
  /** The heading the result screen carries. */
  title: string;
  /** Why it ended that way, in one sentence. */
  say: string;
}

const connOf = (world: World, ask: Ask): Thing | undefined =>
  world.connections.marks.find((c) => c.name === ask.conn);

const actOf = (conn: Thing, ask: Ask): Act =>
  (conn.acts ?? []).find((a) => a.name === ask.area)?.acts.find((x) => x.name === ask.act)
    ?? { name: ask.act, rule: ASKS };

/** The ending, worked out rather than remembered. */
export const askNow = (world: World, ask: Ask): AskNow => {
  const conn = connOf(world, ask);
  if (!conn || conn.idle) {
    return {
      end: "gone",
      title: "Access changed",
      say: `${ask.conn} is no longer connected, so there is nothing left to approve. Nothing ran.`,
    };
  }
  const agent = world.agents.marks.find((a) => a.name === ask.agent);
  if (!agent || agent.idle) {
    return {
      end: "changed",
      title: "Access changed",
      say: `${ask.agent} is no longer attached, so this request cannot be carried out. Nothing ran.`,
    };
  }
  if (!mayUse(conn, ask.agent)) {
    return {
      end: "changed",
      title: "Access changed",
      say: `${ask.agent} no longer has access to ${titleOf(conn)} · ${accountOf(conn)}. Nothing ran.`,
    };
  }
  const limit = limitFor(conn, ask.agent);
  const stand = standFor(serviceOf(conn), limit, actOf(conn, ask));
  if (stand === SHUT) {
    return {
      end: "changed",
      title: "Access changed",
      /* Say which layer stopped it. A limit of Read only is the agent's own
         ceiling; a blocked action is the account's, and applies to every
         agent. Naming the wrong one sends the reader to the wrong screen. */
      say: limitRule(limit, ask.act) === SHUT
        ? `${ask.act} is blocked for ${ask.agent} on this account now, under ${LIMIT_WORD[limit]}. Nothing ran.`
        : `${ask.act} is blocked on this account now, for every harness. Nothing ran.`,
    };
  }
  if (ask.late) {
    return {
      end: "expired",
      title: "This request has expired",
      say: `${ask.agent} stopped waiting for an answer, so approving it now would start a different operation. Nothing ran.`,
    };
  }
  return { end: "waiting", title: "Waiting for you", say: "" };
};

/* ---------------- the queue ---------------- */

/* Three, because one is a demonstration and three is a queue: one ordinary
   send, one deletion under an agent that is otherwise allowed to write, and
   one that has already outlived its answer. */
export const ASKS_SEED: Ask[] = [
  {
    id: "ask-gmail-send",
    agent: "Claude Code",
    conn: "Gmail · jay@enclavis.ai",
    area: "Mail",
    act: "Send a message",
    does: "Sends one email from jay@enclavis.ai. Sent mail cannot be called back.",
    args: [
      ["To", "hannah@northwind.example"],
      ["Subject", "Northwind pilot, revised dates"],
      ["Body", "214 words, no attachment"],
    ],
    waited: "4 minutes ago",
  },
  {
    id: "ask-linear-delete",
    /* Codex may write on Linear, and deletion still stopped, which is the
       whole of what Allow changes promises. */
    agent: "Codex",
    conn: "Linear · jay@enclavis.ai",
    area: "Issues",
    act: "Delete an issue",
    does: "Removes one issue from the Enclavis workspace. Linear keeps it for 30 days and then it is gone.",
    args: [
      ["Issue", "ENC-418, a duplicate of ENC-402"],
      ["Team", "Enclavis"],
    ],
    waited: "12 minutes ago",
  },
  {
    id: "ask-github-force",
    agent: "Hermes",
    conn: "GitHub · jay@enclavis.ai",
    area: "Branches",
    act: "Force push to a branch",
    does: "Rewrites the history of one branch. Any commit nobody else has cannot be recovered.",
    args: [
      ["Branch", "release/2026-09"],
      ["Repository", "enclavis/connect"],
    ],
    waited: "2 hours ago",
    late: true,
  },
];

export const asksIn = (world: World): Ask[] => world.asks ?? [];

export const askById = (world: World, id: string): Ask | undefined =>
  asksIn(world).find((a) => a.id === id);

/** An answered request leaves the queue and leaves nothing behind. There is no
 *  second copy of it to answer twice, which is the whole of "it must not start
 *  a duplicate operation": the invocation was paused, and answering releases
 *  that one or ends it. */
export const answerAsk = (world: World, id: string): World =>
  ({ ...world, asks: asksIn(world).filter((a) => a.id !== id) });

/* ---------------- saying it on Home ---------------- */

/** One waiting request, in the shape the Needs you band already reads. */
export const askAttend = (world: World, ask: Ask): Attend => {
  const conn = connOf(world, ask);
  const now = askNow(world, ask);
  const where = conn ? `${titleOf(conn)} · ${accountOf(conn)}` : ask.conn;
  return {
    id: ask.id,
    title: `${ask.agent} is waiting to ${ask.act.toLowerCase()}`,
    body: now.end === "waiting"
      ? `${where}. ${ask.does}`
      : `${where}. Something has changed since it asked, and it can no longer run.`,
    level: "Waiting",
    act: now.end === "waiting" ? "Read it and decide" : "See what changed",
    detail: `${ask.area} · ${ask.act} · asked ${ask.waited}`,
    logo: conn?.logo,
    mark: conn?.mark,
  };
};

/** Every waiting request, oldest question first. */
export const askAttends = (world: World): Attend[] =>
  asksIn(world).map((a) => askAttend(world, a));
