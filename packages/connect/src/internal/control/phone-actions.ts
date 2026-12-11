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
