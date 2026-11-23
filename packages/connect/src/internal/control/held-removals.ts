import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { HeldRemovalKindV1 } from "../../contracts/types.js";
import { holdRemoval, listHeldRemovals, PAUSED_TEXT, releaseHold, setConnectPaused, type HeldRemovalRow } from "../persistence/connect-hold-store.js";
import { approvalRuleExists, forgetApprovalRule } from "../persistence/approval-rule-store.js";
import { isBuiltToolsConnection } from "../persistence/built-tool-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { refusePendingApprovals } from "../persistence/invocation-store.js";
import { endHeldCall, listHeldCalls, UNDONE_TEXT } from "../persistence/held-call-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import type { CommandResponse } from "./connection-commands.js";

/** How long the owner has to undo a removal before Connect runs it. */
export const UNDO_WINDOW_MS = 5_000;
export const HELD_REMOVAL_KINDS: readonly HeldRemovalKindV1[] = ["provider", "connection", "skill", "harness", "folder", "package", "approval_rule"];
export interface HeldRemovalRequestV1 { readonly kind: HeldRemovalKindV1; readonly itemId: string; readonly label: string; readonly input: Record<string, unknown> }

/* Each kind runs one owner's own removal, so a held removal can only ever be the removal the owner asked for. */
const removalOf: Record<HeldRemovalKindV1, { readonly actionId: string; readonly asks: (input: Record<string, unknown>) => boolean }> = {
  provider: { actionId: "connections.disconnect", asks: (input) => input.kind === "disconnect" },
  connection: { actionId: "connections.disconnect", asks: (input) => input.kind === "disconnect" },
  harness: { actionId: "agents.attach", asks: (input) => input.kind === "detach" },
  skill: { actionId: "packages.install", asks: (input) => input.kind === "uninstall" },
  package: { actionId: "packages.install", asks: (input) => input.kind === "uninstall" },
  folder: { actionId: "enclavis.room_wake", asks: (input) => input.folder === null },
  /* A remembered approval is the owner's own row: forgetting it is a store delete, never an action a caller could ask for. */
  approval_rule: { actionId: "approval_rules.forget", asks: () => true },
};

type Envelope = { readonly actionId: string; readonly operation: "prepare" | "commit" | "validate"; readonly input: Record<string, unknown> };
const answer = (status: number, body: unknown): CommandResponse => ({ status, body: JSON.stringify(body) });
const record = (raw: string): Record<string, unknown> => { try { const value = JSON.parse(raw) as unknown; return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}; } catch { return {}; } };

/**
 * A removal applies at once for the owner: the item leaves every list. The
 * removal itself waits in the owner database for the undo window, so it is
 * still right if the window closes, and runs when the window ends, at the
 * next start if Connect was stopped. Undo takes the hold away and the item
 * was never touched, its key or sign in included.
 */
export const createHeldRemovals = (database: DatabaseSync, run: (envelope: Envelope) => Promise<CommandResponse>) => {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /* The hold stays while its removal runs and goes only after it, so the item is never live again in between. Undo can no longer win once this starts. */
  const purging = new Set<string>();
  const purge = async (held: HeldRemovalRow): Promise<void> => {
    timers.delete(held.holdId);
    purging.add(held.holdId);
    try {
      if (held.kind === "approval_rule") { forgetApprovalRule(database, held.itemId); return; }
      if (held.kind === "folder") { await run({ actionId: held.actionId, operation: "commit", input: held.input }); return; }
      const plan = record((await run({ actionId: held.actionId, operation: "prepare", input: held.input })).body);
      if (typeof plan.planId !== "string" || typeof plan.planDigest !== "string") { console.error(JSON.stringify({ event: "held_removal_refused", kind: held.kind, reason: typeof plan.reason === "string" ? plan.reason : "no_plan" })); return; }
      await run({ actionId: held.actionId, operation: "commit", input: { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" } });
    } catch (error) { console.error(JSON.stringify({ event: "held_removal_failed", kind: held.kind, message: error instanceof Error ? error.message : String(error) })); }
    finally { releaseHold(database, held.holdId); purging.delete(held.holdId); projectionChanged(database); }
  };
  /* A hold left from the last run waits a moment more, so every owner is up before its removal runs. */
  const arm = (held: HeldRemovalRow, floor = 0): void => {
    if (timers.has(held.holdId) || purging.has(held.holdId)) return;
    const timer = setTimeout(() => void purge(held), Math.max(floor, Date.parse(held.purgeAt) - Date.now()));
    timer.unref();
    timers.set(held.holdId, timer);
  };
  for (const held of listHeldRemovals(database)) arm(held, 3_000);
  const hold = async (asked: HeldRemovalRequestV1): Promise<CommandResponse> => {
    const removal = removalOf[asked.kind];
    if (!removal.asks(asked.input)) return answer(400, { error: "invalid_control_input" });
    if (asked.kind === "approval_rule" && !approvalRuleExists(database, asked.itemId)) return answer(422, { error: "removal_refused", message: "Connect does not remember that approval." });
    if (asked.kind === "connection" && listToolConnections(database).some((row) => row.connectionId === asked.input.connectionId && isBuiltToolsConnection(row))) return answer(422, { error: "removal_refused", message: "Built tools stays while a built tool is live. Retire its tools in Built tools instead." });
    const checked = asked.kind === "approval_rule" ? { status: 200, body: "{\"diagnostics\":[]}" } : await run({ actionId: removal.actionId, operation: "validate", input: asked.input });
    /* A degraded owner can still remove, as the confirmed removal could; only an input or item it does not know refuses here. */
    const said = record(checked.body);
    const blocking = Array.isArray(said.diagnostics) ? said.diagnostics.filter((item: unknown) => typeof item !== "object" || item === null || (item as { code?: unknown }).code !== "owner_degraded") : [true];
    if (checked.status !== 200 || blocking.length > 0) return answer(422, { error: "removal_refused", ...said });
    const now = Date.now();
    const held = holdRemoval(database, { holdId: randomUUID(), kind: asked.kind, itemId: asked.itemId, label: asked.label, heldAt: new Date(now).toISOString(), purgeAt: new Date(now + UNDO_WINDOW_MS).toISOString(), actionId: removal.actionId, input: asked.input });
    arm(held);
    projectionChanged(database);
    const { actionId: _actionId, input: _input, ...shown } = held;
    return answer(200, { schema: "HeldRemovalV1", ...shown });
  };
  const undo = (holdId: string): CommandResponse => {
    clearTimeout(timers.get(holdId)); timers.delete(holdId);
    if (purging.has(holdId) || !releaseHold(database, holdId)) return answer(404, { error: "hold_ended", message: "That removal already happened, so there is nothing to undo." });
    projectionChanged(database);
    return answer(200, { schema: "HeldRemovalUndoneV1", holdId });
  };
  const pause = (paused: boolean): CommandResponse => {
    const at = new Date().toISOString();
    setConnectPaused(database, paused, at);
    // A pause refuses what is waiting for the owner too, so nothing runs the moment Connect resumes.
    if (paused) { refusePendingApprovals(database, PAUSED_TEXT, at); for (const call of listHeldCalls(database)) endHeldCall(database, call.invocationId, "permission_denied", PAUSED_TEXT, at); }
    projectionChanged(database);
    return answer(200, { schema: "ConnectPauseV1", paused });
  };
  /* Undo on a held call is a no, like deny, so it needs no more than the owner's own click. */
  const undoCall = (invocationId: string): CommandResponse => {
    if (!endHeldCall(database, invocationId, "cancelled", UNDONE_TEXT, new Date().toISOString())) return answer(404, { error: "hold_ended", message: "That call already ran or ended, so there is nothing to undo." });
    projectionChanged(database);
    return answer(200, { schema: "HeldCallUndoneV1", invocationId });
  };
  return { hold, undo, undoCall, pause };
};
