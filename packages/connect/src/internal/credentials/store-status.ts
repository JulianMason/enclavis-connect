import type { CredentialStoreReasonV1 } from "../../contracts/types.js";
import { checkKeychain, currentKeychain, KeychainUnavailableError } from "./keychain-state.js";
import type { CredentialStore } from "./os-credential-store.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

export interface CredentialStoreStatus {
  readonly mode: "os-credential-store";
  readonly available: boolean;
  readonly reason?: CredentialStoreReasonV1;
  readonly secretMaterialRead: false;
}

/* The store's state comes from two facts, and finding either out writes
   nothing: the default keychain's state, read with dialogs switched off, and
   how the last real credential read or write went. A keychain Connect did not
   touch because it was missing or locked is not a refusal; the state says it. */
let refused = false;

const reasons = { missing: "keychain_missing", locked: "keychain_locked", unchecked: "keychain_unchecked" } as const;

/** Wraps the store so each real read and write says whether the store still works, and checks the keychain once now. */
export const watchCredentialStore = (store: CredentialStore): CredentialStore => {
  const noted = async <T>(work: Promise<T>, failures = true): Promise<T> => {
    try { const value = await work; refused = false; return value; } catch (error) {
      // Material Connect refused to send is the caller's problem, not the store's.
      if (failures && error instanceof Error && /^the (macOS|file) credential store/.test(error.message) && !(error instanceof KeychainUnavailableError)) refused = true;
      throw error;
    }
  };
  if (!connectEnvironment.noMacDesktop()) void checkKeychain();
  return {
    put: (locator, secret) => noted(store.put(locator, secret)),
    // A read error names one item's material, not the store.
    read: (locator) => noted(store.read(locator), false),
    present: (locator) => noted(store.present(locator)),
    remove: (locator) => noted(store.remove(locator)),
  };
};

/** The keychain's state, then the last real read or write. */
export const inspectCredentialStore = async (): Promise<CredentialStoreStatus> => {
  const state = connectEnvironment.noMacDesktop() ? "ready" : await currentKeychain();
  const reason = state !== "ready" ? reasons[state] : refused ? "store_refused" : undefined;
  const available = state === "ready" && !refused;
  return { mode: "os-credential-store", available, ...(reason === undefined ? {} : { reason }), secretMaterialRead: false };
};
