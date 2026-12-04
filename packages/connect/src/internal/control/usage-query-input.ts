import type { UsageDimensionV1, UsageQueryV1, UsageSeriesQueryV1 } from "../../contracts/usage-types.js";
import { isWireArray, isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import { usageCallsMaximum, usageDimensions, usageSeriesBoundaries, usageWindow } from "../projection/usage-query.js";

const keysPerFilter = 50;
const longestKey = 256;
const isDimension = (value: string): value is UsageDimensionV1 => (usageDimensions as readonly string[]).includes(value);

/** Reads one usage query from the wire: a window of at most 366 days, a known
 *  dimension, bounded filters, a bounded number of recent calls and an
 *  optional series cut at ascending boundaries. */
export const parseUsageQuery = (input: unknown): UsageQueryV1 | undefined => {
  const item = parseWireValue(input);
  if (!isWireObject(item) || !Object.keys(item).every((key) => ["from", "to", "groupBy", "filters", "calls", "failed", "series"].includes(key))) return undefined;
  if (!isWireText(item.from) || !isWireText(item.to) || !isWireText(item.groupBy) || !isDimension(item.groupBy)) return undefined;
  const window = usageWindow(item.from, item.to);
  if (window === undefined) return undefined;
  if (item.failed !== undefined && typeof item.failed !== "boolean") return undefined;
  if (item.calls !== undefined && !(Number.isSafeInteger(item.calls) && Number(item.calls) >= 1 && Number(item.calls) <= usageCallsMaximum)) return undefined;
  let series: UsageSeriesQueryV1 | undefined;
  if (item.series !== undefined) {
    if (!isWireObject(item.series) || !Object.keys(item.series).every((key) => key === "boundaries" || key === "splitBy")) return undefined;
    const { boundaries, splitBy } = item.series;
    if (!isWireArray(boundaries) || !boundaries.every(isWireText) || (splitBy !== undefined && splitBy !== "model" && splitBy !== "harness")) return undefined;
    const cut = usageSeriesBoundaries(window, { boundaries: boundaries as readonly string[] });
    if (cut === undefined) return undefined;
    series = { boundaries: cut, ...(splitBy === undefined ? {} : { splitBy }) };
  }
  const filters: Partial<Record<UsageDimensionV1, readonly string[]>> = {};
  if (item.filters !== undefined) {
    if (!isWireObject(item.filters)) return undefined;
    for (const [dimension, keys] of Object.entries(item.filters)) {
      if (!isDimension(dimension) || !isWireArray(keys) || keys.length === 0 || keys.length > keysPerFilter || !keys.every((key) => isWireText(key) && key.length <= longestKey)) return undefined;
      filters[dimension] = keys as readonly string[];
    }
  }
  return { from: window.from, to: window.to, groupBy: item.groupBy, ...(Object.keys(filters).length === 0 ? {} : { filters }), ...(item.calls === undefined ? {} : { calls: Number(item.calls) }), ...(item.failed === true ? { failed: true } : {}), ...(series === undefined ? {} : { series }) };
};
