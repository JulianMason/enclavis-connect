import { allowedBy, type Asks } from "./lan-dashboard.js";
import { AGENT_PLANS as AGENT_PLAN_IDS } from "../../contracts/model-providers.js";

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

/**
 * What the Enclavis web link may not send. The link is the owner's seat, so it runs every other action
 * as the window does: pairing, reach and the relay, shared sets, the team and the Enclavis account,
 * all but its sign in, stay on the Mac, as do a harness's sign in, where and how Connect listens and
 * runs, anything shown on the Mac's own screen, and the window's answer to a program's ask, which the
 * link gives with a passkey.
 */
const LINK_LOCAL_FAMILIES = /^(devices|sets|team|enclavis|presentation)\./;
// The link signs this Connect in to the member's own Enclavis account: the team cloud consents and the link hands back the code.
const LINK_OPEN_IN_FAMILIES = new Set(["devices.read", "enclavis.room_wake", "enclavis.sign_in", "enclavis.finish_sign_in"]);
const LINK_LOCAL = new Set(["product.network", "product.api", "product.lan", "product.command_line", "product.lifecycle", "workbench.open", "agents.start_in_terminal", "browser.open_store", "mcp_apps.open", "browser_access.change", "agents.claude_sign_in"]);
export const linkSeatAllows = (raw: string): boolean => {
  let sent: { actionId?: unknown; input?: { op?: unknown } | null };
  try { sent = JSON.parse(raw) as typeof sent; } catch { return false; }
  const { actionId } = sent;
  if (typeof actionId !== "string" || LINK_LOCAL.has(actionId) || LINK_LOCAL_FAMILIES.test(actionId) && !LINK_OPEN_IN_FAMILIES.has(actionId)) return false;
  return !(actionId === "tokens.change" && (sent.input?.op === "allow_sign_in" || sent.input?.op === "deny_sign_in"));
};

const AGENT_PLANS = new Set<string>(Object.values(AGENT_PLAN_IDS));
/**
 * Whether the link asks Connect to sign in to a ChatGPT or Claude plan. Those plans sign in through the
 * agent's own login, which Connect reads, so the link never starts one. A harness sign in borrow still runs.
 */
export const linkSignsInAgentPlan = (raw: string, planOf: (connectionId: string) => string | undefined): boolean => {
  const agentPlan: Asks = (_operation, input) => {
    const credential = input.credential as { kind?: unknown; subscriptionProfile?: unknown; profile?: unknown } | null | undefined;
    if (credential?.kind === "oauth") return AGENT_PLANS.has(String(credential.subscriptionProfile));
    if (credential?.kind === "plan") return AGENT_PLANS.has(String(credential.profile));
    return input.kind === "reauthorize" && AGENT_PLANS.has(String(planOf(String(input.connectionId))));
  };
  return allowedBy({ "connections.add": agentPlan, "connections.reauthorize": agentPlan }, raw);
};

/** What the Enclavis web link sends as an ask any other phone would make: it runs now, and Activity names the change in Connect's words. */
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
