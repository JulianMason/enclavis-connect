import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** Whether the owner has the phone remote on. Off until they turn it on in the Connect window. */
export const phoneRemoteOn = (db: DatabaseSync): boolean =>
  (db.prepare("SELECT on_flag FROM phone_remote WHERE settings_id = 1").get() as { on_flag: number } | undefined)?.on_flag === 1;

export const setPhoneRemote = (db: DatabaseSync, on: boolean, at: string): void => {
  db.prepare("UPDATE phone_remote SET on_flag = ?, set_at = ? WHERE settings_id = 1").run(on ? 1 : 0, at);
};

export interface PhoneActionV1 { readonly deviceId: string; readonly operation: string; readonly target: string; readonly body: Buffer }

/** One row of the append only record. Only the digest and length of the body are kept. */
export const recordPhoneAction = (db: DatabaseSync, action: PhoneActionV1, stage: "asked" | "answered", status?: number): void => {
  db.prepare("INSERT INTO phone_actions (at, device_id, stage, operation, target, body_sha256, body_bytes, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(new Date().toISOString(), action.deviceId, stage, action.operation.slice(0, 128), action.target.slice(0, 512), createHash("sha256").update(action.body).digest("hex"), action.body.length, status ?? null);
};
