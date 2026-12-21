import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { defaultToolkitId } from "../../contracts/types.js";
import { inheritTrust, setTrust, TRUST, TRUST_PRESETS, type TrustKey } from "../trust/trust-settings.js";
import { findLiveAttachment, insertStagedAttachment, nextAttachmentGeneration, releaseLiveAttachment, settleStagedAttachment } from "./attachment-store.js";
import { projectionChanged } from "./projection-changes.js";
import { memberOfAgent } from "./team-store.js";

/*
 * A paired device is its own caller: an attachment row on the Toolkit a new harness gets,
 * named in plain words, that asks before any change or delete until the person says otherwise.
 * A new device reaches read tools only; the owner can let it reach more.
 */
export interface PairedDevice { readonly deviceId: string; readonly name: string; readonly publicKey: string; readonly pairedAt: string; readonly removedAt: string | undefined; readonly reach: DeviceReach; readonly kind: DeviceKind; readonly linkedAt: string | undefined }

/** A device reaches tools and models as a caller. A phone reaches only the phone door, and the Enclavis team cloud only Brain sync, so neither gets an attachment. */
export type DeviceKind = "device" | "phone" | "cloud";

/** What a paired device may reach: read tools only, or what any harness on its Toolkit may. */
export type DeviceReach = "reads" | "full";

const marker = "device:paired";
const version = "Paired device";
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const absent = sha256("absent");

export const isPairedDevice = (agentId: string | undefined): boolean => agentId !== undefined && /^device-[0-9a-f-]{36}$/.test(agentId);

const rowOf = (row: Record<string, unknown>): PairedDevice => ({ deviceId: String(row.device_id), name: String(row.name), publicKey: String(row.public_key), pairedAt: String(row.paired_at), removedAt: row.removed_at === null ? undefined : String(row.removed_at), reach: row.reach === "full" ? "full" : "reads", kind: row.kind === "phone" || row.kind === "cloud" ? row.kind : "device", linkedAt: row.linked_at === null ? undefined : String(row.linked_at) });

export const listPairedDevices = (db: DatabaseSync): PairedDevice[] => db.prepare("SELECT * FROM paired_devices ORDER BY paired_at").all().map(rowOf);

/** The device still paired that holds this key. */
export const pairedDeviceByKey = (db: DatabaseSync, publicKey: string): PairedDevice | undefined => {
  const row = db.prepare("SELECT * FROM paired_devices WHERE public_key = ? AND removed_at IS NULL").get(publicKey);
  return row === undefined ? undefined : rowOf(row);
};

/** The kind of a device still paired. */
export const pairedDeviceKind = (db: DatabaseSync, deviceId: string): DeviceKind | undefined => (db.prepare("SELECT kind FROM paired_devices WHERE device_id = ? AND removed_at IS NULL").get(deviceId) as { kind: DeviceKind } | undefined)?.kind;

/** The name history shows, also once the device is removed. */
export const pairedDeviceName = (db: DatabaseSync, agentId: string): string | undefined => {
  if (isPairedDevice(agentId)) return (db.prepare("SELECT name FROM paired_devices WHERE device_id = ?").get(agentId) as { name: string } | undefined)?.name;
  const key = /^key-([0-9a-f]{16})$/.exec(agentId)?.[1];
  const found = key === undefined ? undefined : db.prepare("SELECT k.label, d.name FROM team_client_keys k JOIN paired_devices d ON d.device_id = k.device_id WHERE k.key_id = ?").get(key) as { label: string; name: string } | undefined;
  return found === undefined ? undefined : `${found.label}, a key of ${found.name}`;
};

export const DEVICE_READS_ONLY = "This device reaches read tools only. The owner can let it reach more in Connect on the Mac.";

/** A paired device, or a client key a member made on it, that the owner has not let reach more than reads. A device without its row is kept to reads too. */
export const deviceReadsOnly = (db: DatabaseSync, agentId: string | undefined): boolean => {
  const deviceId = agentId === undefined ? undefined : memberOfAgent(db, agentId);
  return deviceId !== undefined && (db.prepare("SELECT reach FROM paired_devices WHERE device_id = ?").get(deviceId) as { reach: string } | undefined)?.reach !== "full";
};

/**
 * Full reach is the free preset's asks for this device alone: every switch it turns off that can be
 * set for one harness goes off, until the owner turns one back on. Code mode stays as it was, since it
 * shapes the tools the device sees, not whether it asks. Home settings, Never ask and Toolkit rules stay
 * as they are, so a Toolkit rule that asks still asks. Reads needs no change: the reach gate refuses the rest.
 */
export const setPairedDeviceReach = (db: DatabaseSync, deviceId: string, reach: DeviceReach): boolean => inTransaction(db, () => {
  if (db.prepare("UPDATE paired_devices SET reach = ? WHERE device_id = ? AND removed_at IS NULL").run(reach, deviceId).changes !== 1) return false;
  const at = new Date().toISOString();
  if (reach === "full") for (const [key, value] of Object.entries(TRUST_PRESETS.free) as [TrustKey, boolean][]) if (!value && (TRUST[key].levels as readonly string[]).includes("harness")) setTrust(db, `harness:${deviceId}`, key, value, at, "preset");
  return true;
});

/** Inside the caller's transaction: an attached row for a device or a member's key, on the Toolkit it was given. */
const attachCaller = (db: DatabaseSync, agentId: string, toolkitId: string, at: string): void => {
  const attachmentId = randomUUID();
  const generation = nextAttachmentGeneration(db, agentId);
  insertStagedAttachment(db, { attachmentId, toolkitId, agentId, generation, lifecycleState: "staging", binaryPath: marker, binaryVersion: version, configPath: marker, sourceDigest: absent, managedDigest: sha256(JSON.stringify({ kind: "paired_device", deviceId: agentId, generation })), restoreDigest: absent, restoreBytes: undefined, modelCanary: "skipped", toolCanary: "pending", planId: attachmentId, planDigest: sha256(`pair ${agentId}`) }, at);
  // Pairing in the Connect window, with the code the person carried across, stands where an attach check stands.
  settleStagedAttachment(db, attachmentId, "skipped", "pass", { restoreDigest: absent, restoreBytes: undefined }, at);
  const note = "A paired device asks before it changes or deletes anything";
  inheritTrust(db, agentId, "ask_changes", true, note, at);
  inheritTrust(db, agentId, "ask_deletes", true, note, at);
  inheritTrust(db, agentId, "code_mode_changes", false, note, at);
};

const inTransaction = <T>(db: DatabaseSync, work: () => T): T => {
  db.exec("BEGIN IMMEDIATE");
  try { const done = work(); db.exec("COMMIT"); projectionChanged(db); return done; } catch (error) { db.exec("ROLLBACK"); throw error; }
};

/** A new device reaches reads whatever its team role: the role governs team actions, the owner widens reach. */
/** A phone paired, removed, or that removed itself, or a cloud that removed itself, is a row in Activity, named by it (trust-activity.ts). */
const notePhone = (db: DatabaseSync, label: "Paired a phone" | "Removed a phone" | "Removed itself" | typeof CLOUD_PAIRED, name: string, at: string): void => {
  db.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('device', 'phone_change', ?, 'person', ?, ?)").run(JSON.stringify(label), name.slice(0, 300), at);
};

/** A phone that paired the Enclavis team cloud, as a row in Activity named by that phone. */
export const CLOUD_PAIRED = "Paired Enclavis team cloud";
export const noteCloudPaired = (db: DatabaseSync, phone: string): void => { notePhone(db, CLOUD_PAIRED, phone, new Date().toISOString()); projectionChanged(db); };

/* The Enclavis web link is the phone a Link Enclavis press paired: the press marks its pairing, and the owner's six digits mark the phone, in a row Activity does not show. Never the name, which the phone offers. */
export const markEnclavisLink = (db: DatabaseSync, deviceId: string, at: string): void => {
  db.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('device', 'enclavis_link', ?, 'person', NULL, ?)").run(JSON.stringify(deviceId), at);
};
/** Whether this live phone is the Enclavis web link. A link paired again later by an ordinary pairing is not. */
export const linkedToEnclavis = (db: DatabaseSync, deviceId: string): boolean =>
  db.prepare("SELECT 1 FROM paired_devices d JOIN trust_changes t ON t.scope = 'device' AND t.key = 'enclavis_link' AND t.value_json = json_quote(d.device_id) AND t.at >= d.paired_at WHERE d.device_id = ? AND d.kind = 'phone' AND d.removed_at IS NULL").get(deviceId) !== undefined;

/** The device holds its link now, or its link just ended: Connect keeps when it last reached this Mac. */
export const notePairedDeviceLinked = (db: DatabaseSync, deviceId: string): void => { db.prepare("UPDATE paired_devices SET linked_at = ? WHERE device_id = ?").run(new Date().toISOString(), deviceId); };

/** The live Enclavis web links: the phones a Link Enclavis press marked, and the ones the web named so before the mark existed. */
export const enclavisWebLinks = (db: DatabaseSync): PairedDevice[] => listPairedDevices(db).filter((device) => device.kind === "phone" && device.removedAt === undefined && (device.name === "Enclavis web" || linkedToEnclavis(db, device.deviceId)));

// ponytail: a browser that lost its key never tells Connect, so a link silent for a day counts as lost. Lower it if owners wait on it.
export const STALE_LINK_MS = 24 * 60 * 60 * 1000;
/** A link that has not reached this Mac for STALE_LINK_MS since it paired or last held its link. Give a device that holds its link now a linkedAt of now. */
export const linkIsStale = (device: PairedDevice): boolean => Date.now() - Math.max(Date.parse(device.pairedAt), Date.parse(device.linkedAt ?? device.pairedAt)) > STALE_LINK_MS;

/**
 * A key paired once comes back when a browser links again with its stable key. A live row of the same kind answers as it is,
 * with its reach and grants kept. A removed row pairs afresh under its own device_id, so its history stays linked, with
 * nothing it held before: reach goes back to reads, and its role, passkey and the owner's trust choices for it end.
 */
export const addPairedDevice = (db: DatabaseSync, name: string, publicKey: string, at: string, role?: "owner" | "admin" | "member", kind: DeviceKind = "device"): string => {
  const held = db.prepare("SELECT device_id, kind, removed_at FROM paired_devices WHERE public_key = ?").get(publicKey) as { device_id: string; kind: DeviceKind; removed_at: string | null } | undefined;
  if (held !== undefined && held.removed_at === null) {
    if (held.kind !== kind) throw new Error(`That key is already paired as a ${held.kind}. Remove it in Connect first.`);
    renamePairedDevice(db, held.device_id, name);
    return held.device_id;
  }
  const deviceId = held?.device_id ?? `device-${randomUUID()}`;
  const added = inTransaction(db, () => {
    if (held === undefined) db.prepare("INSERT INTO paired_devices (device_id, name, public_key, paired_at, reach, kind) VALUES (?, ?, ?, ?, 'reads', ?)").run(deviceId, name, publicKey, at, kind);
    else {
      db.prepare("UPDATE paired_devices SET name = ?, paired_at = ?, removed_at = NULL, reach = 'reads', kind = ? WHERE device_id = ?").run(name, at, kind, deviceId);
      db.prepare("DELETE FROM team_members WHERE device_id = ?").run(deviceId);
      db.prepare("DELETE FROM phone_passkeys WHERE device_id = ?").run(deviceId);
      for (const { key } of db.prepare("SELECT key FROM trust_settings WHERE scope = ? AND origin = 'person'").all(`harness:${deviceId}`) as { key: TrustKey }[]) setTrust(db, `harness:${deviceId}`, key, undefined, at);
    }
    if (role !== undefined) db.prepare("INSERT INTO team_members (device_id, role, joined_at) VALUES (?, ?, ?)").run(deviceId, role, at);
    if (kind === "device") attachCaller(db, deviceId, defaultToolkitId, at);
    if (kind === "phone") notePhone(db, "Paired a phone", name, at);
    return deviceId;
  });
  if (kind === "phone") projectionChanged(db);
  return added;
};

/** A member's client key is its own caller too, on the Toolkit the member chose. Only the secret's hash is kept. */
export const addClientKey = (db: DatabaseSync, key: { readonly keyId: string; readonly deviceId: string; readonly label: string; readonly toolkitId: string; readonly projectId: string | undefined; readonly secretSha256: string }, at: string): void => inTransaction(db, () => {
  db.prepare("INSERT INTO team_client_keys (key_id, device_id, label, toolkit_id, project_id, secret_sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(key.keyId, key.deviceId, key.label, key.toolkitId, key.projectId ?? null, key.secretSha256, at);
  attachCaller(db, `key-${key.keyId}`, key.toolkitId, at);
});

/** Ends a client key: no request with it is answered from now on, and its attachment is released. */
export const revokeClientKey = (db: DatabaseSync, keyId: string, at: string): boolean => {
  if (db.prepare("UPDATE team_client_keys SET revoked_at = ? WHERE key_id = ? AND revoked_at IS NULL").run(at, keyId).changes !== 1) return false;
  const live = findLiveAttachment(db, `key-${keyId}`);
  if (live !== undefined) releaseLiveAttachment(db, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at);
  projectionChanged(db);
  return true;
};

/** Ends every client key a device made, when the device is removed or gets a new key. */
const endClientKeys = (db: DatabaseSync, deviceId: string, at: string): void => {
  for (const { key_id } of db.prepare("SELECT key_id FROM team_client_keys WHERE device_id = ? AND revoked_at IS NULL").all(deviceId) as { key_id: string }[]) revokeClientKey(db, key_id, at);
};

export const renamePairedDevice = (db: DatabaseSync, deviceId: string, name: string): boolean => {
  const changed = db.prepare("UPDATE paired_devices SET name = ? WHERE device_id = ? AND removed_at IS NULL").run(name, deviceId).changes === 1;
  if (changed) projectionChanged(db);
  return changed;
};

/** Puts a new key on a device that stays paired, keeping its name, Toolkit, trust and reach. */
export const rekeyPairedDevice = (db: DatabaseSync, deviceId: string, publicKey: string, at: string): boolean => {
  const changed = db.prepare("UPDATE paired_devices SET public_key = ? WHERE device_id = ? AND removed_at IS NULL").run(publicKey, deviceId).changes === 1;
  if (changed) { endClientKeys(db, deviceId, at); projectionChanged(db); }
  return changed;
};

/** The owner removes a device, or the device removes itself over its own link. */
export const removePairedDevice = (db: DatabaseSync, deviceId: string, at: string, by: "owner" | "itself" = "owner"): boolean => {
  const phone = db.prepare("SELECT name, kind FROM paired_devices WHERE device_id = ? AND removed_at IS NULL AND kind IN ('phone', 'cloud')").get(deviceId) as { name: string; kind: "phone" | "cloud" } | undefined;
  if (db.prepare("UPDATE paired_devices SET removed_at = ? WHERE device_id = ? AND removed_at IS NULL").run(at, deviceId).changes !== 1) return false;
  // A cloud that removed itself is named in Activity as a phone is; the owner's removal of a cloud is not a phone change.
  if (phone !== undefined && (phone.kind === "phone" || by === "itself")) notePhone(db, by === "itself" ? "Removed itself" : "Removed a phone", phone.kind === "cloud" ? "Enclavis team cloud" : phone.name, at);
  const live = findLiveAttachment(db, deviceId);
  if (live !== undefined) releaseLiveAttachment(db, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at);
  endClientKeys(db, deviceId, at);
  projectionChanged(db);
  return true;
};
