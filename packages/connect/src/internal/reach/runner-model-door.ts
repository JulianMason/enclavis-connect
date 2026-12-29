/*
 * The Enclavis runner's way to Connect's models. Connect keeps one model delegation for it, models
 * only, with no press, as a connected computer starts full. The pass goes only into model-door/pass in
 * Connect's data folder and the door's origin into model-door/origin. The runner's service gets the
 * origin and the pass file's path, never the pass.
 */
import { mkdirSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { makeModelDelegation, resolveModelDelegation, revokeModelDelegation } from "../persistence/harness-token-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { writePrivateFile } from "../persistence/private-file.js";
import { trustAmount } from "../trust/trust-settings.js";

const label = "Enclavis runner";
/** A delegation with an end is made again once less than a quarter of its life, or an hour, is left. */
const renewMs = 60 * 60_000;

const folderOf = (data: string): string => join(data, "model-door");
const readOr = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

export const runnerModelDoorEnvironment = (data: string, origin: string) =>
  ({ ENCLAVIS_CONNECT_MODEL_ORIGIN: origin, ENCLAVIS_CONNECT_DELEGATION_FILE: join(folderOf(data), "pass") });

/**
 * Makes the delegation again, and writes both files, when the pass file is missing, its delegation was
 * revoked or ended, its end is near, or the origin changed. Until revoked unless Trust caps token
 * lifetimes. True when the origin changed, so a runner service installed before has the old one.
 */
export const keepRunnerModelDoor = (database: DatabaseSync, data: string, origin: string): boolean => {
  const folder = folderOf(data);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const cap = trustAmount(database, "token_lifetime");
  const live = resolveModelDelegation(database, readOr(join(folder, "pass")));
  const left = live?.expiresAt == null ? Infinity : Date.parse(live.expiresAt) - Date.now();
  const moved = readOr(join(folder, "origin")) !== origin;
  if (moved || live === undefined || left < Math.min(renewMs, (cap ?? Infinity) / 4) || cap !== undefined && live.expiresAt === null) {
    revokeModelDelegation(database, label);
    const issued = makeModelDelegation(database, label, cap ?? null);
    if ("refused" in issued) throw new Error(issued.refused);
    writePrivateFile(folder, "pass", issued.token, 0o600);
    writePrivateFile(folder, "origin", origin, 0o600);
    projectionChanged(database);
    console.error(JSON.stringify({ event: "runner_model_door", outcome: "issued", ends: issued.made.expiresAt ?? "revoked" }));
  }
  return moved;
};
