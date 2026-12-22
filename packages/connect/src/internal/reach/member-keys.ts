/*
 * Member keys a team cloud signs. The owner trusts one team cloud in the Connect window, after a
 * browser that paired with six digits offers it. From then on Connect pulls the cloud's signed member
 * list, lets a listed key link when this Mac accepted it or an accepted key of the same member vouched
 * for it, and closes a key's links the moment the list drops it. The cloud can add no key on its own:
 * a new key needs a vouch Connect checks itself, by a key it accepted or by the passkey it pinned.
 * See the member keys contract in @enclavis/sealed-link-web/README.md.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { addPairedDevice, listPairedDevices, pairedDeviceKind, type PairedDevice } from "../persistence/paired-device-store.js";
import { writePrivateFile } from "../persistence/private-file.js";
import { sendOutbound } from "../upstream/http-request.js";
import { coseP256 } from "./phone-presence.js";

type Vouch = { readonly kind: "key"; readonly keyId: string; readonly signature: string }
  | { readonly kind: "passkey"; readonly credentialId: string; readonly authenticatorData: string; readonly clientDataJSON: string; readonly signature: string };
interface ListedKey { readonly keyId: string; readonly publicKey: string; readonly addedAt: string; readonly label: string; readonly vouchedBy: Vouch | null }
interface Member { readonly memberId: string; readonly name: string; readonly keys: readonly ListedKey[] }
interface MemberList { readonly teamId: string; readonly teamName: string; readonly origin: string; readonly revision: number; readonly members: readonly Member[] }
interface Pins { readonly teamId: string; readonly teamName: string; readonly origin: string; readonly cloudPublicKey: string; readonly listUrl: string }
interface Passkey { readonly credentialId: string; readonly coseKey: string; readonly rpId: string; readonly origin: string }
/** A key this Mac accepted, and the device row it links as. made: the row is the team's, not a six digit pairing. */
interface Accepted { readonly keyId: string; readonly memberId: string; readonly linkKey: string; readonly deviceId: string; readonly made: boolean }
interface Saved { readonly pins: Pins; readonly passkeys: Record<string, Passkey>; payload: string; revision: number; accepted: Accepted[]; lastGood: number }
interface Offer extends Saved { readonly listToken: string; readonly memberName: string; readonly until: number }
interface Waiting { readonly keyId: string; readonly memberId: string; readonly name: string; readonly label: string; readonly linkKey: string }

export interface LinkMember { readonly memberId: string; readonly name: string }
export type TeamStateV1 = { readonly state: "offer"; readonly teamName: string; readonly fingerprint: string; readonly memberName: string }
  | { readonly state: "trusted"; readonly teamName: string; readonly fingerprint: string; readonly updatedAt: string; readonly stale: boolean; readonly waiting: readonly { readonly keyId: string; readonly name: string; readonly label: string }[] };

export interface MemberKeys {
  /** For a link that opened: the device to serve it as, a code to close it with, or undefined to go on as before. */
  decide(linkKey: string, device: PairedDevice | undefined): Promise<PairedDevice | string | undefined>;
  /** A browser's offer of its team, over a link the owner paired with six digits. */
  offer(device: PairedDevice, linkKey: string, body: Buffer): Promise<{ readonly status: number; readonly body: string }>;
  /** Who holds this device's member key, for the runner and Activity. */
  who(deviceId: string): LinkMember | undefined;
  status(): TeamStateV1 | undefined;
  /** The trusted team's id and member list address, which name its cloud's origin. */
  pinned(): { readonly teamId: string; readonly listUrl: string } | undefined;
  trust(): Promise<void>;
  untrust(): Promise<void>;
  allow(keyId: string): void;
  close(): void;
}

const fileName = "team-member-keys.json";
const offerMs = 10 * 60_000;
const pullEveryMs = 60_000;
const pullAfterMs = 10_000;
const sha256 = (bytes: Buffer | string): Buffer => createHash("sha256").update(bytes).digest();
const from = (text: string): Buffer => Buffer.from(text, "base64url");
const text = (value: unknown, maximum = 2048): value is string => typeof value === "string" && value.length >= 1 && value.length <= maximum;
const b64 = (value: unknown, bytes?: number, maximum = 8192): value is string => text(value, maximum) && /^[A-Za-z0-9_-]+$/.test(value) && (bytes === undefined || from(value).length === bytes);
const keyIdOf = (publicKey: string): string => sha256(from(publicKey)).subarray(0, 16).toString("base64url");

/** Mirrors memberKeyChallenge in @enclavis/sealed-link-web. That package is private, and this one is published with no dependency on it. */
export const memberKeyChallenge = (teamId: string, memberId: string, publicKey: string, addedAt: string): Buffer =>
  sha256(`enclavis-member-key-v1\n${teamId}\n${memberId}\n${publicKey}\n${addedAt}`);
/** Mirrors teamFingerprint there: the first 8 bytes of SHA-256 of the raw cloud key, in 4 groups of 4 hex. */
export const teamFingerprint = (cloudPublicKey: string): string => sha256(from(cloudPublicKey)).subarray(0, 8).toString("hex").match(/.{4}/g)!.join(" ");

const P = 2n ** 255n - 19n;
const power = (base: bigint, exponent: bigint): bigint => {
  let result = 1n;
  for (let at = base % P; exponent > 0n; exponent >>= 1n, at = at * at % P) if (exponent & 1n) result = result * at % P;
  return result;
};
/** The X25519 form of an Ed25519 public key, u = (1 + y) / (1 - y), as noble's toMontgomery gives: the key a member's link opens with. */
export const montgomery = (edPublic: string): string => {
  const bytes = Buffer.from(from(edPublic));
  bytes[31]! &= 0x7f;
  const y = BigInt(`0x${Buffer.from(bytes).reverse().toString("hex")}`) % P;
  const u = (1n + y) * power((1n - y + P) % P, P - 2n) % P;
  return Buffer.from(u.toString(16).padStart(64, "0"), "hex").reverse().toString("base64url");
};
const edVerify = (publicKey: string, data: Buffer, signature: string): boolean => {
  try { return verify(null, data, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" }), from(signature)); } catch { return false; }
};

const listedKey = (value: unknown): value is ListedKey => {
  const key = value as Partial<Record<keyof ListedKey, unknown>>;
  const vouch = key?.vouchedBy as Record<string, unknown> | null | undefined;
  return typeof key === "object" && key !== null && b64(key.publicKey, 32) && key.keyId === keyIdOf(key.publicKey as string) && text(key.addedAt, 64) && text(key.label, 200)
    && (vouch === null || typeof vouch === "object" && vouch !== undefined && (vouch.kind === "key" && b64(vouch.keyId) && b64(vouch.signature, 64)
      || vouch.kind === "passkey" && b64(vouch.credentialId) && b64(vouch.authenticatorData) && b64(vouch.clientDataJSON) && b64(vouch.signature)));
};
const member = (value: unknown): value is Member => {
  const each = value as Partial<Record<keyof Member, unknown>>;
  return typeof each === "object" && each !== null && text(each.memberId, 200) && text(each.name, 200) && Array.isArray(each.keys) && each.keys.every(listedKey);
};

/**
 * A signed list Connect may take: the pinned cloud key signed these payload bytes as sent, the list
 * names the pinned team and origin, and its revision never goes down. An equal revision is the same bytes.
 */
const openList = (envelope: unknown, pins: Pins, stored?: { readonly payload: string; readonly revision: number }): { readonly list: MemberList; readonly payload: string } | undefined => {
  const signed = envelope as Record<string, unknown> | null;
  if (typeof signed !== "object" || signed === null || signed.schema !== "EnclavisSignedMemberListV1" || signed.cloudKeyId !== keyIdOf(pins.cloudPublicKey) || !b64(signed.payload, undefined, 4 * 1024 * 1024) || !b64(signed.signature, 64)) return undefined;
  const bytes = from(signed.payload as string);
  if (!edVerify(pins.cloudPublicKey, bytes, signed.signature as string)) return undefined;
  let list: Record<string, unknown>;
  try { list = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>; } catch { return undefined; }
  if (list?.schema !== "EnclavisMemberListV1" || list.teamId !== pins.teamId || list.origin !== pins.origin || !text(list.teamName, 200) || !Number.isSafeInteger(list.revision) || (list.revision as number) < 0 || !Array.isArray(list.members) || !list.members.every(member)) return undefined;
  if (stored !== undefined && ((list.revision as number) < stored.revision || list.revision === stored.revision && signed.payload !== stored.payload)) return undefined;
  return { list: list as unknown as MemberList, payload: signed.payload as string };
};

const passkeyVouched = (vouch: Extract<Vouch, { kind: "passkey" }>, passkey: Passkey | undefined, challenge: Buffer): boolean => {
  const key = passkey === undefined || vouch.credentialId !== passkey.credentialId ? undefined : coseP256(from(passkey.coseKey));
  if (key === undefined) return false;
  try {
    const clientData = from(vouch.clientDataJSON);
    const said = JSON.parse(clientData.toString("utf8")) as { type?: unknown; challenge?: unknown; origin?: unknown };
    if (said.type !== "webauthn.get" || said.challenge !== challenge.toString("base64url") || said.origin !== passkey!.origin) return false;
    // The rp id hash, then flags with user verified (4). The sign count is not checked.
    const data = from(vouch.authenticatorData);
    if (data.length < 37 || !data.subarray(0, 32).equals(sha256(passkey!.rpId)) || (data[32]! & 0x04) === 0) return false;
    return verify("sha256", Buffer.concat([data, sha256(clientData)]), { key, dsaEncoding: "der" }, from(vouch.signature));
  } catch { return false; }
};

export const createMemberKeys = (options: {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly dataDirectory: string;
  /** Removes the device and closes its links with this code. */
  readonly end: (deviceId: string, code: string) => void;
  readonly linked: (deviceId: string) => boolean;
  readonly log: (line: Record<string, string | number>) => void;
}): MemberKeys => {
  const { database, credentials, log } = options;
  const token = credentialLocator("team-member-list", "team_list_token", 0);
  let saved: Saved | undefined;
  try { saved = JSON.parse(readFileSync(join(options.dataDirectory, fileName), "utf8")) as Saved; } catch { saved = undefined; }
  let offered: (Offer & { readonly deviceId: string; readonly keyId: string; readonly memberId: string; readonly linkKey: string }) | undefined;
  const waiting = new Map<string, Waiting>();
  let lastPull = 0;
  let pulling: Promise<void> | undefined;
  const save = (): void => { if (saved !== undefined) writePrivateFile(options.dataDirectory, fileName, JSON.stringify(saved), 0o600); };
  const current = (): MemberList | undefined => saved === undefined ? undefined : JSON.parse(from(saved.payload).toString("utf8")) as MemberList;
  const live = (deviceId: string): boolean => pairedDeviceKind(database, deviceId) !== undefined;
  const find = (list: MemberList | undefined, linkKey: string): { readonly member: Member; readonly key: ListedKey } | undefined => {
    for (const each of list?.members ?? []) for (const key of each.keys) if (montgomery(key.publicKey) === linkKey) return { member: each, key };
    return undefined;
  };
  const accept = (entry: Accepted): void => { saved!.accepted = [...saved!.accepted.filter((each) => each.linkKey !== entry.linkKey), entry]; waiting.delete(entry.keyId); save(); };
  const add = (member: Member, key: ListedKey): PairedDevice => {
    const deviceId = addPairedDevice(database, `${member.name}, ${key.label}`.slice(0, 80), montgomery(key.publicKey), new Date().toISOString(), undefined, "phone");
    accept({ keyId: key.keyId, memberId: member.memberId, linkKey: montgomery(key.publicKey), deviceId, made: true });
    log({ event: "team_member_key_accepted" });
    return listPairedDevices(database).find((device) => device.deviceId === deviceId)!;
  };

  /** Takes a list that checks: keys and members it no longer names lose their links at once, and are forgotten. */
  const apply = (list: MemberList, payload: string): void => {
    if (saved === undefined) return;
    saved.payload = payload;
    saved.revision = list.revision;
    saved.lastGood = Date.now();
    const gone = saved.accepted.filter((entry) => find(list, entry.linkKey)?.member.memberId !== entry.memberId);
    saved.accepted = saved.accepted.filter((entry) => !gone.includes(entry));
    for (const [keyId, held] of waiting) if (find(list, held.linkKey) === undefined) waiting.delete(keyId);
    save();
    for (const entry of gone) options.end(entry.deviceId, "key_revoked");
    if (gone.length > 0) log({ event: "team_member_keys_revoked", count: gone.length });
  };

  /** Pulls the list. An unreachable cloud or a list that does not check keeps the last good list. The token is never logged. */
  const pull = (): Promise<void> => pulling ??= (async () => {
    lastPull = Date.now();
    const pins = saved?.pins;
    const listToken = pins === undefined ? undefined : await credentials.read(token);
    if (pins === undefined || listToken === undefined) return;
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(new URL(pins.listUrl).hostname);
    const answer = await sendOutbound({ url: pins.listUrl, method: "GET", headers: { authorization: `Bearer ${listToken}`, "if-none-match": `"${saved!.revision}"`, accept: "application/json" }, timeoutMs: 5_000, overallTimeoutMs: 8_000, maximumBytes: 4 * 1024 * 1024, quiet: true, ...(loopback ? { proxy: "direct" } : {}) });
    if (saved === undefined || saved.pins !== pins) return;
    if (answer.status === 304) { saved.lastGood = Date.now(); save(); return; }
    let opened: ReturnType<typeof openList>;
    try { opened = answer.status === 200 ? openList(JSON.parse(answer.body), pins, saved) : undefined; } catch { opened = undefined; }
    if (opened === undefined) { log({ event: "team_list_refused", status: answer.status }); return; }
    apply(opened.list, opened.payload);
  })().catch(() => log({ event: "team_list_unreachable" })).finally(() => { pulling = undefined; });

  // Also pulls now and then with no link open, so the tray says the list is old only when the cloud does not answer.
  const every = setInterval(() => { if (saved?.accepted.some((entry) => options.linked(entry.deviceId)) || Date.now() - lastPull > 30 * 60_000) void pull(); }, pullEveryMs);
  every.unref();

  return {
    decide: async (linkKey, device) => {
      if (saved === undefined) return undefined;
      if (Date.now() - lastPull > pullAfterMs) await pull();
      if (saved === undefined) return undefined;
      const found = find(current(), linkKey);
      const mapped = saved.accepted.find((entry) => entry.linkKey === linkKey);
      if (found === undefined) {
        if (mapped !== undefined) { saved.accepted = saved.accepted.filter((entry) => entry !== mapped); save(); if (device !== undefined) options.end(device.deviceId, "key_revoked"); return "key_unknown"; }
        // A device the owner removed is told so, as before, and stops trying.
        return device !== undefined || database.prepare("SELECT 1 FROM paired_devices WHERE public_key = ?").get(linkKey) !== undefined ? undefined : "key_unknown";
      }
      const { member: holder, key } = found;
      if (mapped !== undefined && mapped.memberId === holder.memberId && device !== undefined && device.deviceId === mapped.deviceId) return device;
      // A key the owner paired with six digits is local presence: it is accepted for its member.
      if (device !== undefined) { if (device.kind === "phone") accept({ keyId: key.keyId, memberId: holder.memberId, linkKey, deviceId: device.deviceId, made: false }); return device; }
      const challenge = memberKeyChallenge(current()!.teamId, holder.memberId, key.publicKey, key.addedAt);
      const vouch = key.vouchedBy;
      const voucher = vouch?.kind === "key" ? holder.keys.find((each) => each.keyId === vouch.keyId) : undefined;
      const vouched = vouch?.kind === "passkey" ? passkeyVouched(vouch, saved.passkeys[holder.memberId], challenge)
        : vouch?.kind === "key" && voucher !== undefined && saved.accepted.some((entry) => entry.memberId === holder.memberId && entry.linkKey === montgomery(voucher.publicKey) && live(entry.deviceId)) && edVerify(voucher.publicKey, challenge, vouch.signature);
      if (vouched) return add(holder, key);
      waiting.set(key.keyId, { keyId: key.keyId, memberId: holder.memberId, name: holder.name, label: key.label, linkKey });
      log({ event: "team_member_key_unvouched" });
      return "key_unvouched";
    },
    offer: async (device, linkKey, body) => {
      const refuse = (status: number, code: string, message: string) => ({ status, body: JSON.stringify({ error: { code, message } }) });
      let asked: { trust?: Record<string, unknown>; signedList?: unknown; memberId?: unknown; keyId?: unknown; passkey?: Record<string, unknown> };
      try { asked = JSON.parse(body.toString("utf8")) as typeof asked; } catch { return refuse(400, "bad_trust", "That team offer is not JSON."); }
      const { trust, passkey } = asked;
      let listUrl: URL | undefined;
      try { listUrl = new URL(String(trust?.listUrl)); } catch { listUrl = undefined; }
      const loopback = listUrl !== undefined && ["127.0.0.1", "[::1]", "localhost"].includes(listUrl.hostname);
      if (device.kind !== "phone" || !text(trust?.teamId, 200) || !text(trust.teamName, 200) || !text(trust.origin) || !b64(trust.cloudPublicKey, 32) || !text(trust.listToken, 512) || listUrl === undefined || !(listUrl.protocol === "https:" || listUrl.protocol === "http:" && loopback)
        || !text(asked.memberId, 200) || !text(asked.keyId, 64) || !b64(passkey?.credentialId) || !b64(passkey?.coseKey) || !text(passkey?.rpId, 253) || coseP256(from(passkey.coseKey as string)) === undefined) return refuse(400, "bad_trust", "That team offer is missing a part.");
      const pins: Pins = { teamId: trust.teamId, teamName: trust.teamName, origin: trust.origin as string, cloudPublicKey: trust.cloudPublicKey as string, listUrl: listUrl.href };
      if (saved !== undefined && saved.pins.teamId !== pins.teamId) return refuse(409, "team_trusted", "This Mac trusts another team already.");
      const opened = openList(asked.signedList, saved?.pins ?? pins);
      const found = opened === undefined ? undefined : find(opened.list, linkKey);
      if (opened === undefined || found?.member.memberId !== asked.memberId || found.key.keyId !== asked.keyId) return refuse(422, "list_refused", "The team list does not check, or does not hold this browser's key.");
      const pinned: Passkey = { credentialId: passkey!.credentialId as string, coseKey: passkey!.coseKey as string, rpId: passkey!.rpId as string, origin: pins.origin };
      if (saved !== undefined) {
        // The same team: this member's own presence here, so their key is accepted and their passkey pinned if none is.
        saved.passkeys[found.member.memberId] ??= pinned;
        accept({ keyId: found.key.keyId, memberId: found.member.memberId, linkKey, deviceId: device.deviceId, made: false });
        return { status: 200, body: JSON.stringify({ schema: "TeamTrustOfferV1", state: "trusted", fingerprint: teamFingerprint(saved.pins.cloudPublicKey) }) };
      }
      offered = { pins, passkeys: { [found.member.memberId]: pinned }, payload: opened.payload, revision: opened.list.revision, accepted: [], lastGood: Date.now(), listToken: trust.listToken as string, memberName: found.member.name, until: Date.now() + offerMs, deviceId: device.deviceId, keyId: found.key.keyId, memberId: found.member.memberId, linkKey };
      log({ event: "team_trust_offered" });
      return { status: 200, body: JSON.stringify({ schema: "TeamTrustOfferV1", state: "waiting", fingerprint: teamFingerprint(pins.cloudPublicKey) }) };
    },
    who: (deviceId) => {
      const entry = saved?.accepted.find((each) => each.deviceId === deviceId);
      const holder = entry === undefined ? undefined : current()?.members.find((each) => each.memberId === entry.memberId);
      return holder === undefined ? undefined : { memberId: holder.memberId, name: holder.name };
    },
    status: () => {
      if (saved !== undefined) return { state: "trusted", teamName: current()!.teamName, fingerprint: teamFingerprint(saved.pins.cloudPublicKey), updatedAt: new Date(saved.lastGood).toISOString(), stale: Date.now() - saved.lastGood > connectEnvironment.teamListStaleMs(), waiting: [...waiting.values()].map(({ keyId, name, label }) => ({ keyId, name, label })) };
      if (offered === undefined || offered.until < Date.now() || !live(offered.deviceId)) return undefined;
      return { state: "offer", teamName: offered.pins.teamName, fingerprint: teamFingerprint(offered.pins.cloudPublicKey), memberName: offered.memberName };
    },
    pinned: () => saved === undefined ? undefined : { teamId: saved.pins.teamId, listUrl: saved.pins.listUrl },
    trust: async () => {
      const held = offered;
      if (held === undefined || held.until < Date.now() || !live(held.deviceId)) throw new Error("No team offer is waiting. Open the team in the browser again.");
      if (saved !== undefined) throw new Error("This Mac trusts a team already. Untrust it first.");
      await credentials.put(token, held.listToken);
      offered = undefined;
      saved = { pins: held.pins, passkeys: held.passkeys, payload: held.payload, revision: held.revision, accepted: [{ keyId: held.keyId, memberId: held.memberId, linkKey: held.linkKey, deviceId: held.deviceId, made: false }], lastGood: held.lastGood };
      save();
      lastPull = Date.now();
      log({ event: "team_trusted" });
    },
    untrust: async () => {
      const dropped = saved;
      saved = undefined;
      offered = undefined;
      waiting.clear();
      rmSync(join(options.dataDirectory, fileName), { force: true });
      await credentials.remove(token);
      for (const entry of dropped?.accepted ?? []) if (entry.made) options.end(entry.deviceId, "key_revoked");
      log({ event: "team_untrusted" });
    },
    allow: (keyId) => {
      const held = waiting.get(keyId);
      const found = held === undefined ? undefined : find(current(), held.linkKey);
      if (found === undefined || found.member.memberId !== held!.memberId) throw new Error("That key is no longer waiting.");
      add(found.member, found.key);
    },
    close: () => clearInterval(every),
  };
};
