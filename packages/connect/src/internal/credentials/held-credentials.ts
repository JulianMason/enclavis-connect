import type { CredentialStore } from "./os-credential-store.js";

/**
 * Keeps each secret the daemon has read from the keychain in memory, so a
 * model call or a tool call does not go back to the keychain for every secret
 * it uses. One keychain read costs a keychain check and a `security` run for
 * the item and for each of its chunks: about 120 ms for a short secret.
 *
 * Only this daemon writes these items, and a put or a remove through this
 * store drops the copy first, so the next read goes to the keychain. A miss is
 * never kept, so an item stored later is found on first use. Anything that can
 * read this process's memory can already ask `security` for the same items,
 * so the copy opens nothing new.
 */
export const holdCredentials = (store: CredentialStore): CredentialStore => {
  const held = new Map<string, string>();
  // A read that overlaps a put or a remove keeps nothing, because what it read may be the value being replaced.
  let changes = 0;
  const change = async (account: string, work: () => Promise<void>): Promise<void> => {
    changes += 1;
    held.delete(account);
    try { await work(); } finally { changes += 1; held.delete(account); }
  };
  return {
    read: async (locator) => {
      const kept = held.get(locator.account);
      if (kept !== undefined) return kept;
      const before = changes;
      const secret = await store.read(locator);
      if (secret !== undefined && changes === before) held.set(locator.account, secret);
      return secret;
    },
    put: (locator, secret) => change(locator.account, () => store.put(locator, secret)),
    present: (locator) => store.present(locator),
    remove: (locator) => change(locator.account, () => store.remove(locator)),
  };
};
