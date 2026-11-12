import { randomBytes } from "node:crypto";

import type { CredentialLocator, CredentialStore } from "./os-credential-store.js";

export interface CredentialStoreStatus {
  readonly mode: "os-credential-store";
  readonly available: boolean;
  readonly secretMaterialRead: false;
}

/* Whether the store works is only known by using it. A probe writes and then
   deletes one throwaway item; every real write or delete after that updates the
   answer too, so a store that starts refusing shows as unavailable at once. */
const probeLocator: CredentialLocator = { kind: "api_key", account: "enclavis-connect-store-probe" };
const staleAfterMs = 10 * 60_000;
let known: { readonly available: boolean; readonly at: number } | undefined;
let probing: Promise<void> | undefined;
let watched: CredentialStore | undefined;

const note = (available: boolean): void => { known = { available, at: Date.now() }; };

const probe = (store: CredentialStore): Promise<void> => probing ??= (async () => {
  try {
    await store.put(probeLocator, randomBytes(16).toString("hex"));
    await store.remove(probeLocator);
  } catch { /* the wrapped store has already noted the failure */ }
  finally { probing = undefined; }
})();

/** Wraps the store so each write and delete says whether the store still works, and probes it once now. */
export const watchCredentialStore = (store: CredentialStore): CredentialStore => {
  const noted = async <T>(work: Promise<T>): Promise<T> => {
    try { const value = await work; note(true); return value; } catch (error) {
      // Material Connect refused to send is the caller's problem, not the store's.
      if (error instanceof Error && error.message.startsWith("the macOS credential store")) note(false);
      throw error;
    }
  };
  watched = {
    put: (locator, secret) => noted(store.put(locator, secret)),
    read: (locator) => store.read(locator),
    present: (locator) => store.present(locator),
    remove: (locator) => noted(store.remove(locator)),
  };
  void probe(watched);
  return watched;
};

/** The last thing the store did, probed again when that is old. Unknown until the first probe ends. */
export const inspectCredentialStore = (): CredentialStoreStatus => {
  if (watched !== undefined && (known === undefined || Date.now() - known.at > staleAfterMs)) void probe(watched);
  return { mode: "os-credential-store", available: known?.available ?? false, secretMaterialRead: false };
};
