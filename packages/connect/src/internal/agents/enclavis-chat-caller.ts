import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { defaultToolkitId } from "../../contracts/types.js";
import { findLiveAttachment, insertStagedAttachment, lastAttachmentGeneration, releaseLiveAttachment, settleStagedAttachment, type AttachmentRow } from "../persistence/attachment-store.js";

/**
 * The one caller the Enclavis chat assistant uses when it reads with this Mac's tools.
 *
 * It is an attachment row like a harness, so Activity, Pause and tool scopes treat it the same
 * way, but it holds no pass: nothing on this Mac can call as it. Only the remote authority
 * channel uses it, and only for tools that read. The Trust switch creates and removes it.
 */
export const enclavisChatAgentId = "enclavis-chat";
export const enclavisChatDisplayName = "Enclavis chat";
const marker = "enclavis-chat:remote-authority";
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

/** The live row, made when there is none. Undefined while an unfinished one is still staging. */
export const ensureEnclavisChatCaller = (database: DatabaseSync, at = new Date().toISOString()): AttachmentRow | undefined => {
  const live = findLiveAttachment(database, enclavisChatAgentId);
  if (live !== undefined) return live.lifecycleState === "attached" ? live : undefined;
  const generation = lastAttachmentGeneration(database, enclavisChatAgentId) + 1;
  const attachmentId = randomUUID();
  const planId = `enclavis-chat-${generation}`;
  const absent = hash("absent");
  // Made and settled in one step, so a stop between the two never leaves a staging row for start up to undo.
  database.exec("BEGIN IMMEDIATE");
  try {
    insertStagedAttachment(database, {
      attachmentId, toolkitId: defaultToolkitId, agentId: enclavisChatAgentId, generation, lifecycleState: "staging",
      binaryPath: marker, binaryVersion: enclavisChatDisplayName, configPath: marker,
      sourceDigest: absent, managedDigest: hash(JSON.stringify({ kind: "enclavis_chat", generation })), restoreDigest: absent, restoreBytes: undefined,
      modelCanary: "skipped", toolCanary: "pending", planId, planDigest: hash(planId),
    }, at);
    settleStagedAttachment(database, attachmentId, "skipped", "pass", { restoreDigest: absent, restoreBytes: undefined }, at);
    database.exec("COMMIT");
  } catch (error) { try { database.exec("ROLLBACK"); } catch { /* the failed statement already ended it */ } throw error; }
  return findLiveAttachment(database, enclavisChatAgentId);
};

/** Ends the row, so a call already admitted stops at its next check. */
export const releaseEnclavisChatCaller = (database: DatabaseSync, at = new Date().toISOString()): void => {
  const live = findLiveAttachment(database, enclavisChatAgentId);
  if (live?.lifecycleState === "attached") releaseLiveAttachment(database, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at);
};
