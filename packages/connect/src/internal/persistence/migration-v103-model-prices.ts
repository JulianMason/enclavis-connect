/* Schema v103: the prices Connect estimates a call's cost from, one row per provider and model,
   and each attempt's estimate kept with the price revision it came from, so history does not
   move when prices change. The attempt rows gain their columns at the end, so the triggers that
   write them are made again with the new figures appended. */
import type { MigrationStep } from "./migrations.js";
import { attemptNumber, attemptsInsertTrigger, attemptsUpdateTrigger, invocationAttemptsColumns } from "./migration-v98-invocation-attempts.js";

const signed = (path: string): string => `CASE WHEN json_type(attempt.value, '${path}') IN ('integer', 'real') THEN attempt.value ->> '${path}' END`;
const text = (path: string): string => `CASE WHEN json_type(attempt.value, '${path}') = 'text' THEN attempt.value ->> '${path}' END`;
export const pricedAttemptsExtra = `,
    ${attemptNumber("$.usage.cacheWriteLongTokens")}, ${attemptNumber("$.price.estimatedCostUsd")}, ${signed("$.price.cacheSavingsUsd")}, ${text("$.price.source")}, ${text("$.price.revision")}`;
export const pricedAttemptsInsertTrigger = attemptsInsertTrigger(pricedAttemptsExtra);
export const pricedAttemptsUpdateTrigger = attemptsUpdateTrigger(pricedAttemptsExtra);
export const pricedAttemptsColumns = [...invocationAttemptsColumns, "cache_write_long_tokens", "estimated_cost_usd", "cache_savings_usd", "price_source", "price_revision"] as const;
export const modelPricesColumns = ["provider_key", "model_id", "input_per_million", "output_per_million", "cache_read_per_million", "cache_write_per_million", "reasoning_per_million", "tiers_json", "fetched_at", "revision"] as const;

export const migrationV103: MigrationStep = {
  version: 103,
  statements: [
    `CREATE TABLE model_prices (
      provider_key TEXT NOT NULL CHECK (length(provider_key) BETWEEN 1 AND 64),
      model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 256),
      input_per_million REAL NOT NULL CHECK (input_per_million >= 0),
      output_per_million REAL NOT NULL CHECK (output_per_million >= 0),
      cache_read_per_million REAL CHECK (cache_read_per_million >= 0),
      cache_write_per_million REAL CHECK (cache_write_per_million >= 0),
      reasoning_per_million REAL CHECK (reasoning_per_million >= 0),
      tiers_json TEXT NOT NULL CHECK (json_valid(tiers_json)),
      fetched_at TEXT NOT NULL,
      revision TEXT NOT NULL CHECK (length(revision) BETWEEN 1 AND 256),
      PRIMARY KEY (provider_key, model_id)
    ) STRICT`,
    "DROP TRIGGER invocation_attempts_insert",
    "DROP TRIGGER invocation_attempts_update",
    "ALTER TABLE invocation_attempts ADD COLUMN cache_write_long_tokens ANY",
    "ALTER TABLE invocation_attempts ADD COLUMN estimated_cost_usd ANY",
    "ALTER TABLE invocation_attempts ADD COLUMN cache_savings_usd ANY",
    "ALTER TABLE invocation_attempts ADD COLUMN price_source TEXT",
    "ALTER TABLE invocation_attempts ADD COLUMN price_revision TEXT",
    pricedAttemptsInsertTrigger,
    pricedAttemptsUpdateTrigger,
  ],
};
