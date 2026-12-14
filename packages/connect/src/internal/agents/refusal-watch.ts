import type { DatabaseSync } from "node:sqlite";
import { detachedAttachments, liveAttachments } from "../persistence/attachment-store.js";
import { matchesAttachmentCredential } from "./attachment-credentials.js";

/**
 * Refusals Connect gave a harness whose attachment is live, kept in memory
 * only. One refusal that clears at once is normal, for example a request that
 * raced a change. Refusals that go on for a while, with no call that works in
 * between, mean the harness's running copy stopped using Connect.
 */
const leastRefusals = 3;
// Longer than one ask can last: OpenCode's plugin asks again for a pass for up to 20 seconds before it gives up.
const sustainedMs = 30_000;
const freshMs = 5 * 60_000;

const refusedAt = new Map<string, number[]>();
const failingSince = new Map<string, number>();
const workedAt = new Map<string, number>();

const attachedAgent = (database: DatabaseSync, agentId: string): boolean =>
  liveAttachments(database).some((row) => row.agentId === agentId && row.lifecycleState === "attached");

/** Records one refusal for a harness that Connect holds attached. Another harness name is ignored. */
export const noteRefusal = (database: DatabaseSync, agentId: string, kind: "credential_helper" | "model_endpoint"): void => {
  if (!attachedAgent(database, agentId)) return;
  const now = Date.now();
  const times = [...(refusedAt.get(agentId) ?? []).filter((at) => now - at < freshMs), now].slice(-leastRefusals * 4);
  refusedAt.set(agentId, times);
  if (times.length >= leastRefusals && now - times[0]! >= sustainedMs && !failingSince.has(agentId)) failingSince.set(agentId, now);
  console.error(JSON.stringify({ event: "harness_refused", agentId, kind, sustained: failingSince.has(agentId) }));
};

/** A call from the harness worked, so what it was refused before is over. */
export const noteWorked = (agentId: string): void => {
  workedAt.set(agentId, Date.now());
  refusedAt.delete(agentId);
  failingSince.delete(agentId);
};

/** Repair starts the harness's running copy again, so refusals before it do not count after it. */
export const forgetRefusals = (agentId: string): void => { refusedAt.delete(agentId); failingSince.delete(agentId); };

/** True when one of the harness's own calls worked after this time. */
export const workedSince = (agentId: string, atMs: number): boolean => (workedAt.get(agentId) ?? -Infinity) > atMs;

/** True while Connect has refused the harness again and again over a while, and nothing it sent since then worked. */
export const keepsRefusing = (agentId: string): boolean => failingSince.has(agentId);

// ponytail: only the newest few old passes are checked; a pass older than that refuses unattributed.
const oldPassesChecked = 4;

/**
 * The harness a refused pass once belonged to, when it is an old pass of a harness that is attached now: a running
 * copy that started before the pass changed keeps sending it.
 */
export const oldPassOwner = (database: DatabaseSync, token: string): string | undefined => {
  for (const live of liveAttachments(database)) {
    if (live.lifecycleState !== "attached") continue;
    if (detachedAttachments(database, live.agentId).slice(0, oldPassesChecked).some((row) => row.verifierDigest !== undefined && matchesAttachmentCredential(token, row.verifierDigest))) return live.agentId;
  }
  return undefined;
};
