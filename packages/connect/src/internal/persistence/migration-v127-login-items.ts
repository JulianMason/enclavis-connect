/* Schema v127: what Connect last saw in Logins, so a use is checked before the ask while the vault stays locked. */
import type { MigrationStep } from "./migrations.js";

/* One row per saved login: its vault, item, title and the site saved with it. Never a password or any other secret. */
export const loginItemsColumns = ["vault_id", "item_id", "title", "site"] as const;
const loginItems = `CREATE TABLE login_items (
  vault_id TEXT NOT NULL CHECK (length(vault_id) = 64 AND vault_id NOT GLOB '*[^0-9a-f]*'),
  item_id  TEXT NOT NULL CHECK (length(item_id) = 32 AND item_id NOT GLOB '*[^0-9a-f]*'),
  title    TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 512),
  site     TEXT CHECK (site IS NULL OR length(site) BETWEEN 1 AND 512),
  PRIMARY KEY (vault_id, item_id)
) STRICT`;

export const migrationV127: MigrationStep = { version: 127, statements: [loginItems] };
