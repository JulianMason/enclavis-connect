import { createDecipheriv, createHash, createHmac, pbkdf2Sync } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * Opens Firefox's saved logins: logins.json holds each user name and password
 * sealed with one key, and key4.db holds that key, sealed with the primary
 * password, which is empty when the person set none. The layout is NSS's own
 * (security/nss/lib/softoken/lgglue and sdb), as firefox_decrypt and firepwd
 * read it.
 */

interface Node { readonly tag: number; readonly body: Buffer; readonly children: readonly Node[] }

/** Just enough DER for NSS's sealed values: sequences, octet strings, integers and object ids. */
const der = (bytes: Buffer, at = 0): { readonly node: Node; readonly end: number } => {
  const tag = bytes[at]!;
  let length = bytes[at + 1]!;
  let start = at + 2;
  if (length & 0x80) {
    const size = length & 0x7f;
    length = 0;
    for (let index = 0; index < size; index += 1) length = length * 256 + bytes[start + index]!;
    start += size;
  }
  const body = bytes.subarray(start, start + length);
  if (body.length !== length) throw new Error("short_der");
  const children: Node[] = [];
  if (tag === 0x30) for (let inner = 0; inner < body.length;) { const read = der(body, inner); children.push(read.node); inner = read.end; }
  return { node: { tag, body, children }, end: start + length };
};
const oid = (node: Node): string => {
  const parts = [Math.floor(node.body[0]! / 40), node.body[0]! % 40];
  let value = 0;
  for (const byte of node.body.subarray(1)) { value = value * 128 + (byte & 0x7f); if (!(byte & 0x80)) { parts.push(value); value = 0; } }
  return parts.join(".");
};
const integer = (node: Node): number => node.body.reduce((sum, byte) => sum * 256 + byte, 0);
const child = (node: Node | undefined, index: number): Node => { const found = node?.children[index]; if (found === undefined) throw new Error("bad_der"); return found; };

const PBES2 = "1.2.840.113549.1.5.13";
const SHA1_3DES = "1.2.840.113549.1.12.5.1.3";
const AES_256_CBC = "2.16.840.1.101.3.4.1.42";
const DES_EDE3_CBC = "1.2.840.113549.3.7";
const PRF: Record<string, string> = { "1.2.840.113549.2.7": "sha1", "1.2.840.113549.2.9": "sha256", "1.2.840.113549.2.10": "sha384", "1.2.840.113549.2.11": "sha512" };

/**
 * One value sealed under the primary password: PBES2 with PBKDF2 and AES-256, or the older SHA-1 and 3DES.
 * NSS hashes the global salt and the password with SHA-384 when the salt is 48 bytes, which it is once a
 * primary password is set, and with SHA-1 otherwise (lib/softoken/sftkpwd.c, sftkdb_passwordToKey).
 */
const openSealed = (sealed: Buffer, globalSalt: Buffer, primaryPassword: string): Buffer => {
  const root = der(sealed).node;
  const scheme = child(root, 0);
  const ciphertext = child(root, 1).body;
  const hashed = createHash(globalSalt.length === 48 ? "sha384" : "sha1").update(Buffer.concat([globalSalt, Buffer.from(primaryPassword, "utf8")])).digest();
  const kind = oid(child(scheme, 0));
  if (kind === PBES2) {
    const derivation = child(child(child(scheme, 1), 0), 1);
    const salt = child(derivation, 0).body;
    const rounds = integer(child(derivation, 1));
    const length = integer(child(derivation, 2));
    const cipher = child(child(scheme, 1), 1);
    if (oid(child(cipher, 0)) !== AES_256_CBC) throw new Error("unknown_cipher");
    const prf = derivation.children[3] === undefined ? "sha1" : PRF[oid(child(derivation.children[3], 0))];
    if (prf === undefined) throw new Error("unknown_prf");
    const key = pbkdf2Sync(hashed, salt, rounds, length, prf);
    const decipher = createDecipheriv("aes-256-cbc", key, Buffer.concat([Buffer.from([0x04, 0x0e]), child(cipher, 1).body]));
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }
  if (kind === SHA1_3DES) {
    const salt = child(child(scheme, 1), 0).body;
    const padded = Buffer.concat([salt, Buffer.alloc(Math.max(0, 20 - salt.length))]);
    const mixed = createHash("sha1").update(Buffer.concat([hashed, salt])).digest();
    const first = createHmac("sha1", mixed).update(Buffer.concat([padded, salt])).digest();
    const middle = createHmac("sha1", mixed).update(padded).digest();
    const second = createHmac("sha1", mixed).update(Buffer.concat([middle, salt])).digest();
    const material = Buffer.concat([first, second]);
    const decipher = createDecipheriv("des-ede3-cbc", material.subarray(0, 24), material.subarray(material.length - 8));
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }
  throw new Error("unknown_scheme");
};

export type FirefoxKey = { readonly key: Buffer } | { readonly refused: "primary_password" | "unreadable" };

/** The key that seals logins.json, from a copy of key4.db. */
export const firefoxKey = (keys: DatabaseSync, primaryPassword = ""): FirefoxKey => {
  try {
    const meta = keys.prepare("SELECT item1, item2 FROM metaData WHERE id = 'password'").get() as { item1: Uint8Array; item2: Uint8Array } | undefined;
    if (meta === undefined) return { refused: "unreadable" };
    const globalSalt = Buffer.from(meta.item1);
    let check: Buffer;
    try { check = openSealed(Buffer.from(meta.item2), globalSalt, primaryPassword); } catch { return { refused: "primary_password" }; }
    if (!check.subarray(0, 14).equals(Buffer.from("password-check"))) return { refused: "primary_password" };
    const want = Buffer.from("f8000000000000000000000000000001", "hex");
    const rows = keys.prepare("SELECT a11, a102 FROM nssPrivate").all() as { a11: Uint8Array | null; a102: Uint8Array | null }[];
    const row = rows.find((found) => found.a102 !== null && Buffer.from(found.a102).equals(want) && found.a11 !== null);
    if (row === undefined) return { refused: "unreadable" };
    return { key: openSealed(Buffer.from(row.a11!), globalSalt, primaryPassword) };
  } catch { return { refused: "unreadable" }; }
};

/** Opens one encryptedUsername or encryptedPassword from logins.json. */
export const openFirefoxValue = (key: Buffer) => (encoded: string): string | undefined => {
  try {
    const root = der(Buffer.from(encoded, "base64")).node;
    const scheme = child(root, 1);
    const cipher = oid(child(scheme, 0));
    const iv = child(scheme, 1).body;
    const sealed = child(root, 2).body;
    const decipher = cipher === DES_EDE3_CBC ? createDecipheriv("des-ede3-cbc", key.subarray(0, 24), iv)
      : cipher === AES_256_CBC ? createDecipheriv("aes-256-cbc", key.subarray(0, 32), iv) : undefined;
    return decipher === undefined ? undefined : Buffer.concat([decipher.update(sealed), decipher.final()]).toString("utf8");
  } catch { return undefined; }
};
