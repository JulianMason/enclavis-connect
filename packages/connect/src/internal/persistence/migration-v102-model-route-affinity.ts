/* Schema v102: a conversation's model route affinity is one indexed row, found by its digest,
   instead of a scan of every attempt the attachment made. */
import type { MigrationStep } from "./migrations.js";
export const modelRouteAffinityColumns = ["affinity_digest", "connection_id", "connection_generation", "upstream_model_id", "expires_at"] as const;
export const modelRouteAffinityIndexExpectation = { name: "model_route_affinity_expiry", table: "model_route_affinity", columns: ["expires_at"], unique: false, where: undefined } as const;
export const migrationV102: MigrationStep = {
  version: 102,
  statements: [
    `CREATE TABLE model_route_affinity (
      affinity_digest TEXT PRIMARY KEY CHECK (length(affinity_digest) = 64),
      connection_id TEXT NOT NULL CHECK (length(connection_id) > 0),
      connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
      upstream_model_id TEXT NOT NULL CHECK (length(upstream_model_id) > 0),
      expires_at TEXT NOT NULL
    ) STRICT`,
    "CREATE INDEX model_route_affinity_expiry ON model_route_affinity (expires_at)",
  ],
};
