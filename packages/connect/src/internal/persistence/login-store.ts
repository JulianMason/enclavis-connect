import type { DatabaseSync } from "node:sqlite";

/** The vault Connect set up, with where its passphrase is kept, or nothing before Create. */
export const loginVault = (db: DatabaseSync): { readonly vault: string; readonly passphraseLocator: string } | undefined => {
  const row = db.prepare("SELECT vault, passphrase_locator FROM login_vault ORDER BY created_at LIMIT 1").get() as { vault: string; passphrase_locator: string } | undefined;
  return row === undefined ? undefined : { vault: row.vault, passphraseLocator: row.passphrase_locator };
};

export const recordLoginVault = (db: DatabaseSync, vault: string, passphraseLocator: string, at: string): void => {
  db.prepare("INSERT INTO login_vault (vault, passphrase_locator, created_at) VALUES (?, ?, ?) ON CONFLICT (vault) DO UPDATE SET passphrase_locator = excluded.passphrase_locator").run(vault, passphraseLocator, at);
};

/** Titles of the logins set to Always allow. */
export const alwaysAllowedLogins = (db: DatabaseSync): readonly string[] =>
  (db.prepare("SELECT title FROM login_choices ORDER BY title").all() as { title: string }[]).map((row) => row.title);

export const loginAlwaysAllowed = (db: DatabaseSync, title: string): boolean =>
  db.prepare("SELECT 1 AS hit FROM login_choices WHERE title = ?").get(title) !== undefined;

/** Always allow writes a row; Ask each time removes it, so the next use asks again. */
export const setLoginChoice = (db: DatabaseSync, title: string, always: boolean, at: string): void => {
  if (always) db.prepare("INSERT INTO login_choices (title, set_at) VALUES (?, ?) ON CONFLICT (title) DO UPDATE SET set_at = excluded.set_at").run(title, at);
  else db.prepare("DELETE FROM login_choices WHERE title = ?").run(title);
};
