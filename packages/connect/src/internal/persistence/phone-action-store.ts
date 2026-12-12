import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** Whether the owner has the phone remote on. Off until they turn it on in the Connect window. */
export const phoneRemoteOn = (db: DatabaseSync): boolean =>
  (db.prepare("SELECT on_flag FROM phone_remote WHERE settings_id = 1").get() as { on_flag: number } | undefined)?.on_flag === 1;

export const setPhoneRemote = (db: DatabaseSync, on: boolean, at: string): void => {
  db.prepare("UPDATE phone_remote SET on_flag = ?, set_at = ? WHERE settings_id = 1").run(on ? 1 : 0, at);
};

/** Whether this Mac stays awake on power for a paired phone while the remote is on. On until the owner turns it off. */
export const phoneKeepAwake = (db: DatabaseSync): boolean =>
  (db.prepare("SELECT awake_flag FROM phone_remote WHERE settings_id = 1").get() as { awake_flag: number } | undefined)?.awake_flag === 1;

export const setPhoneKeepAwake = (db: DatabaseSync, on: boolean, at: string): void => {
  db.prepare("UPDATE phone_remote SET awake_flag = ?, set_at = ? WHERE settings_id = 1").run(on ? 1 : 0, at);
};

/** Whether the Mac should hold its keep awake now: the remote on, keep awake on, and a phone still paired. */
export const phoneWantsAwake = (db: DatabaseSync): boolean =>
  db.prepare("SELECT 1 FROM phone_remote r WHERE r.settings_id = 1 AND r.on_flag = 1 AND r.awake_flag = 1 AND EXISTS (SELECT 1 FROM paired_devices d WHERE d.kind = 'phone' AND d.removed_at IS NULL)").get() !== undefined;

/** Whether a program's ask can reach a phone now: the remote on, and a paired phone with its passkey. */
export const phoneCanAnswer = (db: DatabaseSync): boolean =>
  db.prepare("SELECT 1 FROM phone_remote r WHERE r.settings_id = 1 AND r.on_flag = 1 AND EXISTS (SELECT 1 FROM paired_devices d JOIN phone_passkeys k ON k.device_id = d.device_id WHERE d.kind = 'phone' AND d.removed_at IS NULL)").get() !== undefined;

export interface PhoneActionV1 { readonly deviceId: string; readonly operation: string; readonly target: string; readonly body: Buffer }

/** One row of the append only record. Only the digest and length of the body are kept. */
export const recordPhoneAction = (db: DatabaseSync, action: PhoneActionV1, stage: "asked" | "answered", status?: number): void => {
  db.prepare("INSERT INTO phone_actions (at, device_id, stage, operation, target, body_sha256, body_bytes, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(new Date().toISOString(), action.deviceId, stage, action.operation.slice(0, 128), action.target.slice(0, 512), createHash("sha256").update(action.body).digest("hex"), action.body.length, status ?? null);
};

export interface PhonePasskeyV1 { readonly credentialId: string; readonly publicKey: string }

/** Keeps the passkey a phone sent inside the sealed pairing channel. */
export const savePhonePasskey = (db: DatabaseSync, deviceId: string, passkey: PhonePasskeyV1, at: string): void => {
  db.prepare("INSERT INTO phone_passkeys (device_id, credential_id, public_key, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET credential_id = excluded.credential_id, public_key = excluded.public_key, added_at = excluded.added_at").run(deviceId, passkey.credentialId, passkey.publicKey, at);
};

export const phonePasskey = (db: DatabaseSync, deviceId: string): PhonePasskeyV1 | undefined => {
  // A removed phone's passkey stays on record, so it is read only while the phone is still paired.
  const row = db.prepare("SELECT k.credential_id, k.public_key FROM phone_passkeys k JOIN paired_devices d ON d.device_id = k.device_id WHERE k.device_id = ? AND d.kind = 'phone' AND d.removed_at IS NULL").get(deviceId) as { credential_id: string; public_key: string } | undefined;
  return row === undefined ? undefined : { credentialId: row.credential_id, publicKey: row.public_key };
};
