/*
 * The browser's half of the Noise Protocol Framework (revision 34): the same two handshakes as
 * packages/connect/src/internal/reach/noise.ts, byte for byte, on pinned @noble libraries because
 * WebCrypto has no ChaCha20-Poly1305. Noise_XXpsk3_25519_ChaChaPoly_SHA256 to pair,
 * Noise_IK_25519_ChaChaPoly_SHA256 for each link.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";

type Bytes = Uint8Array;
const empty = new Uint8Array(0);

export interface KeyPair { readonly privateKey: Bytes; readonly publicKey: Bytes }
export const keyPairFrom = (privateKey: Bytes): KeyPair => ({ privateKey, publicKey: x25519.getPublicKey(privateKey) });
export const newKeyPair = (): KeyPair => keyPairFrom(x25519.utils.randomSecretKey());

const hash = (...parts: Bytes[]): Bytes => sha256(concatBytes(...parts));
const mac = (key: Bytes, ...parts: Bytes[]): Bytes => hmac(sha256, key, concatBytes(...parts));
const hkdf = (chainingKey: Bytes, input: Bytes, outputs: 2 | 3): Bytes[] => {
  const temp = mac(chainingKey, input);
  const first = mac(temp, Uint8Array.of(1));
  const second = mac(temp, first, Uint8Array.of(2));
  return outputs === 2 ? [first, second] : [first, second, mac(temp, second, Uint8Array.of(3))];
};

const nonceOf = (n: bigint): Bytes => { const nonce = new Uint8Array(12); new DataView(nonce.buffer).setBigUint64(4, n, true); return nonce; };
const encrypt = (key: Bytes, n: bigint, ad: Bytes, plaintext: Bytes): Bytes => chacha20poly1305(key, nonceOf(n), ad).encrypt(plaintext);
const decrypt = (key: Bytes, n: bigint, ad: Bytes, ciphertext: Bytes): Bytes => {
  if (ciphertext.length < 16) throw new NoiseFailure();
  try { return chacha20poly1305(key, nonceOf(n), ad).decrypt(ciphertext); } catch { throw new NoiseFailure(); }
};

/** Any message that does not open: altered, replayed, out of order, or from the wrong key. The link ends. */
export class NoiseFailure extends Error { constructor() { super("The message did not open."); } }

const rekeyEvery = 4096n;
const maximumNonce = 2n ** 64n - 1n;

/** One direction of a finished link, rekeyed every 4096 messages exactly as the Mac does. */
export class CipherState {
  private n = 0n;
  constructor(private key: Bytes) {}
  private step(): bigint {
    if (this.n >= maximumNonce - 1n) throw new NoiseFailure();
    if (this.n > 0n && this.n % rekeyEvery === 0n) this.key = encrypt(this.key, maximumNonce, empty, new Uint8Array(32)).subarray(0, 32);
    return this.n++;
  }
  seal(plaintext: Bytes): Bytes { return encrypt(this.key, this.step(), empty, plaintext); }
  open(ciphertext: Bytes): Bytes { return decrypt(this.key, this.step(), empty, ciphertext); }
}

type Token = "e" | "s" | "ee" | "es" | "se" | "ss" | "psk";
// SAFETY: every literal below is a Token; the assertion only names the element type for includes().
const patterns = {
  XXpsk3: { name: "Noise_XXpsk3_25519_ChaChaPoly_SHA256", responderKnown: false, messages: [["e"], ["e", "ee", "s", "es"], ["s", "se", "psk"]] as Token[][] },
  IK: { name: "Noise_IK_25519_ChaChaPoly_SHA256", responderKnown: true, messages: [["e", "es", "s", "ss"], ["e", "ee", "se"]] as Token[][] },
};

export interface Finished { readonly send: CipherState; readonly receive: CipherState; readonly remoteStatic: Bytes; readonly handshakeHash: Bytes }

/** One side of one handshake. Write and read alternate; after the last message, finish gives the two directions. */
export class Handshake {
  private h: Bytes;
  private ck: Bytes;
  private k: Bytes | undefined;
  private n = 0n;
  private e: KeyPair | undefined;
  private re: Bytes | undefined;
  private rs: Bytes | undefined;
  private index = 0;
  private readonly pattern: (typeof patterns)[keyof typeof patterns];
  private readonly psk: boolean;
  private readonly pskValue: Bytes | undefined;

  constructor(kind: keyof typeof patterns, private readonly initiator: boolean, private readonly s: KeyPair, prologue: Bytes, options: { readonly remoteStatic?: Bytes; readonly psk?: Bytes; readonly ephemeral?: KeyPair } = {}) {
    this.pattern = patterns[kind];
    this.psk = this.pattern.messages.some((message) => message.includes("psk"));
    if (this.psk && options.psk?.length !== 32) throw new Error("This handshake needs a 32 byte shared secret.");
    const name = new TextEncoder().encode(this.pattern.name);
    this.h = name.length <= 32 ? concatBytes(name, new Uint8Array(32 - name.length)) : sha256(name);
    this.ck = this.h;
    this.mixHash(prologue);
    this.rs = options.remoteStatic;
    this.e = options.ephemeral;
    this.pskValue = options.psk;
    if (this.pattern.responderKnown) {
      const known = initiator ? options.remoteStatic : s.publicKey;
      if (known?.length !== 32) throw new Error("This handshake needs the other side's 32 byte key.");
      this.mixHash(known);
    }
  }

  private mixHash(data: Bytes): void { this.h = hash(this.h, data); }
  private mixKey(input: Bytes): void { const [ck, k] = hkdf(this.ck, input, 2); this.ck = ck!; this.k = k!; this.n = 0n; }
  private mixKeyAndHash(input: Bytes): void { const [ck, h, k] = hkdf(this.ck, input, 3); this.ck = ck!; this.mixHash(h!); this.k = k!; this.n = 0n; }
  private encryptAndHash(plaintext: Bytes): Bytes {
    const out = this.k === undefined ? plaintext : encrypt(this.k, this.n++, this.h, plaintext);
    this.mixHash(out);
    return out;
  }
  private decryptAndHash(ciphertext: Bytes): Bytes {
    const out = this.k === undefined ? ciphertext : decrypt(this.k, this.n++, this.h, ciphertext);
    this.mixHash(ciphertext);
    return out;
  }
  private dhToken(token: "ee" | "es" | "se" | "ss"): Bytes {
    // The first letter is the initiator's key, the second the responder's.
    const mine = token[this.initiator ? 0 : 1] === "e" ? this.e! : this.s;
    const theirs = token[this.initiator ? 1 : 0] === "e" ? this.re! : this.rs!;
    try { return x25519.getSharedSecret(mine.privateKey, theirs); } catch { throw new NoiseFailure(); }
  }
  private myTurn(): Token[] {
    const tokens = this.pattern.messages[this.index];
    if (tokens === undefined) throw new NoiseFailure();
    this.index += 1;
    return tokens;
  }

  get done(): boolean { return this.index === this.pattern.messages.length; }
  get remoteStatic(): Bytes | undefined { return this.rs; }

  write(payload: Bytes = empty): Bytes {
    if ((this.index % 2 === 0) !== this.initiator) throw new Error("Not this side's turn to write.");
    const out: Bytes[] = [];
    for (const token of this.myTurn()) {
      if (token === "e") { this.e ??= newKeyPair(); out.push(this.e.publicKey); this.mixHash(this.e.publicKey); if (this.psk) this.mixKey(this.e.publicKey); }
      else if (token === "s") out.push(this.encryptAndHash(this.s.publicKey));
      else if (token === "psk") this.mixKeyAndHash(this.pskValue!);
      else this.mixKey(this.dhToken(token));
    }
    out.push(this.encryptAndHash(payload));
    return concatBytes(...out);
  }

  read(message: Bytes): Bytes {
    if ((this.index % 2 === 0) === this.initiator) throw new Error("Not this side's turn to read.");
    let at = 0;
    const take = (length: number): Bytes => { if (at + length > message.length) throw new NoiseFailure(); const part = message.slice(at, at + length); at += length; return part; };
    for (const token of this.myTurn()) {
      if (token === "e") { this.re = take(32); this.mixHash(this.re); if (this.psk) this.mixKey(this.re); }
      else if (token === "s") this.rs = this.decryptAndHash(take(this.k === undefined ? 32 : 48)).slice();
      else if (token === "psk") this.mixKeyAndHash(this.pskValue!);
      else this.mixKey(this.dhToken(token));
    }
    return this.decryptAndHash(message.subarray(at));
  }

  finish(): Finished {
    if (!this.done || this.rs === undefined) throw new NoiseFailure();
    const [first, second] = hkdf(this.ck, empty, 2);
    const initiatorToResponder = new CipherState(first!);
    const responderToInitiator = new CipherState(second!);
    return { send: this.initiator ? initiatorToResponder : responderToInitiator, receive: this.initiator ? responderToInitiator : initiatorToResponder, remoteStatic: this.rs, handshakeHash: this.h };
  }
}
