import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CredentialStore } from "./os-credential-store.js";

/**
 * The credential store where there is no Mac keychain: a Linux server, or a Mac the owner runs
 * headless. Each secret is sealed with AES-256-GCM under one key kept in its own file, and the
 * sealed values live in one more file. Both files belong to the owner and nobody else may read
 * them: Connect refuses either one when its group or other bits are set or another user owns it.
 * The locator is the sealed value's associated data, so a value moved to another locator does not open.
 */
const fail = (reason: string): never => { throw new Error(`the file credential store ${reason}`); };

const ownerOnly = (path: string): void => {
  const stat = statSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) fail(`refused ${path} because someone other than its owner can read or change it`);
};

export const createFileCredentialStore = (folder: string): CredentialStore => {
  const keyPath = join(folder, "credential-key");
  const sealedPath = join(folder, "credentials.sealed");
  const key = (): Buffer => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    try { writeFileSync(keyPath, randomBytes(32), { flag: "wx", mode: 0o600 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    ownerOnly(keyPath);
    const bytes = readFileSync(keyPath);
    return bytes.length === 32 ? bytes : fail("found a key file of the wrong length");
  };
  const load = (): Record<string, string> => {
    if (!existsSync(sealedPath)) return {};
    ownerOnly(sealedPath);
    try { return JSON.parse(readFileSync(sealedPath, "utf8")) as Record<string, string>; } catch { return fail("could not read its sealed file"); }
  };
  // Synchronous from read to rename, so two writes never interleave; the rename makes each write whole or absent.
  const save = (entries: Record<string, string>): void => {
    const next = `${sealedPath}.${randomBytes(6).toString("hex")}`;
    writeFileSync(next, JSON.stringify(entries), { flag: "wx", mode: 0o600 });
    renameSync(next, sealedPath);
  };
  const seal = (account: string, secret: string): string => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(), iv).setAAD(Buffer.from(account));
    const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
  };
  const open = (account: string, sealed: string): string => {
    const bytes = Buffer.from(sealed, "base64");
    const opener = key();
    try {
      const decipher = createDecipheriv("aes-256-gcm", opener, bytes.subarray(0, 12)).setAAD(Buffer.from(account));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    } catch { return fail("returned corrupt credential material"); }
  };
  return {
    put: async (locator, secret) => {
      if (secret.length === 0) throw new Error("refusing to store empty credential material");
      if (secret.includes("\n") || secret.includes("\r")) throw new Error("refusing to store credential material containing a line break");
      const entries = load();
      entries[locator.account] = seal(locator.account, secret);
      save(entries);
    },
    read: async (locator) => { const sealed = load()[locator.account]; return sealed === undefined ? undefined : open(locator.account, sealed); },
    present: async (locator) => Object.hasOwn(load(), locator.account),
    remove: async (locator) => { const entries = load(); if (!Object.hasOwn(entries, locator.account)) return; delete entries[locator.account]; save(entries); },
  };
};
