/*
 * Member keys signed by the Enclavis team cloud. A member's Ed25519 key signs vouches and, through
 * its X25519 form, opens links. Connect defines the vouch challenge; this is the one copy both the web
 * and Connect use (Connect keeps a node:crypto mirror in reach/member-keys.ts, as it does RUNNER_BYTES_CAP).
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fromBase64url, parseJson, type Json, type SealedLink } from "./link.js";
import { keyPairFrom, type KeyPair } from "./noise.js";

type Bytes = Uint8Array<ArrayBuffer>;

/** SHA-256(UTF-8("enclavis-member-key-v1\n" + teamId + "\n" + memberId + "\n" + publicKey + "\n" + addedAt)): a key vouch signs it, a passkey vouch is its WebAuthn challenge. */
export const memberKeyChallenge = (teamId: string, memberId: string, publicKey: string, addedAt: string): Bytes =>
  sha256(new TextEncoder().encode(`enclavis-member-key-v1\n${teamId}\n${memberId}\n${publicKey}\n${addedAt}`)) as Bytes;

/** The team cloud key as people compare it: the first 8 bytes of SHA-256 of the raw public key, in 4 groups of 4 hex. */
export const teamFingerprint = (cloudPublicKey: string): string => bytesToHex(sha256(fromBase64url(cloudPublicKey)).subarray(0, 8)).match(/.{4}/g)!.join(" ");

/** The link key of a member key: its X25519 form, so one Ed25519 seed signs vouches and opens links. */
export const memberLinkKey = (seed: Uint8Array): KeyPair => keyPairFrom(ed25519.utils.toMontgomerySecret(seed) as Bytes);

/** What a browser sends after its six digit first link, for the owner to trust on the Mac. */
export interface TrustBundle {
  readonly trust: { readonly teamId: string; readonly teamName: string; readonly origin: string; readonly cloudPublicKey: string; readonly listUrl: string; readonly listToken: string };
  readonly signedList: Json;
  readonly memberId: string;
  readonly keyId: string;
  readonly passkey: { readonly credentialId: string; readonly coseKey: string; readonly rpId: string };
}

/**
 * Offers the team to Connect over a link the owner paired with six digits, with that link's member key.
 * Connect checks the list and that the link's key is the member's, then answers 200 { state: "waiting", fingerprint }
 * until the owner presses Trust in the Connect window, or { state: "trusted" } when this team is trusted already.
 */
export const presentTrust = async (link: SealedLink, bundle: TrustBundle): Promise<{ readonly status: number; readonly body: Json | undefined }> => {
  const answer = await link.request("POST", "/team/trust", bundle as unknown as Json);
  return { status: answer.status, body: parseJson(new TextDecoder().decode(answer.body)) };
};
