import { createHmac, randomBytes } from "node:crypto";

import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { isManagedLogins } from "./deadbolt-run.js";
import { SAVE_LOGIN, USE_LOGIN } from "./login-gate.js";

/*
 * A call that uses or saves a login carries the password or names the login,
 * and Connect keeps a digest of each call's input to know a retry. A plain
 * digest of a weak password can be guessed offline from the database. A call
 * to Logins is digested with a key that only this install holds, kept in the
 * keychain beside Logins' own passphrase, never in the database.
 */
const locator = credentialLocator("login-input-digest", "login_digest_key", 0);
const held = new WeakMap<CredentialStore, Promise<Buffer>>();

const keyOf = (store: CredentialStore): Promise<Buffer> => {
  const known = held.get(store);
  if (known !== undefined) return known;
  const loading = (async () => {
    const kept = await store.read(locator);
    if (kept !== undefined && /^[0-9a-f]{64}$/.test(kept)) return Buffer.from(kept, "hex");
    const made = randomBytes(32).toString("hex");
    await store.put(locator, made);
    return Buffer.from(made, "hex");
  })();
  // A keychain that could not answer is asked again on the next call.
  loading.catch(() => held.delete(store));
  held.set(store, loading);
  return loading;
};

export const isLoginCall = (source: string | undefined, operationKey: string | undefined): boolean =>
  source !== undefined && isManagedLogins(source) && (operationKey === SAVE_LOGIN || operationKey === USE_LOGIN);

/** The same input gives the same digest on this install, so a retry is still known. */
export const loginInputDigest = async (store: CredentialStore, canonicalInput: string): Promise<string> =>
  createHmac("sha256", await keyOf(store)).update(canonicalInput).digest("hex");
