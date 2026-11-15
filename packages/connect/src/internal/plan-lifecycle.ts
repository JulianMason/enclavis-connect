import { createPlanTombstones } from "./plan-tombstones.js";

/** An answer that hands its plan back open, such as one that waits on the owner to sign in. */
class Waiting<Answer> { constructor(readonly answer: Answer) {} }
/** What a closed plan answers. A function works the answer out when a confirmation asks. */
type KeptAnswer<Answer, Ask> = Answer | ((ask: Ask) => Answer | Promise<Answer>);

/**
 * One plan's life, the same for every owner, so a plan cannot end outside the one place that keeps
 * its answer.
 *
 * A plan opens when it is shown. A confirmation that does not match it in full leaves it open, so
 * the window that made it can still confirm it. One that matches takes it and its work runs.
 * Whatever that work answers is the plan's last answer and is kept a while, so the same
 * confirmation is told it again and never applies twice. Work that throws is kept as `failed`, and
 * the throw goes on to the caller. Work that must wait on the owner hands the plan back open
 * through `wait`. A plan nobody took, because it expired or a newer plan replaced it, closes with
 * what a late confirmation is told. Where the owner keeps a durable record of an outcome, that
 * record answers first. An answer is kept only for the digest of the plan it ended.
 *
 * A plan whose work runs is taken: it cannot be taken again, but it is still held, so a newer plan
 * for the same thing replaces it rather than standing beside it. Closing a taken plan withdraws it.
 * Work that then hands it back open does not reopen it, and it keeps the answer it was closed
 * with. Work that ends it keeps its own answer, because that work did happen.
 */
export const createPlanLifecycle = <Plan extends { readonly planDigest: string }, Answer, Ask extends { readonly planDigest: string } = { readonly planDigest: string }>(options: {
  readonly failed: (planId: string) => Answer;
  readonly durable?: (planId: string, planDigest: string) => Answer | undefined;
}) => {
  const opened = new Map<string, Plan>();
  const taken = new Map<string, { closing?: KeptAnswer<Answer, Ask> }>();
  const closed = createPlanTombstones<{ readonly planDigest: string; readonly answer: KeptAnswer<Answer, Ask> }>();
  return {
    open: (planId: string, plan: Plan): void => { closed.delete(planId); opened.set(planId, plan); },
    plan: (planId: string): Plan | undefined => opened.get(planId),
    /** Whether the plan is held: open, or taken while its work runs. */
    isOpen: (planId: string): boolean => opened.has(planId) || taken.has(planId),
    plans: (): readonly (readonly [string, Plan])[] => [...opened],
    /** Closes a plan nobody took, or withdraws one whose work runs. */
    close: (planId: string, answer: KeptAnswer<Answer, Ask>): void => {
      const running = taken.get(planId);
      if (running !== undefined) { running.closing = answer; return; }
      const plan = opened.get(planId);
      if (plan === undefined) return;
      opened.delete(planId);
      closed.set(planId, { planDigest: plan.planDigest, answer });
    },
    /** What a closed plan answers this confirmation, if anything. */
    answered: async (planId: string, ask: Ask): Promise<Answer | undefined> => {
      const durable = options.durable?.(planId, ask.planDigest);
      if (durable !== undefined) return durable;
      const kept = closed.get(planId);
      if (kept === undefined || kept.planDigest !== ask.planDigest) return undefined;
      return typeof kept.answer === "function" ? await (kept.answer as (ask: Ask) => Answer | Promise<Answer>)(ask) : kept.answer;
    },
    wait: (answer: Answer): Waiting<Answer> => new Waiting(answer),
    /** Takes an open plan the confirmation matches and settles it with its work's answer. Undefined leaves the plan as it was. */
    take: async (planId: string, matches: (plan: Plan) => boolean, work: (plan: Plan) => Answer | Waiting<Answer> | Promise<Answer | Waiting<Answer>>): Promise<Answer | undefined> => {
      const plan = opened.get(planId);
      if (plan === undefined || !matches(plan)) return undefined;
      opened.delete(planId);
      const running: { closing?: KeptAnswer<Answer, Ask> } = {};
      taken.set(planId, running);
      let answer: Answer | Waiting<Answer>;
      try { answer = await work(plan); }
      catch (error) { closed.set(planId, { planDigest: plan.planDigest, answer: options.failed(planId) }); throw error; }
      finally { taken.delete(planId); }
      if (answer instanceof Waiting) {
        if (running.closing === undefined) opened.set(planId, plan);
        else closed.set(planId, { planDigest: plan.planDigest, answer: running.closing });
        return answer.answer;
      }
      closed.set(planId, { planDigest: plan.planDigest, answer });
      return answer;
    },
  };
};
