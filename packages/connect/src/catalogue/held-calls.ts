import type { DatabaseSync } from "node:sqlite";
import type { InvocationOutcomeV1, InvocationRequestV1, ResourceAddressV1 } from "../contracts/types.js";
import { callHeld, holdCall, listHeldCalls, releaseHeldCall } from "../internal/persistence/held-call-store.js";
import { frozenInvocation, replayInvocation, settleInvocation } from "../internal/persistence/invocation-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { takeResumableStepRuns } from "../internal/persistence/built-tool-step-store.js";

/** How long a held send waits for the owner's Undo, unless the Trust page says otherwise. */
export const SEND_HOLD_MS = 8_000;

/**
 * Holds a call for its Undo window, kept in the owner database so a restart
 * keeps it. True when the window ended and this caller runs it; false when
 * Undo or a pause ended it first, with the outcome already written.
 */
export const holdThenRun = async (database: DatabaseSync, invocationId: string, label: string, holdMs = SEND_HOLD_MS): Promise<boolean> => {
  const now = Date.now();
  const held = holdCall(database, { invocationId, label: label.slice(0, 600), heldAt: new Date(now).toISOString(), runAt: new Date(now + holdMs).toISOString() });
  projectionChanged(database);
  const runAt = Date.parse(held.runAt);
  while (Date.now() < runAt && callHeld(database, invocationId)) await new Promise((resolve) => setTimeout(resolve, 250));
  const runs = releaseHeldCall(database, invocationId);
  if (runs) projectionChanged(database);
  return runs;
};

/**
 * The outcome for a caller whose held call ended elsewhere: Undo or a pause
 * wrote it already; a second caller of the same call waits while the one
 * that won runs it.
 */
export const heldCallOutcome = async (database: DatabaseSync, invocationId: string): Promise<InvocationOutcomeV1> => {
  const state = (): unknown => (database.prepare("SELECT lifecycle_state FROM invocations WHERE invocation_id = ?").get(invocationId) as { lifecycle_state?: unknown } | undefined)?.lifecycle_state;
  // ponytail: polls every 250 ms for at most 10 minutes; a settle event would replace it if many callers wait.
  for (let waited = 0; (state() === "accepted" || state() === "dispatching") && waited < 600_000; waited += 250) await new Promise((resolve) => setTimeout(resolve, 250));
  return replayInvocation(database, invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: invocationId, reason: "process_crash" };
};

const frozenRequest = (database: DatabaseSync, invocationId: string): InvocationRequestV1 | undefined => {
  const frozen = frozenInvocation(database, invocationId);
  try {
    const address = frozen === undefined ? undefined : JSON.parse(frozen.resource_address) as ResourceAddressV1;
    const input = frozen?.request_inline == null ? undefined : JSON.parse(frozen.request_inline) as unknown;
    if (frozen !== undefined && address?.schema === "ResourceAddressV1" && typeof input === "object" && input !== null && !Array.isArray(input)) return { schema: "InvocationRequestV1", clientRequestId: frozen.client_request_id, attachmentId: frozen.attachment_id, address, catalogueRevision: frozen.catalogue_revision, input: input as InvocationRequestV1["input"] };
  } catch { return undefined; }
  return undefined;
};

const runAgain = (database: DatabaseSync, invocationId: string, run: (invocationId: string, request: InvocationRequestV1) => Promise<unknown>, what: string): void => {
  const request = frozenRequest(database, invocationId);
  if (request === undefined) { settleInvocation(database, { schema: "InvocationResultV1", status: "failed", invocationId, reason: "dispatch_failed", message: `Connect could not read this ${what} again after a restart, so it did not run.` }, new Date().toISOString()); return; }
  void run(invocationId, request).catch((error: unknown) => console.error(JSON.stringify({ event: "held_call_failed", message: error instanceof Error ? error.message : String(error) })));
};

/**
 * A call held when Connect stopped runs when its window ends, and never
 * sooner than a moment after start, so every owner is up first. Undo and
 * pause still end it until then. Its harness reads the outcome with result.
 * A built tool run stopped between saved steps goes on the same way.
 */
export const runHeldAfterRestart = (database: DatabaseSync, run: (invocationId: string, request: InvocationRequestV1) => Promise<unknown>): void => {
  const start = (invocationId: string): void => {
    if (!releaseHeldCall(database, invocationId)) return;
    projectionChanged(database);
    runAgain(database, invocationId, run, "held call");
  };
  for (const held of listHeldCalls(database)) setTimeout(() => start(held.invocationId), Math.max(3_000, Date.parse(held.runAt) - Date.now())).unref();
  for (const invocationId of takeResumableStepRuns(database)) setTimeout(() => runAgain(database, invocationId, run, "run"), 3_000).unref();
};
