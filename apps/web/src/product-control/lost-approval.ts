/* A harness approval Connect got but did not answer, because it stopped while
   the change ran. The sheet goes away with the rest of the window while
   Connect is down, so the approval waits here, per harness change, for the
   sheet that opens again. Connect keeps the first answer to a plan, so sending
   the same approval reads that answer; it never applies the change later. */

type Approval = { readonly label: string; readonly actionId: string; readonly planId: string; readonly planDigest: string; readonly plan: unknown };

const waiting = new Map<string, Approval>();
const keyOf = (agentId: string, command: string): string => `${agentId}:${command}`;

/** The approval of this harness change that got no answer, if any. */
export const unanswered = (agentId: string, command: string): Approval | undefined => waiting.get(keyOf(agentId, command));

/** Keeps an approval until it is answered, or forgets it once it is, or once the owner closes its sheet. */
export const awaitAnswer = (agentId: string, command: string, approval: Approval | undefined): void => {
  if (approval === undefined) waiting.delete(keyOf(agentId, command));
  else waiting.set(keyOf(agentId, command), approval);
};
