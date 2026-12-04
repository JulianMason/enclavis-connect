/* Schema v100: the event tick finds due deliveries through an index of those still waiting,
   so one that waits a long time on a paused address no longer makes it read every delivered row. */
import type { MigrationStep } from "./migrations.js";
export const eventDeliveryIndexExpectation = { name: "event_deliveries_due", table: "event_deliveries", columns: ["next_try_at"], unique: false, where: "status = 'waiting'" } as const;
export const migrationV100: MigrationStep = { version: 100, statements: ["CREATE INDEX event_deliveries_due ON event_deliveries (next_try_at) WHERE status = 'waiting'"] };
