import { createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";

/**
 * A self signed certificate for the dashboard on the local network.
 *
 * Node can sign but cannot write a certificate, and a dependency for one small
 * structure is not worth carrying, so the DER is written here. The certificate
 * names no address: a browser warns about any self signed certificate anyway,
 * and the owner checks the fingerprint the Connect window shows.
 */
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const size = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const sequence = (...parts: Buffer[]): Buffer => der(0x30, ...parts);
const objectId = (dotted: string): Buffer => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const value of rest) {
    const chunk = [value & 0x7f];
    for (let left = value >> 7; left > 0; left >>= 7) chunk.unshift((left & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
// UTCTime holds dates up to 2049, which is all this certificate needs.
const utcTime = (at: Date): Buffer => der(0x17, Buffer.from(`${at.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));
const ecdsaWithSha256 = sequence(objectId("1.2.840.10045.4.3.2"));
const name = sequence(der(0x31, sequence(objectId("2.5.4.3"), der(0x0c, Buffer.from("Enclavis Connect")))));
const dayMs = 86_400_000;
/** Within the 398 days a browser accepts for one certificate. */
const lifetimeDays = 397;

export interface LanIdentity { readonly key: string; readonly cert: string }

export const makeLanIdentity = (now = new Date()): LanIdentity => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f | 0x01;
  const basicConstraints = sequence(objectId("2.5.29.19"), der(0x04, sequence()));
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ecdsaWithSha256,
    name,
    sequence(utcTime(new Date(now.getTime() - dayMs)), utcTime(new Date(now.getTime() + lifetimeDays * dayMs))),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(basicConstraints)),
  );
  const signature = sign("sha256", tbs, privateKey);
  const certificate = sequence(tbs, ecdsaWithSha256, der(0x03, Buffer.from([0]), signature));
  const lines = certificate.toString("base64").match(/.{1,64}/g) ?? [];
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), cert: `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n` };
};

/** The SHA-256 fingerprint the window shows, or undefined when the certificate is unusable or ends within a month. */
export const lanFingerprint = (identity: LanIdentity, now = Date.now()): string | undefined => {
  try {
    const parsed = new X509Certificate(identity.cert);
    return Date.parse(parsed.validTo) - now > 30 * dayMs && parsed.checkPrivateKey(createPrivateKey(identity.key)) ? parsed.fingerprint256 : undefined;
  } catch { return undefined; }
};