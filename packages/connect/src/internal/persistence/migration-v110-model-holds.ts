/* Schema v110: a provider that limits one model holds that model on the connection, not the
   whole connection. One row per connection generation and upstream model, read with the
   connection's own hold. */
import type { MigrationStep } from "./migrations.js";
export const modelHoldsColumns = ["connection_id", "connection_generation", "upstream_model_id", "reason", "until"] as const;
export const migrationV110: MigrationStep = {
  version: 110,
  statements: [
    `CREATE TABLE model_holds (
      connection_id TEXT NOT NULL CHECK (length(connection_id) > 0),
      connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
      upstream_model_id TEXT NOT NULL CHECK (length(upstream_model_id) > 0),
      reason TEXT NOT NULL CHECK (reason IN ('quota_exhausted', 'cooldown', 'provider_unavailable')),
      until TEXT NOT NULL,
      PRIMARY KEY (connection_id, connection_generation, upstream_model_id)
    ) STRICT`,
  ],
};
