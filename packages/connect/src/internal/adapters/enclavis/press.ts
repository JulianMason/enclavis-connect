import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../../canonical-json.js";

/**
 * The owner's press on a Today card in Enclavis, sent with the one call it approves.
 *
 * Enclavis signs it on the socket that carries the call, with a key made from that socket's own
 * access token. A model in Enclavis sees only the call's input, never the token, so it cannot make
 * or copy a press. The press names the call by its request id and by the digest of its address and
 * input, so it approves that call alone, and it ends after a minute.
 */
export const PRESS_LABEL = "enclavis-connect-press.v1";
export const PRESS_LIFETIME_MS = 60_000;
const skewMs = 5_000;

/** The key for one socket: HMAC-SHA256 of the label, keyed by the access token that opened it. */
export const pressKeyOf = (token: string): Buffer => createHmac("sha256", token).update(PRESS_LABEL).digest();

/** The digest the press binds: SHA-256 of the canonical JSON of the call's address and input. */
export const pressDigestOf = (address: unknown, input: unknown): string | undefined => {
  const canonical = canonicalJson({ address, input });
  return canonical === undefined ? undefined : createHash("sha256").update(canonical).digest("hex");
};

export const pressMacOf = (key: Buffer, clientRequestId: string, expiresAt: string, digest: string): string =>
  createHmac("sha256", key).update(`${PRESS_LABEL}\n${clientRequestId}\n${expiresAt}\n${digest}`).digest("hex");

export type PressRefusal = "press_invalid" | "press_expired" | "press_mismatch" | "press_replayed";
export const PRESS_REFUSED: Readonly<Record<PressRefusal, string>> = {
  press_invalid: "Connect could not confirm this press came from you, so nothing was sent. Press Send again.",
  press_expired: "This press waited too long before it reached your Mac, so nothing was sent. Press Send again.",
  press_mismatch: "What would be sent is not what you pressed Send on, so nothing was sent. Check the draft and press Send again.",
  press_replayed: "This press was already used once, so nothing more was sent. Check your app before you press Send again.",
};

/** Undefined when the press is good for this exact call; else why not. Replay is checked by the caller, which holds the ledger. */
export const checkPress = (press: unknown, key: Buffer | undefined, clientRequestId: string, address: unknown, input: unknown, now = Date.now()): PressRefusal | undefined => {
  if (key === undefined || press === null || typeof press !== "object" || Array.isArray(press)) return "press_invalid";
  const { expiresAt, digest, mac } = press as Record<string, unknown>;
  if (typeof expiresAt !== "string" || typeof digest !== "string" || typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac) || !/^[0-9a-f]{64}$/.test(digest)) return "press_invalid";
  if (!timingSafeEqual(Buffer.from(pressMacOf(key, clientRequestId, expiresAt, digest), "hex"), Buffer.from(mac, "hex"))) return "press_invalid";
  const ends = Date.parse(expiresAt);
  if (!Number.isFinite(ends) || ends < now - skewMs || ends > now + PRESS_LIFETIME_MS + skewMs) return "press_expired";
  return pressDigestOf(address, input) === digest ? undefined : "press_mismatch";
};
