import type { DatabaseSync } from "node:sqlite";

/** The vault Connect set up, with where its passphrase is kept, or nothing before Create. */
export const loginVault = (db: DatabaseSync): { readonly vault: string; readonly passphraseLocator: string } | undefined => {
  const row = db.prepare("SELECT vault, passphrase_locator FROM login_vault ORDER BY created_at LIMIT 1").get() as { vault: string; passphrase_locator: string } | undefined;
  return row === undefined ? undefined : { vault: row.vault, passphraseLocator: row.passphrase_locator };
};

export const recordLoginVault = (db: DatabaseSync, vault: string, passphraseLocator: string, at: string): void => {
  db.prepare("INSERT INTO login_vault (vault, passphrase_locator, created_at) VALUES (?, ?, ?) ON CONFLICT (vault) DO UPDATE SET passphrase_locator = excluded.passphrase_locator").run(vault, passphraseLocator, at);
};

/**
 * A login set to Always allow, by its vault and item, with the title and site
 * it had then. A grant holds only while the item keeps both, so a login that
 * was renamed, pointed at another site or replaced asks again.
 */
export interface LoginGrant { readonly vaultId: string; readonly itemId: string; readonly title: string; readonly site: string }

export const loginGrants = (db: DatabaseSync): readonly LoginGrant[] =>
  (db.prepare("SELECT vault_id, item_id, title, site FROM login_grants ORDER BY title").all() as { vault_id: string; item_id: string; title: string; site: string }[]).map((row) => ({ vaultId: row.vault_id, itemId: row.item_id, title: row.title, site: row.site }));

export const loginGranted = (db: DatabaseSync, grant: LoginGrant): boolean =>
  db.prepare("SELECT 1 AS hit FROM login_grants WHERE vault_id = ? AND item_id = ? AND title = ? AND site = ?").get(grant.vaultId, grant.itemId, grant.title, grant.site) !== undefined;

/** Always allow writes the grant. */
export const grantLogin = (db: DatabaseSync, grant: LoginGrant, at: string): void => {
  db.prepare("INSERT INTO login_grants (vault_id, item_id, title, site, set_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (vault_id, item_id) DO UPDATE SET title = excluded.title, site = excluded.site, set_at = excluded.set_at").run(grant.vaultId, grant.itemId, grant.title, grant.site, at);
};

/** Ask each time removes the grant, so the next use asks again. It needs no unlocked vault. */
export const forgetLogin = (db: DatabaseSync, itemId: string): void => {
  db.prepare("DELETE FROM login_grants WHERE item_id = ?").run(itemId);
};
