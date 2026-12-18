/*
 * The phone keeps no secret in browser storage. One passkey holds the Mac's route and key in its
 * user handle (route || macKey, 64 bytes), and its PRF output is the seed of the phone's X25519 link
 * key, made again on every visit behind Face ID. PRF needs iOS 18 or later.
 */
import { concatBytes } from "@noble/hashes/utils.js";
import { fromBase64url, keyPairFrom, toBase64url, type KeyPair } from "@enclavis/sealed-link-web";
import { derive, type Invite, type PhonePasskey } from "./pairing.js";

type Bytes = Uint8Array;
export interface PhoneKeys { readonly route: string; readonly macKey: Bytes; readonly own: KeyPair }
/** A new passkey also gives what pairing sends the Mac. A later visit cannot give the public key again. */
export interface NewPhoneKeys extends PhoneKeys { readonly passkey: PhonePasskey }
/** The Mac's one time challenge for a yes, from its 428 answer. */
export interface PresenceAsk { readonly challenge: string; readonly rpId: string; readonly credentialId: string }
/** The passkey answer the Mac checks, each field base64url. The signature is DER. */
export type PresenceAnswer = { readonly challenge: string; readonly credentialId: string; readonly clientDataJSON: string; readonly authenticatorData: string; readonly signature: string };

const prfInput = new TextEncoder().encode("enclavis phone link v1");
const linkLabel = "enclavis phone link key";
export const PRF_MISSING = "This phone cannot make the Connect key. It needs iOS 18 or later, with passkeys turned on.";

const bytesOf = (source: BufferSource): Bytes => source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
const fresh = () => crypto.getRandomValues(new Uint8Array(32));
const credentialOf = (found: Credential | null): PublicKeyCredential => {
  if (!(found instanceof PublicKeyCredential)) throw new Error("No passkey was made or chosen.");
  return found;
};
/** The phone's link key from a PRF output. The label keeps it from equalling any other key made from the same output. */
export const linkKeyOf = (prf: Bytes): KeyPair => keyPairFrom(derive(prf, linkLabel));
const base64url = (buffer: ArrayBuffer): string => toBase64url(new Uint8Array(buffer));

/** The passkey's public key as the COSE_Key the Mac keeps: {1: 2, 3: -7, -1: 1, -2: x, -3: y}. Any key not on P-256 throws. */
const coseKeyOf = async (spki: ArrayBuffer): Promise<Bytes> => {
  const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  return concatBytes(Uint8Array.of(0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20), point.subarray(1, 33), Uint8Array.of(0x22, 0x58, 0x20), point.subarray(33, 65));
};

const evaluate = async (allow: BufferSource | undefined): Promise<{ readonly prf: Bytes; readonly userHandle: Bytes | undefined }> => {
  const credential = credentialOf(await navigator.credentials.get({ publicKey: {
    rpId: location.hostname,
    challenge: fresh(),
    userVerification: "required",
    allowCredentials: allow === undefined ? [] : [{ type: "public-key", id: allow }],
    extensions: { prf: { eval: { first: prfInput } } },
  } }));
  const first = credential.getClientExtensionResults().prf?.results?.first;
  if (first === undefined) throw new Error(PRF_MISSING);
  const response = credential.response;
  const handle = response instanceof AuthenticatorAssertionResponse && response.userHandle !== null ? new Uint8Array(response.userHandle) : undefined;
  return { prf: bytesOf(first), userHandle: handle };
};

/** Makes the passkey for the Mac in the QR code, and the link key that goes with it. */
export const createPasskey = async (invite: Invite, label: string): Promise<NewPhoneKeys> => {
  if (globalThis.PublicKeyCredential === undefined) throw new Error(PRF_MISSING);
  const credential = credentialOf(await navigator.credentials.create({ publicKey: {
    rp: { id: location.hostname, name: "Enclavis Connect" },
    user: { id: concatBytes(fromBase64url(invite.route), invite.macKey), name: label, displayName: label },
    challenge: fresh(),
    // ES256 only: the Mac keeps no other key for the re-check.
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    extensions: { prf: { eval: { first: prfInput } } },
  } }));
  const prf = credential.getClientExtensionResults().prf;
  const made = prf?.results?.first;
  if (made === undefined && prf?.enabled !== true) throw new Error(PRF_MISSING);
  const spki = (credential.response as AuthenticatorAttestationResponse).getPublicKey();
  if (spki === null) throw new Error("This phone did not give the passkey's public key. Connect needs it to check a yes.");
  const passkey = { id: base64url(credential.rawId), publicKey: toBase64url(await coseKeyOf(spki)) };
  // Some authenticators give PRF only when the passkey is used, not when it is made.
  const first = made === undefined ? (await evaluate(credential.rawId)).prf : bytesOf(made);
  return { route: invite.route, macKey: invite.macKey, own: linkKeyOf(first), passkey };
};

/** A fresh Face ID for one yes: the passkey signs the Mac's challenge (docs/design/phone-remote.md, "The re-check for a yes"). */
export const confirmPresence = async (ask: PresenceAsk): Promise<PresenceAnswer> => {
  const credential = credentialOf(await navigator.credentials.get({ publicKey: {
    challenge: fromBase64url(ask.challenge),
    rpId: ask.rpId,
    allowCredentials: [{ type: "public-key", id: fromBase64url(ask.credentialId) }],
    userVerification: "required",
  } }));
  const response = credential.response as AuthenticatorAssertionResponse;
  return { challenge: ask.challenge, credentialId: base64url(credential.rawId), clientDataJSON: base64url(response.clientDataJSON), authenticatorData: base64url(response.authenticatorData), signature: base64url(response.signature) };
};

/** A later visit: one passkey prompt gives back the Mac's route and key and this phone's link key. */
export const recoverPasskey = async (): Promise<PhoneKeys> => {
  if (globalThis.PublicKeyCredential === undefined) throw new Error(PRF_MISSING);
  const { prf, userHandle } = await evaluate(undefined);
  if (userHandle?.length !== 64) throw new Error("That passkey is not a Connect phone passkey.");
  return { route: toBase64url(userHandle.subarray(0, 32)), macKey: userHandle.slice(32), own: linkKeyOf(prf) };
};
