/* Schema v116: reach without Enclavis and shared sets. Paired devices, the one reach key, and the sets a person imported. */
import type { MigrationStep } from "./migrations.js";

/*
 * A device the owner paired: the name the owner gave it and its own static public key.
 * Removing it keeps the row, so history still names the device, and refuses its key at once.
 */
export const pairedDevicesTable = `CREATE TABLE paired_devices (
  device_id   TEXT PRIMARY KEY CHECK (length(device_id) BETWEEN 8 AND 64),
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  public_key  TEXT NOT NULL UNIQUE CHECK (length(public_key) = 43),
  paired_at   TEXT NOT NULL CHECK (length(paired_at) <= 64),
  removed_at  TEXT CHECK (removed_at IS NULL OR length(removed_at) <= 64)
) STRICT`;
export const pairedDevicesColumns = ["device_id", "name", "public_key", "paired_at", "removed_at"] as const;

/*
 * The keychain locator of the one reach key, and the relay this Mac listens on.
 * The link key, the relay listen key and the shared set owner key all derive from that key.
 */
export const reachIdentityTable = `CREATE TABLE reach_identity (
  identity_id INTEGER PRIMARY KEY CHECK (identity_id = 1),
  key_locator TEXT NOT NULL CHECK (length(key_locator) = 64),
  relay_url   TEXT CHECK (relay_url IS NULL OR length(relay_url) BETWEEN 8 AND 2048),
  created_at  TEXT NOT NULL CHECK (length(created_at) <= 64)
) STRICT`;
export const reachIdentityColumns = ["identity_id", "key_locator", "relay_url", "created_at"] as const;

/* The last signed bundle a person imported for each set, so an update shows its difference and must come from the same owner key. */
export const importedSetsTable = `CREATE TABLE imported_sets (
  set_id      TEXT PRIMARY KEY CHECK (length(set_id) BETWEEN 1 AND 64),
  owner_key   TEXT NOT NULL CHECK (length(owner_key) = 43),
  revision    INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  bundle_json TEXT NOT NULL CHECK (length(bundle_json) BETWEEN 2 AND 1048576),
  imported_at TEXT NOT NULL CHECK (length(imported_at) <= 64)
) STRICT`;
export const importedSetsColumns = ["set_id", "owner_key", "revision", "bundle_json", "imported_at"] as const;

export const migrationV116: MigrationStep = { version: 116, statements: [pairedDevicesTable, reachIdentityTable, importedSetsTable] };
