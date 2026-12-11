/* Schema v128: which models a model delegation may use. A delegation is a harness_tokens row the owner issues to another Connect. */
import type { MigrationStep } from "./migrations.js";

export const migrationV128: MigrationStep = {
  version: 128,
  statements: ["ALTER TABLE harness_tokens ADD COLUMN models_json TEXT CHECK (models_json IS NULL OR (length(models_json) <= 16384 AND json_valid(models_json) AND json_type(models_json) = 'array'))"],
};
