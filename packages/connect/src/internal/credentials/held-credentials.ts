import type { CredentialStore } from "./os-credential-store.js";

/**
 * Keeps each secret the daemon has read from the keychain in memory, so a
 * model call or a tool call does not go back to the keychain for every secret
 * it uses. One keychain read costs a keychain check and a `security` run for
 * the item and for each of its chunks: about 80 ms per chunk, so over 2 s for
 * an OAuth grant. Callers that ask while a read is running share that read,
 * because parallel cold reads of one item contend and all finish late.
 *
 * Only this daemon writes these items. A put is held from its start, because
 * writing a grant's chunks takes seconds and the value is already the truth;
 * if the write fails the copy is dropped. A remove drops the copy at once, and
 * a read that comes during it waits for it. A miss is never kept, so an item
 * stored later is found on first use. Anything that can read this process's
 * memory can already ask `security` for the same items, so the copy opens
 * nothing new.
 */
export const holdCredentials = (store: CredentialStore): CredentialStore => {
  const held = new Map<string, string>();
  const reading = new Map<string, Promise<string | undefined>>();
  const changing = new Map<string, { readonly serial: number; readonly done: Promise<void> }>();
  let changes = 0;
  const change = (account: string, work: () => Promise<void>, kept?: string): Promise<void> => {
    const serial = ++changes;
    reading.delete(account);
    if (kept === undefined) held.delete(account); else held.set(account, kept);
    const done = Promise.resolve().then(work).catch((error: unknown) => {
      if (changing.get(account)?.serial === serial) held.delete(account);
      throw error;
    }).finally(() => { if (changing.get(account)?.serial === serial) changing.delete(account); });
    changing.set(account, { serial, done: done.catch(() => undefined) });
    return done;
  };
  const read: CredentialStore["read"] = (locator) => {
    const kept = held.get(locator.account);
    if (kept !== undefined) return Promise.resolve(kept);
    const pending = changing.get(locator.account);
    if (pending !== undefined) return pending.done.then(() => read(locator));
    const running = reading.get(locator.account);
    if (running !== undefined) return running;
    // A read that a put or a remove overtook asks again, so no caller gets the value being replaced.
    const started: Promise<string | undefined> = store.read(locator).then((secret) => {
      if (reading.get(locator.account) !== started) return read(locator);
      reading.delete(locator.account);
      if (secret !== undefined) held.set(locator.account, secret);
      return secret;
    }, (error: unknown) => {
      if (reading.get(locator.account) === started) reading.delete(locator.account);
      throw error;
    });
    reading.set(locator.account, started);
    return started;
  };
  return {
    read,
    put: (locator, secret) => change(locator.account, () => store.put(locator, secret), secret),
    present: (locator) => store.present(locator),
    remove: (locator) => change(locator.account, () => store.remove(locator)),
  };
};
