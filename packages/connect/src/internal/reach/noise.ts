/*
 * The Noise Protocol Framework (revision 34), only what reach uses:
 * Noise_XXpsk3_25519_ChaChaPoly_SHA256 to pair, Noise_IK_25519_ChaChaPoly_SHA256 for each link.
 * Every primitive is node:crypto. The handshake follows the specification's
 * SymmetricState and HandshakeState word for word, so it can be checked against it.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto";

const x25519Private = Buffer.from("302e020100300506032b656e04220420", "hex");
const x25519Public = Buffer.from("302a300506032b656e032100", "hex");
const empty = Buffer.alloc(0);

export interface KeyPair { readonly privateKey: Buffer; readonly publicKey: Buffer }

export const keyPairFrom = (privateKey: Buffer): KeyPair => {
  const key = createPrivateKey({ key: Buffer.concat([x25519Private, privateKey]), format: "der", type: "pkcs8" });
  return { privateKey, publicKey: createPublicKey(key).export({ format: "der", type: "spki" }).subarray(x25519Public.length) };
};
export const newKeyPair = (): KeyPair => {
  const { privateKey } = generateKeyPairSync("x25519");
  return keyPairFrom(privateKey.export({ format: "der", type: "pkcs8" }).subarray(x25519Private.length));
};
const dh = (own: KeyPair, publicKey: Buffer): Buffer => diffieHellman({
  privateKey: createPrivateKey({ key: Buffer.concat([x25519Private, own.privateKey]), format: "der", type: "pkcs8" }),
  publicKey: createPublicKey({ key: Buffer.concat([x25519Public, publicKey]), format: "der", type: "spki" }),
});

const sha256 = (...parts: Buffer[]): Buffer => createHash("sha256").update(Buffer.concat(parts)).digest();
const hmac = (key: Buffer, ...parts: Buffer[]): Buffer => createHmac("sha256", key).update(Buffer.concat(parts)).digest();
const hkdf = (chainingKey: Buffer, input: Buffer, outputs: 2 | 3): Buffer[] => {
  const temp = hmac(chainingKey, input);
  const first = hmac(temp, Buffer.of(1));
  const second = hmac(temp, first, Buffer.of(2));
  return outputs === 2 ? [first, second] : [first, second, hmac(temp, second, Buffer.of(3))];
};

const nonceOf = (n: bigint): Buffer => { const nonce = Buffer.alloc(12); nonce.writeBigUInt64LE(n, 4); return nonce; };
const encrypt = (key: Buffer, n: bigint, ad: Buffer, plaintext: Buffer): Buffer => {
  const cipher = createCipheriv("chacha20-poly1305", key, nonceOf(n), { authTagLength: 16 });
  cipher.setAAD(ad, { plaintextLength: plaintext.length });
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
};
const decrypt = (key: Buffer, n: bigint, ad: Buffer, ciphertext: Buffer): Buffer => {
  if (ciphertext.length < 16) throw new NoiseFailure();
  const decipher = createDecipheriv("chacha20-poly1305", key, nonceOf(n), { authTagLength: 16 });
  decipher.setAAD(ad, { plaintextLength: ciphertext.length - 16 });
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  try { return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]); } catch { throw new NoiseFailure(); }
};

/** Any message that does not open: altered, replayed, out of order, or from the wrong key. The link ends. */
export class NoiseFailure extends Error { constructor() { super("The message did not open."); } }

/** Messages between rekeys in each direction. Both ends count the same, so no message says when. */
const rekeyEvery = 4096n;
const maximumNonce = 2n ** 64n - 1n;

/** One direction of a finished link: a key, a counter that never repeats, and a rekey every 4096 messages. */
export class CipherState {
  private n = 0n;
  constructor(private key: Buffer) {}
  private step(): bigint {
    if (this.n >= maximumNonce - 1n) throw new NoiseFailure();
    if (this.n > 0n && this.n % rekeyEvery === 0n) this.key = encrypt(this.key, maximumNonce, empty, Buffer.alloc(32)).subarray(0, 32);
    return this.n++;
  }
  seal(plaintext: Buffer): Buffer { return encrypt(this.key, this.step(), empty, plaintext); }
  open(ciphertext: Buffer): Buffer { return decrypt(this.key, this.step(), empty, ciphertext); }
}

type Token = "e" | "s" | "ee" | "es" | "se" | "ss" | "psk";
const patterns = {
  XXpsk3: { name: "Noise_XXpsk3_25519_ChaChaPoly_SHA256", responderKnown: false, messages: [["e"], ["e", "ee", "s", "es"], ["s", "se", "psk"]] as Token[][] },
  IK: { name: "Noise_IK_25519_ChaChaPoly_SHA256", responderKnown: true, messages: [["e", "es", "s", "ss"], ["e", "ee", "se"]] as Token[][] },
};

export interface Finished { readonly send: CipherState; readonly receive: CipherState; readonly remoteStatic: Buffer; readonly handshakeHash: Buffer }

/** One side of one handshake. Write and read alternate; after the last message, finish gives the two directions. */
export class Handshake {
  private h: Buffer;
  private ck: Buffer;
  private k: Buffer | undefined;
  private n = 0n;
  private e: KeyPair | undefined;
  private re: Buffer | undefined;
  private rs: Buffer | undefined;
  private index = 0;
  private readonly pattern: (typeof patterns)[keyof typeof patterns];
  private readonly psk: boolean;
  private readonly pskValue: Buffer | undefined;

  constructor(kind: keyof typeof patterns, private readonly initiator: boolean, private readonly s: KeyPair, prologue: Buffer, options: { readonly remoteStatic?: Buffer; readonly psk?: Buffer; readonly ephemeral?: KeyPair } = {}) {
    this.pattern = patterns[kind];
    this.psk = this.pattern.messages.some((message) => message.includes("psk"));
    if (this.psk && options.psk?.length !== 32) throw new Error("This handshake needs a 32 byte shared secret.");
    const name = Buffer.from(this.pattern.name);
    this.h = name.length <= 32 ? Buffer.concat([name, Buffer.alloc(32 - name.length)]) : sha256(name);
    this.ck = this.h;
    this.mixHash(prologue);
    this.rs = options.remoteStatic;
    this.e = options.ephemeral;
    this.pskValue = options.psk;
    if (this.pattern.responderKnown) this.mixHash(initiator ? options.remoteStatic! : s.publicKey);
  }

  private mixHash(data: Buffer): void { this.h = sha256(this.h, data); }
  private mixKey(input: Buffer): void { const [ck, k] = hkdf(this.ck, input, 2); this.ck = ck!; this.k = k!; this.n = 0n; }
  private mixKeyAndHash(input: Buffer): void { const [ck, h, k] = hkdf(this.ck, input, 3); this.ck = ck!; this.mixHash(h!); this.k = k!; this.n = 0n; }
  private encryptAndHash(plaintext: Buffer): Buffer {
    const out = this.k === undefined ? plaintext : encrypt(this.k, this.n++, this.h, plaintext);
    this.mixHash(out);
    return out;
  }
  private decryptAndHash(ciphertext: Buffer): Buffer {
    const out = this.k === undefined ? ciphertext : decrypt(this.k, this.n++, this.h, ciphertext);
    this.mixHash(ciphertext);
    return out;
  }
  private dhToken(token: "ee" | "es" | "se" | "ss"): Buffer {
    // The first letter is the initiator's key, the second the responder's.
    const mine = token[this.initiator ? 0 : 1] === "e" ? this.e! : this.s;
    const theirs = token[this.initiator ? 1 : 0] === "e" ? this.re! : this.rs!;
    return dh(mine, theirs);
  }
  private myTurn(): Token[] {
    const tokens = this.pattern.messages[this.index];
    if (tokens === undefined) throw new NoiseFailure();
    this.index += 1;
    return tokens;
  }

  get done(): boolean { return this.index === this.pattern.messages.length; }
  get remoteStatic(): Buffer | undefined { return this.rs; }

  write(payload: Buffer = empty): Buffer {
    if ((this.index % 2 === 0) !== this.initiator) throw new Error("Not this side's turn to write.");
    const out: Buffer[] = [];
    for (const token of this.myTurn()) {
      if (token === "e") { this.e ??= newKeyPair(); out.push(this.e.publicKey); this.mixHash(this.e.publicKey); if (this.psk) this.mixKey(this.e.publicKey); }
      else if (token === "s") out.push(this.encryptAndHash(this.s.publicKey));
      else if (token === "psk") this.mixKeyAndHash(this.pskValue!);
      else this.mixKey(this.dhToken(token));
    }
    out.push(this.encryptAndHash(payload));
    return Buffer.concat(out);
  }

  read(message: Buffer): Buffer {
    if ((this.index % 2 === 0) === this.initiator) throw new Error("Not this side's turn to read.");
    let at = 0;
    const take = (length: number): Buffer => { if (at + length > message.length) throw new NoiseFailure(); const part = message.subarray(at, at + length); at += length; return part; };
    for (const token of this.myTurn()) {
      if (token === "e") { this.re = Buffer.from(take(32)); this.mixHash(this.re); if (this.psk) this.mixKey(this.re); }
      else if (token === "s") this.rs = Buffer.from(this.decryptAndHash(take(this.k === undefined ? 32 : 48)));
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
