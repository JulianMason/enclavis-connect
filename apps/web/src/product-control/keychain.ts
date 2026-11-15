import type { CredentialStoreReasonV1 } from "../../../../packages/connect/src/contracts/types";

/** What the owner is told when Connect cannot use the keychain: what, what to do, and a code to quote. */
export interface KeychainSaid { readonly what: string; readonly todo: string; readonly code: string; readonly blocks: boolean }

/* A missing or locked keychain blocks every change that saves a sign in,
   because Connect will not ask macOS for it while it would show a dialog. A
   refused save does not block: trying again is how the owner finds out. */
const SAID: Record<CredentialStoreReasonV1, KeychainSaid> = {
  keychain_missing: { what: "Connect cannot save or read sign ins, because this Mac user has no default keychain.", todo: "Open Keychain Access and make a keychain the default. Then restart Connect.", code: "CONNECT-KEYCHAIN-MISSING", blocks: true },
  keychain_locked: { what: "Connect cannot save or read sign ins, because your keychain is locked.", todo: "Unlock it in Keychain Access. Then restart Connect so it reads your sign ins again.", code: "CONNECT-KEYCHAIN-LOCKED", blocks: true },
  keychain_unchecked: { what: "Connect could not check your keychain, so it does not use it.", todo: "Restart Connect. If this stays, open the log.", code: "CONNECT-KEYCHAIN-CHECK", blocks: true },
  store_refused: { what: "Your keychain refused the last save from Connect.", todo: "Check that your keychain is unlocked in Keychain Access. Then try again.", code: "CONNECT-KEYCHAIN-REFUSED", blocks: false },
};

export const keychainSaid = (store: { readonly status: "ready" | "unavailable"; readonly reason?: CredentialStoreReasonV1 } | undefined): KeychainSaid | undefined =>
  store?.status === "unavailable" && store.reason !== undefined ? SAID[store.reason] : undefined;
