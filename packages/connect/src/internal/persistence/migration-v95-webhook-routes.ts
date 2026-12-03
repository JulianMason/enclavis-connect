/* Schema v95: webhook triggers reachable from the internet through Enclavis, and each call Enclavis forwarded. */
import type { MigrationStep } from "./migrations.js";

/*
 * One trigger's public route: the id and address Enclavis gave it, and which
 * provider signs its calls. The secret stays in the Keychain. The setup columns
 * hold the hook Connect registered at the provider, when it did, and when it
 * tries again after the provider lost it. Enclavis delivers a route's calls only
 * to the sign in that made it, so after a new sign in each route is marked
 * remake and made again.
 */
export const webhookRoutesTable = `CREATE TABLE webhook_routes (
  schedule_id      TEXT PRIMARY KEY CHECK (length(schedule_id) BETWEEN 1 AND 64),
  route_id         TEXT NOT NULL UNIQUE CHECK (length(route_id) BETWEEN 1 AND 128),
  public_url       TEXT NOT NULL CHECK (length(public_url) BETWEEN 1 AND 2048),
  provider         TEXT NOT NULL CHECK (provider IN ('generic', 'github', 'linear', 'stripe', 'slack', 'google')),
  created_at       TEXT NOT NULL CHECK (length(created_at) <= 64),
  setup_connection TEXT CHECK (setup_connection IS NULL OR length(setup_connection) BETWEEN 1 AND 128),
  setup_target     TEXT CHECK (setup_target IS NULL OR length(setup_target) BETWEEN 1 AND 256),
  setup_hook       TEXT CHECK (setup_hook IS NULL OR length(setup_hook) BETWEEN 1 AND 256),
  setup_state      TEXT CHECK (setup_state IS NULL OR setup_state IN ('registered', 'retrying', 'failed')),
  setup_said       TEXT CHECK (setup_said IS NULL OR length(setup_said) <= 600),
  setup_tries      INTEGER NOT NULL DEFAULT 0 CHECK (setup_tries >= 0),
  setup_next_at    TEXT CHECK (setup_next_at IS NULL OR length(setup_next_at) <= 64),
  remake           INTEGER NOT NULL DEFAULT 0 CHECK (remake IN (0, 1))
) STRICT`;

/* Each call Enclavis forwarded and how Connect answered. A call sent again gets the same answer; Activity reads these rows. */
export const webhookDeliveriesTable = `CREATE TABLE webhook_deliveries (
  delivery_id TEXT PRIMARY KEY CHECK (length(delivery_id) BETWEEN 1 AND 128),
  route_id    TEXT NOT NULL CHECK (length(route_id) BETWEEN 1 AND 128),
  schedule_id TEXT CHECK (schedule_id IS NULL OR length(schedule_id) BETWEEN 1 AND 64),
  status      TEXT NOT NULL CHECK (status IN ('accepted', 'refused')),
  code        TEXT CHECK (code IS NULL OR code IN ('bad_digest', 'unknown_route', 'bad_signature', 'replayed', 'too_large', 'queue_full', 'off')),
  at          TEXT NOT NULL CHECK (length(at) <= 64),
  CHECK ((status = 'accepted') = (code IS NULL))
) STRICT`;

export const webhookRoutesColumns = ["schedule_id", "route_id", "public_url", "provider", "created_at", "setup_connection", "setup_target", "setup_hook", "setup_state", "setup_said", "setup_tries", "setup_next_at", "remake"] as const;
export const webhookDeliveriesColumns = ["delivery_id", "route_id", "schedule_id", "status", "code", "at"] as const;

export const migrationV95: MigrationStep = { version: 95, statements: [webhookRoutesTable, webhookDeliveriesTable] };
