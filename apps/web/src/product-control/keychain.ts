import type { CredentialStoreReasonV1 } from "../../../../packages/connect/src/contracts/types";

/** What the owner is told when Connect cannot use the keychain: what, what to do, and a code to quote. */
export interface KeychainSaid { readonly what: string; readonly todo: string; readonly code: string; readonly blocks: boolean }

/* A missing or locked keychain blocks every change that saves a sign in,
   because Connect will not ask macOS for it while it would show a dialog. A
   refused save does not block: trying again is how the owner finds out.
   Connect looks at a blocked keychain again each time it is asked, so the fix
   is always to put it right and try again, never to restart. */
const SAID: Record<CredentialStoreReasonV1, KeychainSaid> = {
  keychain_missing: { what: "Connect cannot save or read sign ins, because this Mac user has no default keychain.", todo: "Open Keychain Access and make a keychain the default. Then try again.", code: "CONNECT_KEYCHAIN_MISSING", blocks: true },
  keychain_locked: { what: "Connect cannot save or read sign ins, because your keychain is locked.", todo: "Unlock it in Keychain Access. Then try again.", code: "CONNECT_KEYCHAIN_LOCKED", blocks: true },
  keychain_unchecked: { what: "Connect could not check your keychain, so it does not use it.", todo: "Try again. If this stays, open the log.", code: "CONNECT_KEYCHAIN_CHECK", blocks: true },
  store_refused: { what: "Your keychain refused the last save from Connect.", todo: "Check that your keychain is unlocked in Keychain Access. Then try again.", code: "CONNECT_KEYCHAIN_REFUSED", blocks: false },
};

export const keychainSaid = (store: { readonly status: "ready" | "unavailable"; readonly reason?: CredentialStoreReasonV1 } | undefined): KeychainSaid | undefined =>
  store?.status === "unavailable" && store.reason !== undefined ? SAID[store.reason] : undefined;
