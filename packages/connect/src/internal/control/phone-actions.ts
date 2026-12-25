import { allowedBy, type Asks } from "./lan-dashboard.js";

const always: Asks = () => true;
const only = (input: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean => Object.keys(input).every((key) => keys.includes(key));
/** The settings changes a paired device may ask for. Each becomes an ask the owner answers on the Mac; none runs from the device. */
const CHANGES: Readonly<Record<string, Asks>> = {
  // Only the model a connection uses. Every other connection change carries or touches a credential.
  "connections.select_model": (operation, input) => operation === "prepare" && only(input, ["kind", "connectionId", "modelKey"]) && input.kind === "select_model" && typeof input.connectionId === "string" && typeof input.modelKey === "string",
  "models.set_enabled": (operation) => operation === "commit",
  "trust.change": (operation) => operation === "commit",
  "agent_approvals.change": (operation) => operation === "commit",
};
/**
 * The only Connect actions a paired phone may ask for: read the calls, notices and settings, answer or
 * stop a call that waits, and ask the owner for a settings change. Anything not named here stays in
 * the Connect window on the Mac.
 */
const phoneActions: Readonly<Record<string, Asks>> = {
  "invocations.tool_calls": always,
  "invocations.inspect": always,
  // An approval answers one call. Remembering it would let later calls through too.
  "invocations.resume": (_operation, input) => input.remember === undefined,
  "invocations.cancel": always,
  "notices.read": always,
  // The member's web Usage page: cost per day, agent and model, read only.
  "invocations.usage": (operation) => operation === "query",
  "connections.snapshot": always,
  "catalogue.search": (_operation, input) => input.resourceKind === "model" && only(input, ["resourceKind", "cursor"]),
  "trust.read": always,
  "trust.preview": always,
  "agent_approvals.read": always,
  // Brain from the member's web: read it, forget, pick models, and set a mode. A looser mode goes to the owner as an ask.
  "memory.read": (operation) => operation === "query",
  "memory.sources": (operation) => operation === "query",
  "memory.change": (operation, input) => operation === "commit" && ["forget", "forget_all", "model", "mode", "source"].includes(String(input.op)),
  "remote_change.read": (operation, input) => operation === "query" && only(input, ["askId"]) && typeof input.askId === "string",
  ...CHANGES,
};

/** Whether a paired phone may send this control envelope. The action then runs with its usual checks, as from the browser page. */
export const phoneAllows = (raw: string): boolean => allowedBy(phoneActions, raw);

/** Whether a phone asks to pair the Enclavis team cloud. Only a phone kind link may: the caller checks the kind, pairCloud the input. */
export const phonePairsCloud = (raw: string): boolean => allowedBy({ "devices.pair_cloud": always }, raw);

/** Whether a phone asks to pair the member's cloud computer. Only a phone kind link may, and the owner approves it on the Mac. */
export const phonePairsComputer = (raw: string): boolean => allowedBy({ "devices.pair_computer": always }, raw);

/** Whether this allowed envelope is a settings change, which goes to the owner as an ask. The Enclavis web link runs it with no ask. */
export const phoneAsksChange = (raw: string): boolean => allowedBy(CHANGES, raw);

/** What only the Enclavis web link may send too, as the window would: a Brain import, session reading, learning from past sessions, and a model delegation issued or revoked. Any other phone gets connect_local_only. */
export const linkSeatChange = (raw: string): boolean => allowedBy({
  "memory.change": (operation, input) => operation === "commit" && ["import", "sessions", "backfill_start", "backfill_resume"].includes(String(input.op)),
  "tokens.change": (operation, input) => operation === "commit" && input.agentId === "delegation" && (input.op === "delegate" || input.op === "revoke"),
}, raw);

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
