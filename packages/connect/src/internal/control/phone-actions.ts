import { allowedBy, type Asks } from "./lan-dashboard.js";

const always: Asks = () => true;
/**
 * The only Connect actions a paired phone may ask for: read the calls and notices, and answer or
 * stop a call that waits. Anything not named here stays in the Connect window on the Mac.
 */
const phoneActions: Readonly<Record<string, Asks>> = {
  "invocations.tool_calls": always,
  "invocations.inspect": always,
  // An approval answers one call. Remembering it would let later calls through too.
  "invocations.resume": (_operation, input) => input.remember === undefined,
  "invocations.cancel": always,
  "notices.read": always,
};

/** Whether a paired phone may send this control envelope. The action then runs with its usual checks, as from the browser page. */
export const phoneAllows = (raw: string): boolean => allowedBy(phoneActions, raw);

/**
 * Whether this envelope answers exactly one waiting call: approve or deny, never remembered, never as
 * a notification. The owner paired the phone in the window with the code it showed, so this one
 * answer stands for the owner's press there. Every other phone action runs as the browser page.
 */
export const phoneAnswersOneCall = (raw: string): boolean => {
  if (!phoneAllows(raw)) return false;
  const { actionId, operation, input } = JSON.parse(raw) as { actionId: string; operation: unknown; input: Record<string, unknown> };
  return actionId === "invocations.resume" && operation === "resume" && input.remember === undefined && input.via === undefined;
};
