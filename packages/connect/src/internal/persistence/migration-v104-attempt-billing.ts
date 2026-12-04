/* Schema v104: how each attempt's connection was paid for, a plan or per token, kept as the
   attempt recorded it when it was admitted, so a later edit to the connection does not move
   history. An attempt written before this records nothing, and usage reads its connection now. */
import type { MigrationStep } from "./migrations.js";
import { attemptsInsertTrigger, attemptsUpdateTrigger } from "./migration-v98-invocation-attempts.js";
import { pricedAttemptsColumns, pricedAttemptsExtra } from "./migration-v103-model-prices.js";

const billed = `${pricedAttemptsExtra},
    CASE WHEN attempt.value ->> '$.billing' IN ('plan', 'pay_per_token') THEN attempt.value ->> '$.billing' END`;
export const billedAttemptsInsertTrigger = attemptsInsertTrigger(billed);
export const billedAttemptsUpdateTrigger = attemptsUpdateTrigger(billed);
export const billedAttemptsColumns = [...pricedAttemptsColumns, "billing"] as const;

export const migrationV104: MigrationStep = {
  version: 104,
  statements: [
    "DROP TRIGGER invocation_attempts_insert",
    "DROP TRIGGER invocation_attempts_update",
    "ALTER TABLE invocation_attempts ADD COLUMN billing TEXT",
    billedAttemptsInsertTrigger,
    billedAttemptsUpdateTrigger,
  ],
};
