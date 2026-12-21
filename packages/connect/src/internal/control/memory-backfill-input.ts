import { isAbsolute } from "node:path";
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

export const parseSessionChange = (item: WireObject): Extract<MemoryChangeV1, { op: "sessions" | "import" | `shared_${string}` }> | undefined => {
  const { op, project, folder, conversationId, agent, session, after, enabled, from, to } = item;
  if (!isWireText(project) || !project.trim() || project.length > 1024 || project.includes("\0")) return undefined;
  const exact = (...keys: string[]) => Object.keys(item).every((key) => key === "op" || key === "project" || keys.includes(key));
  if (op === "sessions" && exact("enabled") && typeof enabled === "boolean") return { op, project, enabled };
  const validSession = isWireText(session) && /^[\w.:-]{1,128}$/.test(session);
  if (op === "import" && exact("from", "session", "to") && validSession && (from === "claude-code" || from === "codex" || from === "opencode") && (to === "claude-code" || to === "codex" || to === "opencode" || to === "pi")) return { op, from, session, to, project };
  if (!isWireText(folder) || !isAbsolute(folder) || folder.length > 4096 || folder.includes("\0")) return undefined;
  if (conversationId !== undefined && (!isWireText(conversationId) || !/^[a-f0-9]{32}$/.test(conversationId))) return undefined;
  if (op === "shared_link" && exact("folder", "conversationId", "agent", "session") && validSession && isWireText(agent) && ["claude-code", "codex", "opencode"].includes(agent)) return { op, project, folder, agent, session, ...(conversationId ? { conversationId } : {}) };
  if (!conversationId) return undefined;
  if (op === "shared_read" && exact("folder", "conversationId", "after", "member") && typeof after === "number" && Number.isSafeInteger(after) && after >= 0) {
    const { member } = item;
    const read = { op, project, folder, conversationId, after } as const;
    if (member === undefined) return read;
    if (!isWireObject(member) || Object.keys(member).length !== 2 || !isWireText(member.agent) || !isWireText(member.session) || !/^[\w.:-]{1,128}$/.test(member.session)) return undefined;
    return { ...read, member: { agent: member.agent, session: member.session } };
  }
  if (op === "shared_unlink" && exact("folder", "conversationId")) return { op, project, folder, conversationId };
  return undefined;
};

/** One backfill step from the wire, or undefined when the input is not one. */
export const parseBackfillChange = (item: WireObject): Extract<MemoryChangeV1, { readonly op: `backfill_${string}` }> | undefined => {
  if (item.op === "backfill_scan" || item.op === "backfill_pause" || item.op === "backfill_resume" || item.op === "backfill_cancel") return Object.keys(item).length === 1 ? { op: item.op } : undefined;
  if (item.op !== "backfill_start" || !Object.keys(item).every((key) => key === "op" || choiceKeys.includes(key))) return undefined;
  const choices = parseBackfillChoices(item);
  return choices === undefined ? undefined : { op: "backfill_start", ...choices };
};

const names = (value: WireValue | undefined): value is readonly string[] => isWireArray(value) && value.length <= 20 && value.every((name) => isWireText(name) && name.length >= 1 && name.length <= 200);

/** A source change from the wire: on or off, days back, and the labels or calendars it reads. */
export const parseSourceChange = (item: WireObject): Extract<MemoryChangeV1, { readonly op: "source" }> | undefined => {
  const { connectionId, enabled, back, filters } = item;
  if (item.op !== "source" || !Object.keys(item).every((key) => ["op", "connectionId", "enabled", "back", "filters"].includes(key))) return undefined;
  if (!isWireText(connectionId) || !/^conn_[A-Za-z0-9_-]{1,100}$/.test(connectionId) || enabled !== undefined && typeof enabled !== "boolean") return undefined;
  if (back !== undefined && back !== 0 && back !== 7 && back !== 30 && back !== 90) return undefined;
  const shaped = filters === undefined || isWireObject(filters) && Object.keys(filters).every((key) => key === "labels" || key === "calendars") && (filters.labels === undefined || names(filters.labels)) && (filters.calendars === undefined || names(filters.calendars));
  if (!shaped) return undefined;
  return { op: "source", connectionId, ...(enabled === undefined ? {} : { enabled }), ...(back === undefined ? {} : { back }), ...(filters === undefined ? {} : { filters: filters as { labels?: readonly string[]; calendars?: readonly string[] } }) };
};

/** Turning a source off takes power away, so only that needs no Connect window. */
export const sourceNeedsSeat = (change: Readonly<Record<string, unknown>>): boolean => change.op === "source" && !(change.enabled === false && change.back === undefined && change.filters === undefined);

/** The backfill choices a read asks totals for, when it asks. */
export const parseBackfillQuery = (value: WireValue | undefined): MemoryBackfillChoicesV1 | null | undefined =>
  value === undefined ? null : isWireObject(value) && Object.keys(value).every((key) => choiceKeys.includes(key)) ? parseBackfillChoices(value) : undefined;
