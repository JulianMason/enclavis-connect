/* Schema v125: Logins. The vault Connect set up, by where its unlock secret is kept, and the logins the person set to Always allow. */
import type { MigrationStep } from "./migrations.js";

/* One row once Logins is set up. The passphrase itself is in the credential store, never here. */
export const loginVaultColumns = ["vault", "passphrase_locator", "created_at"] as const;
const loginVault = `CREATE TABLE login_vault (
  vault              TEXT PRIMARY KEY CHECK (length(vault) BETWEEN 1 AND 64),
  passphrase_locator TEXT NOT NULL CHECK (length(passphrase_locator) BETWEEN 1 AND 128),
  created_at         TEXT NOT NULL CHECK (length(created_at) <= 64)
) STRICT`;

/* One row per login set to Always allow, by its title. Ask each time is no row. */
export const loginChoicesColumns = ["title", "set_at"] as const;
const loginChoices = `CREATE TABLE login_choices (
  title  TEXT PRIMARY KEY COLLATE NOCASE CHECK (length(title) BETWEEN 1 AND 512),
  set_at TEXT NOT NULL CHECK (length(set_at) <= 64)
) STRICT`;

export const migrationV125: MigrationStep = { version: 125, statements: [loginVault, loginChoices] };
