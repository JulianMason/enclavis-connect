/*
 * The owner's re-check for a yes from the phone. When the Connect window would ask for Touch ID or
 * the owner's own press before this yes, the phone gives a fresh passkey assertion, Face ID, for that
 * one call: the Mac sends a one time challenge bound to the call, the continuation and the phone,
 * good for sixty seconds, and checks the assertion against the passkey the phone sent at pairing.
 * See docs/design/phone-remote.md.
 */
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { withApprovalCards } from "../control/approval-cards.js";
import { listPendingInvocationApprovals } from "../persistence/invocation-store.js";
import { phonePasskey } from "../persistence/phone-action-store.js";
import { trustOn } from "../trust/trust-settings.js";

export const phoneRpId = "relay.enclavis.io";
const phoneOrigin = `https://${phoneRpId}`;
const challengeMs = 60_000;
const sha256 = (bytes: Buffer | string): Buffer => createHash("sha256").update(bytes).digest();

/** The public key of a COSE_Key for ES256 on P-256 (kty 2, alg -7, crv 1, x and y of 32 bytes). Undefined for any other key. */
export const coseP256 = (bytes: Buffer): KeyObject | undefined => {
  let at = 0;
  const head = (): { readonly major: number; readonly value: number } => {
    const byte = bytes[at++];
    if (byte === undefined) throw new Error("short");
    const short = byte & 31;
    if (short > 24) throw new Error("long");
    const value = short === 24 ? bytes[at++] : short;
    if (value === undefined) throw new Error("short");
    return { major: byte >> 5, value };
  };
  const item = (): number | Buffer => {
    const { major, value } = head();
    if (major === 0) return value;
    if (major === 1) return -1 - value;
    if (major !== 2 || at + value > bytes.length) throw new Error("not a key");
    at += value;
    return bytes.subarray(at - value, at);
  };
  try {
    const { major, value: count } = head();
    if (major !== 5) return undefined;
    const map = new Map<number | Buffer, number | Buffer>();
    for (let index = 0; index < count; index += 1) map.set(item(), item());
    const x = map.get(-2);
    const y = map.get(-3);
    if (at !== bytes.length || map.get(1) !== 2 || map.get(3) !== -7 || map.get(-1) !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) return undefined;
    return createPublicKey({ key: { kty: "EC", crv: "P-256", x: x.toString("base64url"), y: y.toString("base64url") }, format: "jwk" });
  } catch { return undefined; }
};

export interface PhonePresenceAskV1 { readonly challenge: string; readonly rpId: string; readonly credentialId: string; readonly expiresAt: string }

export interface PhonePresence {
  /** Whether the window would ask for Touch ID or the owner's own press before this yes. */
  needed(invocationId: string): boolean;
  /** A one time challenge for this call, or undefined when the phone has no passkey here. */
  ask(deviceId: string, invocationId: string, continuationId: string): PhonePresenceAskV1 | undefined;
  /** Whether this assertion answers a challenge for exactly this call from this phone. Each challenge is tried once. */
  check(deviceId: string, invocationId: string, continuationId: string, assertion: unknown): boolean;
}

export const createPhonePresence = (database: DatabaseSync, dataDirectory: string): PhonePresence => {
  const challenges = new Map<string, { readonly deviceId: string; readonly invocationId: string; readonly continuationId: string; readonly until: number }>();
  return {
    // As the window: the press rule asks for every yes; Touch ID asks for a call that sends or changes something outside, and a call Connect cannot name counts as one.
    needed: (invocationId) => {
      if (trustOn(database, "press_for_yes")) return true;
      if (!existsSync(join(dataDirectory, "touch-id-on"))) return false;
      return withApprovalCards(database, listPendingInvocationApprovals(database, true)).find((approval) => approval.invocationId === invocationId)?.card?.sends ?? true;
    },
    ask: (deviceId, invocationId, continuationId) => {
      const passkey = phonePasskey(database, deviceId);
      if (passkey === undefined) return undefined;
      for (const [key, held] of challenges) if (held.until < Date.now()) challenges.delete(key);
      const challenge = randomBytes(32).toString("base64url");
      const until = Date.now() + challengeMs;
      challenges.set(challenge, { deviceId, invocationId, continuationId, until });
      return { challenge, rpId: phoneRpId, credentialId: passkey.credentialId, expiresAt: new Date(until).toISOString() };
    },
    check: (deviceId, invocationId, continuationId, assertion) => {
      try {
        const given = assertion as Record<string, unknown>;
        const field = (name: string): string => { const value = given[name]; if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,4096}$/.test(value)) throw new Error(name); return value; };
        const challenge = field("challenge");
        const held = challenges.get(challenge);
        challenges.delete(challenge);
        if (held === undefined || held.until < Date.now() || held.deviceId !== deviceId || held.invocationId !== invocationId || held.continuationId !== continuationId) return false;
        const passkey = phonePasskey(database, deviceId);
        const key = passkey === undefined ? undefined : coseP256(Buffer.from(passkey.publicKey, "base64url"));
        if (key === undefined || passkey?.credentialId !== field("credentialId")) return false;
        const clientData = Buffer.from(field("clientDataJSON"), "base64url");
        const said = JSON.parse(clientData.toString("utf8")) as { type?: unknown; challenge?: unknown; origin?: unknown };
        if (said.type !== "webauthn.get" || said.challenge !== challenge || said.origin !== phoneOrigin) return false;
        // Authenticator data: the rp id hash, then flags with user present (1) and user verified (4).
        const data = Buffer.from(field("authenticatorData"), "base64url");
        if (data.length < 37 || !data.subarray(0, 32).equals(sha256(phoneRpId)) || (data[32]! & 0x05) !== 0x05) return false;
        return verify("sha256", Buffer.concat([data, sha256(clientData)]), { key, dsaEncoding: "der" }, Buffer.from(field("signature"), "base64url"));
      } catch { return false; }
    },
  };
};
