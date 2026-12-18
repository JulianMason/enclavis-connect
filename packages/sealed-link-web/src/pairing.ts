/*
 * Pairs a device with the Mac from the QR code link: Noise XXpsk3 on the code's meeting route, then
 * the six digit matching code the owner types on the Mac. A device with a passkey sends it inside
 * the handshake, for the Mac's re-check of a yes; a device without one pairs the same way.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { dial, Frame, fromBase64url, isRecord, isText, parseJson, RelayRefused, sealed, toBase64url, type Pipe, type SealedLink } from "./link.js";
import { Handshake, type KeyPair } from "./noise.js";

type Bytes = Uint8Array;
const utf8 = (text: string): Bytes => new TextEncoder().encode(text);
const fromUtf8 = (bytes: Bytes): string => new TextDecoder().decode(bytes);
export const PAIR_PROLOGUE = "enclavis-connect-pair-v1";

export const derive = (secret: Bytes, info: string): Bytes => hkdf(sha256, secret, new Uint8Array(0), utf8(info), 32);
export const fingerprint = (text: string): string => toBase64url(sha256(utf8(text)));
/** A relay route: the fingerprint of the Ed25519 key text that claims it (relay.ts routeOf). */
export const routeOf = fingerprint;
/** The route the pairing code meets at and the secret the handshake mixes in, as Connect's pairingKeys. */
export interface PairingKeys { readonly meet: string; readonly psk: Bytes }
export const pairingKeys = (code: string): PairingKeys => ({
  meet: routeOf(toBase64url(ed25519.getPublicKey(derive(utf8(code), "enclavis pairing rendezvous")))),
  psk: derive(utf8(code), "enclavis pairing psk"),
});

/** What the Connect window's QR code carries after the #, so no server ever sees it. */
export interface Invite { readonly code: string; readonly route: string; readonly macKey: Bytes }
const codeLetters = /^[0-9A-HJKMNP-TV-Z]{20}$/;
const keyText = /^[A-Za-z0-9_-]{43}$/;
export const readInvite = (hash: string): Invite | undefined => {
  const found = /^#?p=([^.]+)\.([^.]+)\.([^.&]+)$/.exec(hash);
  if (found === null) return undefined;
  const [, code = "", route = "", macKey = ""] = found;
  if (!codeLetters.test(code) || !keyText.test(route) || !keyText.test(macKey)) return undefined;
  return { code, route, macKey: fromBase64url(macKey) };
};

/**
 * Six digits both ends derive from the finished pairing handshake hash (docs/design/phone-remote.md,
 * Pairing step 4), so a relay that ran two handshakes in the middle shows different digits on each side.
 */
export const matchingCode = (handshakeHash: Bytes): string =>
  String(new DataView(derive(handshakeHash, "enclavis phone pair v1").buffer).getUint32(0) % 1_000_000).padStart(6, "0");
const confirmWithinMs = 5 * 60_000;
const pingEveryMs = 20_000;
export class PairingDeclined extends Error { constructor() { super("The pairing was not accepted on your Mac, or its code ran out. Ask for a new code."); } }
/** The passkey the Mac keeps at pairing, for the re-check of a yes: the credential id and its ES256 COSE_Key, each base64url. */
export type PairingPasskey = { readonly id: string; readonly publicKey: string };

/**
 * Pairs this device with the Mac that showed the QR code: Noise XXpsk3 on the code's meeting route.
 * The Mac must prove the code and must hold the very key the QR code named before the device says anything.
 * The device then shows the matching code and waits: the owner types it on the Mac, which sends Hello,
 * or ends the link with no Hello when it drops the device. Without a passkey the Mac keeps none, so a yes
 * that needs the re-check is refused from this device.
 */
export const pairDevice = async (relay: string, invite: Invite, own: KeyPair, name: string, showCode: (code: string) => void, passkey?: PairingPasskey): Promise<{ readonly deviceId: string }> => {
  const { meet, psk } = pairingKeys(invite.code);
  let pipe: Pipe;
  try { pipe = await dial(relay, meet); }
  catch (error) { throw new Error(error instanceof RelayRefused ? "No Mac is waiting with that code. Ask for a new one in Connect on your Mac." : "The relay could not be reached."); }
  try {
    const handshake = new Handshake("XXpsk3", true, own, utf8(PAIR_PROLOGUE), { psk });
    pipe.send(handshake.write());
    handshake.read(await pipe.next());
    if (handshake.remoteStatic === undefined || bytesToHex(handshake.remoteStatic) !== bytesToHex(invite.macKey)) throw new Error("mac key");
    const offered = passkey === undefined ? { name: name.slice(0, 80) } : { name: name.slice(0, 80), passkey: { id: passkey.id, publicKey: passkey.publicKey } };
    pipe.send(handshake.write(utf8(JSON.stringify(offered))));
    const finished = handshake.finish();
    showCode(matchingCode(finished.handshakeHash));
    return await new Promise<{ readonly deviceId: string }>((done, fail) => {
      const ping = setInterval(() => link.send(Frame.Ping, 0), pingEveryMs);
      const limit = setTimeout(() => link.end(), confirmWithinMs);
      const link = sealed(pipe, finished, (type, _stream, payload) => {
        if (type !== Frame.Hello) return;
        const told = parseJson(fromUtf8(payload));
        if (isRecord(told) && isText(told.deviceId) && told.route === invite.route) done({ deviceId: told.deviceId });
        else fail(new Error("hello"));
        // A queued Hello may arrive while sealed() is still assigning link.
        queueMicrotask(() => link.end());
      }, () => { clearInterval(ping); clearTimeout(limit); fail(new PairingDeclined()); });
    });
  } catch (error) {
    if (error instanceof PairingDeclined) throw error;
    throw new Error("Pairing failed. The code was wrong or used, or something between this device and your Mac changed the messages. Ask for a new code.");
  } finally { pipe.close(); }
};

/**
 * Removes this device from the Mac, as the owner's removal does: its links end, Connect's runner session
 * is revoked and the Mac's devices list drops it. The link's own key names the device, so it can never
 * remove another. The Mac asks no one: removing itself only lowers access. It works while the phone
 * remote is off too. Afterwards the link's state is "removed"; a device that was removed already resolves.
 */
export const forgetDevice = async (link: SealedLink): Promise<void> => {
  try { await link.connect(); } catch (error) { if (link.state === "removed") return; throw error; }
  const answer = await link.request("POST", "/device/forget");
  if (answer.status !== 200) throw new Error("Your Mac did not remove this device. Remove it in Connect on your Mac.");
};
