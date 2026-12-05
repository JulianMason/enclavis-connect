import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { defaultToolkitId } from "../../contracts/types.js";
import { inheritTrust } from "../trust/trust-settings.js";
import { findLiveAttachment, insertStagedAttachment, nextAttachmentGeneration, releaseLiveAttachment, settleStagedAttachment } from "./attachment-store.js";
import { projectionChanged } from "./projection-changes.js";

/*
 * A paired device is its own caller: an attachment row on the Toolkit a new harness gets,
 * named in plain words, that asks before any change or delete until the person says otherwise.
 * A new device reaches read tools only; the owner can let it reach more.
 */
export interface PairedDevice { readonly deviceId: string; readonly name: string; readonly publicKey: string; readonly pairedAt: string; readonly removedAt: string | undefined; readonly reach: DeviceReach }

/** What a paired device may reach: read tools only, or what any harness on its Toolkit may. */
export type DeviceReach = "reads" | "full";

const marker = "device:paired";
const version = "Paired device";
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const absent = sha256("absent");

export const isPairedDevice = (agentId: string | undefined): boolean => agentId !== undefined && /^device-[0-9a-f-]{36}$/.test(agentId);

const rowOf = (row: Record<string, unknown>): PairedDevice => ({ deviceId: String(row.device_id), name: String(row.name), publicKey: String(row.public_key), pairedAt: String(row.paired_at), removedAt: row.removed_at === null ? undefined : String(row.removed_at), reach: row.reach === "full" ? "full" : "reads" });

export const listPairedDevices = (db: DatabaseSync): PairedDevice[] => db.prepare("SELECT * FROM paired_devices ORDER BY paired_at").all().map(rowOf);

/** The device still paired that holds this key. */
export const pairedDeviceByKey = (db: DatabaseSync, publicKey: string): PairedDevice | undefined => {
  const row = db.prepare("SELECT * FROM paired_devices WHERE public_key = ? AND removed_at IS NULL").get(publicKey);
  return row === undefined ? undefined : rowOf(row);
};

/** The name history shows, also once the device is removed. */
export const pairedDeviceName = (db: DatabaseSync, agentId: string): string | undefined =>
  isPairedDevice(agentId) ? (db.prepare("SELECT name FROM paired_devices WHERE device_id = ?").get(agentId) as { name: string } | undefined)?.name : undefined;

export const DEVICE_READS_ONLY = "This device reaches read tools only. The owner can let it reach more in Connect on the Mac.";

/** A paired device the owner has not let reach more than reads. A device without its row is kept to reads too. */
export const deviceReadsOnly = (db: DatabaseSync, agentId: string | undefined): boolean =>
  isPairedDevice(agentId) && (db.prepare("SELECT reach FROM paired_devices WHERE device_id = ?").get(agentId!) as { reach: string } | undefined)?.reach !== "full";

export const setPairedDeviceReach = (db: DatabaseSync, deviceId: string, reach: DeviceReach): boolean => {
  const changed = db.prepare("UPDATE paired_devices SET reach = ? WHERE device_id = ? AND removed_at IS NULL").run(reach, deviceId).changes === 1;
  if (changed) projectionChanged(db);
  return changed;
};

export const addPairedDevice = (db: DatabaseSync, name: string, publicKey: string, at: string): string => {
  const deviceId = `device-${randomUUID()}`;
  const attachmentId = randomUUID();
  const generation = nextAttachmentGeneration(db, deviceId);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO paired_devices (device_id, name, public_key, paired_at, reach) VALUES (?, ?, ?, ?, 'reads')").run(deviceId, name, publicKey, at);
    insertStagedAttachment(db, { attachmentId, toolkitId: defaultToolkitId, agentId: deviceId, generation, lifecycleState: "staging", binaryPath: marker, binaryVersion: version, configPath: marker, sourceDigest: absent, managedDigest: sha256(JSON.stringify({ kind: "paired_device", deviceId, generation })), restoreDigest: absent, restoreBytes: undefined, modelCanary: "skipped", toolCanary: "pending", planId: attachmentId, planDigest: sha256(`pair ${deviceId}`) }, at);
    // Pairing in the Connect window, with the code the person carried across, stands where an attach check stands.
    settleStagedAttachment(db, attachmentId, "skipped", "pass", { restoreDigest: absent, restoreBytes: undefined }, at);
    const note = "A paired device asks before it changes or deletes anything";
    inheritTrust(db, deviceId, "ask_changes", true, note, at);
    inheritTrust(db, deviceId, "ask_deletes", true, note, at);
    inheritTrust(db, deviceId, "code_mode_changes", false, note, at);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  projectionChanged(db);
  return deviceId;
};

export const renamePairedDevice = (db: DatabaseSync, deviceId: string, name: string): boolean => {
  const changed = db.prepare("UPDATE paired_devices SET name = ? WHERE device_id = ? AND removed_at IS NULL").run(name, deviceId).changes === 1;
  if (changed) projectionChanged(db);
  return changed;
};

/** Puts a new key on a device that stays paired, keeping its name, Toolkit, trust and reach. */
export const rekeyPairedDevice = (db: DatabaseSync, deviceId: string, publicKey: string): boolean => {
  const changed = db.prepare("UPDATE paired_devices SET public_key = ? WHERE device_id = ? AND removed_at IS NULL").run(publicKey, deviceId).changes === 1;
  if (changed) projectionChanged(db);
  return changed;
};

export const removePairedDevice = (db: DatabaseSync, deviceId: string, at: string): boolean => {
  if (db.prepare("UPDATE paired_devices SET removed_at = ? WHERE device_id = ? AND removed_at IS NULL").run(at, deviceId).changes !== 1) return false;
  const live = findLiveAttachment(db, deviceId);
  if (live !== undefined) releaseLiveAttachment(db, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at);
  projectionChanged(db);
  return true;
};
