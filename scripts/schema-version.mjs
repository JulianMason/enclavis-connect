import { readdirSync } from "node:fs";

/**
 * The highest owner-database schema version this build understands.
 *
 * Scripts cannot import the TypeScript migration chain, so this reads the
 * highest version named by a `migration-vNN-*.ts` or `migration-vNN-vMM-*.ts`
 * file. `tests/conformance/composition.test.ts` asserts it equals
 * `latestSchemaVersion` in the chain, so the two cannot drift apart in silence.
 */
export const LATEST_SCHEMA_VERSION = Math.max(...readdirSync(new URL("../packages/connect/src/internal/persistence/", import.meta.url))
  .map((name) => /^migration-v(\d+)(?:-v(\d+))?-/.exec(name))
  .filter((match) => match !== null)
  .map((match) => Number(match[2] ?? match[1])));
