import { execFile } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { promisify } from "node:util";

const run = promisify(execFile);
const ed25519Prefix = Buffer.from("302a300506032b6570032100", "hex");

const boxLines = (encoded: string): string[] | undefined => {
  const text = Buffer.from(encoded.trim(), "base64").toString("utf8");
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  return lines.length >= 2 ? lines : undefined;
};

/**
 * Checks a Tauri updater signature: a minisign signature, base64 wrapped, made
 * over the BLAKE2b-512 digest of the artifact. The key comes from this build,
 * never from the update manifest.
 */
export const updateSignatureMatches = (publicKey: string, signature: string, artifactBlake2b512: Buffer): boolean => {
  try {
    const keyLines = boxLines(publicKey);
    const signatureLines = boxLines(signature);
    if (keyLines === undefined || signatureLines === undefined || signatureLines.length < 4) return false;
    const key = Buffer.from(keyLines[1], "base64");
    const signed = Buffer.from(signatureLines[1], "base64");
    const trusted = signatureLines[2];
    const global = Buffer.from(signatureLines[3], "base64");
    if (key.length !== 42 || key.subarray(0, 2).toString("latin1") !== "Ed" || signed.length !== 74 || signed.subarray(0, 2).toString("latin1") !== "ED" || !trusted.startsWith("trusted comment: ") || global.length !== 64) return false;
    if (!key.subarray(2, 10).equals(signed.subarray(2, 10))) return false;
    const publicKeyObject = createPublicKey({ key: Buffer.concat([ed25519Prefix, key.subarray(10)]), format: "der", type: "spki" });
    const raw = signed.subarray(10);
    return verify(null, artifactBlake2b512, publicKeyObject, raw)
      && verify(null, Buffer.concat([raw, Buffer.from(trusted.slice("trusted comment: ".length), "utf8")]), publicKeyObject, global);
  } catch { return false; }
};

/**
 * The installed app's designated requirement, or undefined when it is ad hoc signed and so names one exact build.
 * codesign marks a requirement it derived rather than read from the signature with "# ", as it does for every ad hoc app.
 */
export const stableSignerRequirement = async (appPath: string): Promise<string | undefined> => {
  const { stdout } = await run("/usr/bin/codesign", ["-d", "-r-", appPath], { timeout: 30_000 });
  const requirement = /^(?:# )?designated => (.+)$/m.exec(stdout)?.[1]?.trim();
  if (requirement === undefined) throw new Error("no designated requirement");
  return requirement.startsWith("cdhash ") ? undefined : requirement;
};

export const codeSignatureIntact = async (path: string): Promise<boolean> => {
  try { await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", path], { timeout: 120_000 }); return true; }
  catch { return false; }
};

/**
 * Why an update's code signature is not acceptable, or undefined when it is.
 * The signature must be intact. When the installed app is signed by a stable
 * identity, the update must be signed by that same identity.
 */
export const codeSignatureProblem = async (updatePath: string, installedPath: string): Promise<string | undefined> => {
  if (!await codeSignatureIntact(updatePath)) return "the app is not signed, or its signature does not cover every file";
  let requirement: string | undefined;
  try { requirement = await stableSignerRequirement(installedPath); } catch { return "Connect could not read the installed app's signature"; }
  if (requirement === undefined) return undefined;
  try { await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=${requirement}`, updatePath], { timeout: 120_000 }); return undefined; }
  catch { return "it is not signed by the same signer as the installed app"; }
};

/** The full SHA-256 hash of an app's signed code directory, which names one exact build, or undefined when it cannot be read. */
export const codeDirectoryHash = async (appPath: string): Promise<string | undefined> => {
  try { const { stderr } = await run("/usr/bin/codesign", ["-d", "-vvvv", appPath], { timeout: 30_000 }); return /^CandidateCDHashFull sha256=([0-9a-f]{64})$/m.exec(stderr)?.[1]; }
  catch { return undefined; }
};

export interface BundleIdentityV1 { readonly identifier: string; readonly version: string }

export const bundleIdentity = async (appPath: string): Promise<BundleIdentityV1 | undefined> => {
  const read = async (key: string): Promise<string | undefined> => {
    try { const { stdout } = await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", `${appPath}/Contents/Info.plist`], { timeout: 10_000 }); return stdout.trim() || undefined; }
    catch { return undefined; }
  };
  const identifier = await read("CFBundleIdentifier");
  const version = await read("CFBundleShortVersionString");
  return identifier === undefined || version === undefined ? undefined : { identifier, version };
};

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
export const isVersion = (value: string): boolean => {
  const parts = versionPattern.exec(value);
  return parts !== null && !parts[4]?.split(".").some((part) => /^0\d+$/.test(part));
};
const digits = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

/** Semantic version order: negative when a is older than b. */
export const compareVersions = (a: string, b: string): number => {
  const left = versionPattern.exec(a);
  const right = versionPattern.exec(b);
  if (left === null || right === null) return Number.NaN;
  for (let index = 1; index <= 3; index += 1) {
    const difference = digits(left[index], right[index]);
    if (difference !== 0) return difference;
  }
  if (left[4] === undefined || right[4] === undefined) return left[4] === right[4] ? 0 : left[4] === undefined ? 1 : -1;
  const leftParts = left[4].split(".");
  const rightParts = right[4].split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const l = leftParts[index];
    const r = rightParts[index];
    if (l === undefined || r === undefined) return l === undefined ? -1 : 1;
    const ln = /^\d+$/.test(l), rn = /^\d+$/.test(r);
    const difference = ln !== rn ? ln ? -1 : 1 : ln ? digits(l, r) : l < r ? -1 : l > r ? 1 : 0;
    if (difference !== 0) return difference;
  }
  return 0;
};
