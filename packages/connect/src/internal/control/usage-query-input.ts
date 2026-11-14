import type { UsageDimensionV1, UsageQueryV1 } from "../../contracts/usage-types.js";
import { isWireArray, isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import { usageCallsMaximum, usageDimensions } from "../projection/usage-query.js";

const longestRange = 366 * 86_400_000;
const keysPerFilter = 50;
const longestKey = 256;
const isDimension = (value: string): value is UsageDimensionV1 => (usageDimensions as readonly string[]).includes(value);

/** Reads one usage query from the wire: a window of at most 366 days, a known
 *  dimension, bounded filters and a bounded number of recent calls. */
export const parseUsageQuery = (input: unknown): UsageQueryV1 | undefined => {
  const item = parseWireValue(input);
  if (!isWireObject(item) || !Object.keys(item).every((key) => ["from", "to", "groupBy", "filters", "calls"].includes(key))) return undefined;
  if (!isWireText(item.from) || !isWireText(item.to) || !isWireText(item.groupBy) || !isDimension(item.groupBy)) return undefined;
  const from = Date.parse(item.from); const to = Date.parse(item.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > longestRange) return undefined;
  if (item.calls !== undefined && !(Number.isSafeInteger(item.calls) && Number(item.calls) >= 1 && Number(item.calls) <= usageCallsMaximum)) return undefined;
  const filters: Partial<Record<UsageDimensionV1, readonly string[]>> = {};
  if (item.filters !== undefined) {
    if (!isWireObject(item.filters)) return undefined;
    for (const [dimension, keys] of Object.entries(item.filters)) {
      if (!isDimension(dimension) || !isWireArray(keys) || keys.length === 0 || keys.length > keysPerFilter || !keys.every((key) => isWireText(key) && key.length <= longestKey)) return undefined;
      filters[dimension] = keys as readonly string[];
    }
  }
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), groupBy: item.groupBy, ...(Object.keys(filters).length === 0 ? {} : { filters }), ...(item.calls === undefined ? {} : { calls: Number(item.calls) }) };
};
