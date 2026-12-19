import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { toolToUse, toolWords } from "../../contracts/operation-label.js";
import type { PendingConnectionAuthorizationV1, PendingInvocationApprovalV1 } from "../../contracts/types.js";
import { waitingBuiltTools } from "../persistence/built-tool-store.js";
import { listPendingInvocationApprovals } from "../persistence/invocation-store.js";
import { schedulesNeedingYou } from "../persistence/schedule-store.js";
import { trustOn } from "../trust/trust-settings.js";
import { needsApprovalCard, withApprovalCards } from "./approval-cards.js";
import { waitingAsks } from "./browser-access.js";

/**
 * One macOS notice: a short title and line, never the input, a secret or an id the person sees. The id names the item the window opens on a click.
 * An approval also names the buttons its notice carries, the same answers as its card: Allow once, Always allow where the card offers it, and Deny.
 * One with no card to name the call carries Open only, so it is answered in the window.
 */
export type NoticeActionV1 = "allow" | "always" | "deny" | "open";
export interface NoticeV1 { readonly id: string; readonly binding?: string; readonly title: string; readonly body: string; readonly actions?: readonly NoticeActionV1[] }
export interface NoticesReadV1 { readonly schema: "NoticesReadV1"; readonly notices: readonly NoticeV1[] }

/**
 * What waits for the person now, as the Mac app posts it. The Mac app reads
 * this itself, so a notice comes with the window hidden, closed to the menu
 * bar or slowed down by macOS. Each kind has its own Trust switch. An approval
 * Enclavis holds for this account comes with this Mac's own, as on the Home page.
 */
export const readNotices = (db: DatabaseSync, authorizations: readonly PendingConnectionAuthorizationV1[], hosted: readonly PendingInvocationApprovalV1[] = []): NoticesReadV1 => {
  const notices: NoticeV1[] = [];
  const enabled = trustOn(db, "approve_from_notification");
  if (trustOn(db, "notify_approvals")) for (const approval of [...withApprovalCards(db, listPendingInvocationApprovals(db, true)), ...hosted]) {
    const card = approval.card;
    const allowHere = enabled && (approval.authorityId === "enclavis" || !needsApprovalCard(db, approval.invocationId));
    const reaches = card?.connection ?? card?.sendsTo;
    const actions: readonly NoticeActionV1[] = !card ? ["open"] : !allowHere ? ["open", "deny"] : ["allow", ...(card.remember && !card.rememberLabel && approval.authorityId !== "enclavis" ? ["always" as const] : []), "deny"];
    // Keep the web item id stable without putting a continuation in Notification Center or logs.
    const binding = createHash("sha256").update(`${approval.authorityId ?? "local"}:${approval.invocationId}:${approval.continuationId}:${approval.decisionDigest}`).digest("hex");
    notices.push({ id: `approval-${approval.invocationId}`, binding, title: card ? `${card.harness} wants to use ${toolToUse(card.tool)}` : "A harness is waiting for your approval", body: card && allowHere ? `The call waits until you answer. Allow it, or deny it${reaches ? ` before it reaches ${reaches}` : ""}.` : "The call waits until you answer. Open Connect to allow it or deny it.", actions });
  }
  // A setup ask is answered on its prompt in the window, so its notice only opens Connect, also from the menu bar.
  // One notice under a fixed id names the oldest ask: an ask's id lets whoever holds it read its answer.
  const ask = trustOn(db, "notify_approvals") ? [...waitingAsks()].sort((left, right) => left.at - right.at)[0] : undefined;
  if (ask !== undefined) notices.push({ id: "ask-waiting", title: ask.asker === "program" ? `${ask.who ?? "A program"} asks for your yes` : ask.asker === "room" ? `${ask.who} asks for your yes in Enclavis` : "A browser tab asks for your yes", body: "It waits until you answer. Open Connect to approve or decline it.", actions: ["open"] });
  if (!trustOn(db, "notify_needs")) return { schema: "NoticesReadV1", notices };
  for (const { connectionId, label, state } of authorizations) notices.push(state === "authorized"
    ? { id: `authorization-${connectionId}`, title: `${label} is ready to finish`, body: "You signed in. Finish the setup to use its models." }
    : { id: `authorization-${connectionId}`, title: `${label} is waiting for you to sign in`, body: "Sign in on the page in your browser. You can open it again or cancel." });
  const built = waitingBuiltTools(db);
  if (built > 0) notices.push({ id: "built-tools-waiting", title: built === 1 ? "A built tool waits for you" : `${built} built tools wait for you`, body: "A harness proposed a tool for itself. It runs only after you make it live." });
  for (const [at, schedule] of schedulesNeedingYou(db).entries()) {
    const tool = toolWords(schedule.tool);
    notices.push({ id: `schedule-${at}-${schedule.tool}`, title: schedule.reason ? `A schedule for ${tool} is paused` : `A schedule for ${tool} waits for you`, body: schedule.reason ?? (schedule.script ? "A harness proposed a script that checks on a schedule and wakes it when something changes. It runs only after you turn it on." : "A harness proposed to run this tool on a schedule. It runs only after you turn it on.") });
  }
  return { schema: "NoticesReadV1", notices };
};
