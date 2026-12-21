/*
 * Which owner changes give power, and so take the Connect window. Every caller on the owner's socket
 * is the person, so a change that gives power is not enough with that alone: the window's seat, or
 * --confirm on a headless Connect, is the person's own step. Removing and narrowing stay open.
 */
import type { CommandResponse } from "./connection-commands.js";
import type { ReachActionV1 } from "./reach-commands.js";

type Command = { readonly kind: string; readonly rules?: unknown; readonly proxy?: unknown };

/** The plan families that commit through one owner confirmation. */
const families = ["connections.", "agents.", "toolkits.", "packages.", "channels."];

/** Each family's changes that only take power away or leave it as it is. Every other change gives power. */
const opens = (actionId: string, command: Command): boolean => {
  if (actionId.startsWith("connections.")) return ["select_model", "configure_model_route", "disable", "disconnect"].includes(command.kind)
    || command.kind === "edit_connection" && (command.rules !== undefined || command.proxy === null);
  if (actionId.startsWith("agents.")) return command.kind === "detach";
  if (actionId.startsWith("toolkits.")) return command.kind === "delete";
  if (actionId.startsWith("packages.")) return ["disable", "uninstall", "release_copy"].includes(command.kind);
  if (actionId.startsWith("channels.")) return command.kind === "revoke";
  return false;
};

/*
 * The plans prepared for a change that gives no power, by plan id. A commit names only its plan, so
 * this is how the commit knows what it confirms. A plan prepared before a restart is not here, so its
 * commit takes the window: the check fails closed.
 */
const openPlans = new Set<string>();

/** Remembers a prepared plan that gives no power. */
export const notePreparedPlan = (actionId: string, command: Command, answer: CommandResponse): void => {
  if (!families.some((family) => actionId.startsWith(family)) || !opens(actionId, command) || answer.status !== 200) return;
  try {
    const planId = (JSON.parse(answer.body) as { planId?: unknown }).planId;
    if (typeof planId !== "string") return;
    openPlans.add(planId);
    // ponytail: oldest first past 1000; a plan that old has expired anyway.
    if (openPlans.size > 1000) openPlans.delete(openPlans.values().next().value!);
  } catch { /* no plan, nothing to remember */ }
};

/** Whether this commit approves a plan that gives power. A no always goes through. */
export const commitGivesPower = (actionId: string, confirmation: { readonly planId: string; readonly decision: string }): boolean =>
  confirmation.decision === "approve" && (actionId === "product.update" || families.some((family) => actionId.startsWith(family)) && !openPlans.has(confirmation.planId));

/*
 * The reach changes that give power: a device that reaches more than reads, who may join by single sign
 * on, a new member, a higher role, a connection, model or skill for the team, a Toolkit opened to
 * members, a rule or a device that answers approvals, a set owner the team trusts, a set brought in, a
 * new or rekeyed device, the phone remote turned on or a phone let in, and a team cloud or member key trusted.
 */
export const reachGivesPower = (action: ReachActionV1): boolean => {
  if (action.path === "/devices/reach") return action.input.reach === "full";
  if (action.path === "/devices/pair" || action.path === "/devices/pair-computer" || action.path === "/devices/rotate" || action.path === "/devices/handover-take" || action.path === "/devices/handover-wipe") return true;
  if (action.path === "/devices/phone") return ["on", "pair", "confirm"].includes(String(action.input.op));
  if (action.path === "/devices/team") return action.input.op !== "untrust";
  if (action.path === "/team/sso-change" || action.path === "/sets/import") return true;
  if (action.path !== "/team/change") return false;
  const input = typeof action.input.input === "object" && action.input.input !== null && !Array.isArray(action.input.input) ? action.input.input as Record<string, unknown> : {};
  switch (action.input.action) {
    case "invite": case "connect": case "add_model": case "add_skill": case "trust_owner": return true;
    case "role": return input.role !== "member";
    case "open_toolkit": return input.open !== false;
    case "rule": return !(Array.isArray(input.approvers) && input.approvers.length === 0);
    case "allow_approve": return input.allow !== false;
    default: return false;
  }
};
