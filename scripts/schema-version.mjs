/**
 * The highest owner-database schema version this build understands.
 *
 * Scripts run against shipped artifacts, so they cannot import the TypeScript
 * migration chain. `tests/conformance/composition.test.ts` asserts this constant
 * equals `latestSchemaVersion` in the chain, so the two cannot drift apart in
 * silence.
 */
export const LATEST_SCHEMA_VERSION = 95;
