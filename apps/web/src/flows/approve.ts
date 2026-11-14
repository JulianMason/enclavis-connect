import { limitFor, LIMIT_WORD } from "../data/access";
import { answerAsk, askNow, type Ask } from "../data/asks";
import { accountOf, titleOf } from "../data/links";
import type { Thing, World } from "../data/types";
import { marksOf } from "../data/world";
import type { Flow, FlowStep } from "./types";

/* Answering one waiting request.
 *
 * The screen holds the five facts somebody needs to say yes: who is asking,
 * which account it is asking about, what it wants to do, what that changes,
 * and the arguments that decide it. Approve once and Deny stand together,
 * because they are two answers to one question.
 *
 * The state is worked out when the screen opens and worked out again when the
 * answer lands, so an approval can never spend an answer that no longer fits
 * the permission. A request that has been overtaken says Access changed and
 * describes no effect, because there was none. */

const connIn = (world: World, ask: Ask): Thing | undefined =>
  marksOf(world, "connections").find((c) => c.name === ask.conn);

const where = (world: World, ask: Ask): string => {
  const c = connIn(world, ask);
  return c ? `${titleOf(c)} · ${accountOf(c)}` : ask.conn;
};

/** The ending for an answer that cannot be carried out. It says what changed
 *  and that nothing ran, and it never describes an effect. */
const changedStep = (world: World, ask: Ask): FlowStep => {
  const now = askNow(world, ask);
  return {
    kind: "note",
    title: now.title,
    lines: [
      now.say,
      `${ask.agent} has been told. It will not try this again on its own.`,
    ],
    cta: "Close",
  };
};

const doneStep = (world: World, ask: Ask): FlowStep => ({
  kind: "wait",
  title: `${ask.act} on ${where(world, ask)}`,
  working: "Letting it go ahead",
  /* The operation was paused, not abandoned, so approving releases the one
     that was already standing there. Starting a fresh one would run the act
     twice for a person who said yes once. */
  done: `${ask.agent} carried on from where it stopped. The same operation finished, and no second one was started.`,
  list: ["Checking the permission again", "Releasing the paused operation"],
  cta: "Done",
});

const deniedStep = (world: World, ask: Ask): FlowStep => ({
  kind: "note",
  title: "Denied",
  lines: [
    `${ask.act} did not run on ${where(world, ask)}. Nothing was changed there.`,
    `${ask.agent} has been told it was refused, and it carries on without this.`,
    "This answer covers this one request. The permission itself is unchanged.",
  ],
  cta: "Close",
});

/** Read one waiting request and answer it. */
export const approveFlow = (world: World, ask: Ask): Flow => {
  const conn = connIn(world, ask);
  const now = askNow(world, ask);
  const limit = conn ? LIMIT_WORD[limitFor(conn, ask.agent)] : "";

  /* Already settled before it was ever opened. Nothing is offered to approve,
     because there is nothing left that approving could do. */
  const dead: FlowStep[] = [{
    kind: "note",
    title: now.title,
    lines: [
      `${ask.agent} asked to ${ask.act.toLowerCase()} on ${where(world, ask)} ${ask.waited}.`,
      now.say,
    ],
    cta: "Close",
  }];

  const live: FlowStep[] = [{
    id: "answer", kind: "note",
    title: `${ask.agent} is waiting to ${ask.act.toLowerCase()}`,
    lines: [
      `Harness: ${ask.agent}, asked ${ask.waited}.`,
      `Account: ${where(world, ask)}.`,
      `Action: ${ask.area} · ${ask.act}.`,
      `What changes: ${ask.does}`,
      `Why it stopped: ${ask.agent} runs on this account under ${limit}.`,
      "No pass is copied into the harness, whichever way you answer.",
    ],
    more: ask.args.map(([k, said]) => `${k}: ${said}`),
    moreWord: "The arguments it sent",
    danger: true,
    cta: "Approve once",
    no: "Deny",
    /* Asked again as the answer lands, rather than trusting the reading taken
       when the screen opened. The two agree here, because this panel is the
       only thing on screen while it stands. They will not always agree, and
       the current permission is the one that decides. */
    then: (ok) => (askNow(world, ask).end !== "waiting"
      ? [changedStep(world, ask)]
      : [ok ? doneStep(world, ask) : deniedStep(world, ask)]),
  }];

  return {
    title: "Needs you",
    steps: now.end === "waiting" ? live : dead,
    end: (w) => ({ world: answerAsk(w, ask.id), land: null }),
  };
};
