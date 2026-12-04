import type { MemoryBackfillChoicesV1, MemoryChangeV1 } from "../../contracts/memory-types.js";
import { isWireArray, isWireObject, isWireText, type WireObject, type WireValue } from "../agents/wire-value.js";

const choiceKeys = ["projects", "agents", "from", "to"];
const timeOf = (value: WireValue | undefined): string | null | undefined => {
  if (value === null) return null;
  if (!isWireText(value) || value.length > 64) return undefined;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};

/** The owner's backfill choices from the wire: project keys or null for notes that hold everywhere, agent ids, and an optional time range. */
export const parseBackfillChoices = (item: WireObject): MemoryBackfillChoicesV1 | undefined => {
  const { projects, agents } = item;
  const from = timeOf(item.from ?? null), to = timeOf(item.to ?? null);
  if (!isWireArray(projects) || !projects.every((project) => project === null || isWireText(project) && project.length > 0 && project.length <= 1024)) return undefined;
  if (!isWireArray(agents) || !agents.every((agentId) => isWireText(agentId) && agentId.length > 0 && agentId.length <= 256)) return undefined;
  if (from === undefined || to === undefined || from !== null && to !== null && from > to) return undefined;
  return { projects: projects as readonly (string | null)[], agents: agents as readonly string[], from, to };
};

/** One backfill step from the wire, or undefined when the input is not one. */
export const parseBackfillChange = (item: WireObject): Extract<MemoryChangeV1, { readonly op: `backfill_${string}` }> | undefined => {
  if (item.op === "backfill_scan" || item.op === "backfill_pause" || item.op === "backfill_resume" || item.op === "backfill_cancel") return Object.keys(item).length === 1 ? { op: item.op } : undefined;
  if (item.op !== "backfill_start" || !Object.keys(item).every((key) => key === "op" || choiceKeys.includes(key))) return undefined;
  const choices = parseBackfillChoices(item);
  return choices === undefined ? undefined : { op: "backfill_start", ...choices };
};

/** The backfill choices a read asks totals for, when it asks. */
export const parseBackfillQuery = (value: WireValue | undefined): MemoryBackfillChoicesV1 | null | undefined =>
  value === undefined ? null : isWireObject(value) && Object.keys(value).every((key) => choiceKeys.includes(key)) ? parseBackfillChoices(value) : undefined;
