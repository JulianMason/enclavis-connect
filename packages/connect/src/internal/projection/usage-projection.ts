import type { DatabaseSync } from "node:sqlite";
import type { UsageReportV1, UsageSnapshotV1 } from "../../contracts/usage-types.js";
import { readProviderLimits } from "../persistence/provider-limit-store.js";
import { projectToolCallLog } from "./tool-call-log.js";
import { queryUsage, usageAvailableFrom, usageLedgerMalformed, type UsageContext } from "./usage-query.js";

const day = 86_400_000;

/** Today, the last seven days and the last thirty, each grouped by harness and counted in SQLite from the invocation ledger.
 *  Each window runs to the end of today, so it reads the same all day and a page can tell new calls by its totals. */
export const projectInvocationUsage = (database: DatabaseSync, context: UsageContext, now = new Date()): UsageSnapshotV1 => {
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setDate(end.getDate() + 1);
  const window = (from: Date): UsageReportV1 => queryUsage(database, context, { from: from.toISOString(), to: end.toISOString(), groupBy: "harness" });
  const malformed = usageLedgerMalformed(database);
  const availableFrom = usageAvailableFrom(database);
  return {
    schema: "UsageSnapshotV1", status: malformed ? "degraded" : availableFrom === undefined ? "empty" : "ready", ...(availableFrom === undefined ? {} : { availableFrom }),
    windows: { today: window(start), days7: window(new Date(start.getTime() - 6 * day)), days30: window(new Date(start.getTime() - 29 * day)) },
    providerLimits: readProviderLimits(database), toolCalls: projectToolCallLog(database, context.agents, context.connections).entries, ...(malformed ? { degradation: "malformed_invocation_ledger" } : {}),
  };
};
