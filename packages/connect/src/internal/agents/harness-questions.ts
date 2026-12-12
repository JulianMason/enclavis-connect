import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { HarnessQuestionItemV1, HarnessQuestionV1 } from "../../contracts/types.js";
import { approvalLifetimeMs } from "../persistence/invocation-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";

/*
 * A harness's own questions for the person, such as Droid's AskUser. They wait here until the person
 * answers them in the Connect window or on the phone, or declines them. No answer in the time an
 * approval lasts, or a harness that stops waiting, is a decline. The questions and the answers reach
 * the ledger as the harness's own call, the same way as its other tool calls.
 */

interface Held { readonly question: HarnessQuestionV1; readonly settle: (answers: readonly string[] | undefined) => void }
const held = new Map<string, Held>();

/** The questions that wait for the person now, oldest first. */
export const harnessQuestions = (): readonly HarnessQuestionV1[] => [...held.values()].map((each) => each.question);

/** Waits for the person's answers, one for each question. Undefined when they decline, or nobody answers in time. */
export const askHarnessQuestion = (db: DatabaseSync, harness: string, cwd: string, questions: readonly HarnessQuestionItemV1[], gone: () => boolean): Promise<readonly string[] | undefined> => new Promise((done) => {
  const id = randomBytes(16).toString("hex");
  const lifetime = approvalLifetimeMs(db);
  const folder = basename(cwd) || "this folder";
  const now = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const settle = (answers: readonly string[] | undefined): void => {
    if (!held.delete(id)) return;
    clearTimeout(timer); clearInterval(watch);
    projectionChanged(db);
    console.log(`${harness} ${answers === undefined ? "got no answer to its question" : "got your answer to its question"} in ${folder}`);
    done(answers);
  };
  const watch = setInterval(() => { if (gone()) settle(undefined); }, 1_000);
  watch.unref();
  if (lifetime !== undefined) { timer = setTimeout(() => settle(undefined), lifetime); timer.unref(); }
  held.set(id, { question: { schema: "HarnessQuestionV1", id, harness, folder, createdAt: new Date(now).toISOString(), ...(lifetime === undefined ? {} : { expiresAt: new Date(now + lifetime).toISOString() }), questions }, settle });
  projectionChanged(db);
  console.log(`${harness} asks you a question in ${folder}. Waiting for an answer in Connect.`);
});

/** The person's answers to one waiting question, one for each question it asks, or a decline when there are none. */
export const answerHarnessQuestion = (id: string, answers: readonly string[] | undefined): "answered" | "not_waiting" | "not_matching" => {
  const waiting = held.get(id);
  if (waiting === undefined) return "not_waiting";
  if (answers !== undefined && answers.length !== waiting.question.questions.length) return "not_matching";
  waiting.settle(answers);
  return "answered";
};
