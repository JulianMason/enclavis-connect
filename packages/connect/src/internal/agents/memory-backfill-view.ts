import type { DatabaseSync } from "node:sqlite";
import type { MemoryBackfillChoicesV1, MemoryBackfillGroupV1, MemoryBackfillTotalsV1, MemoryBackfillV1 } from "../../contracts/memory-types.js";
import { roughTokens } from "../persistence/memory-store.js";
import { backfillRow, pickedWhere } from "./memory-backfill-run.js";
import { memoryCandidates } from "./memory-models.js";
import { projectLabelOf } from "./memory-project.js";
import { observerSystem } from "./memory-prompts.js";

/** A rough answer length per batch: notes are short. */
const answerTokens = 400;

type GroupRow = { project: string | null; agent_id: string; gone: number; sessions: number; files: number; read_sessions: number; read_files: number; first: string; last: string; tokens: number; chunks: number };
type TotalRow = { sessions: number | null; files: number | null; tokens: number | null; chunks: number | null };

/* What is left to read of a waiting part: a part read before only up to some turn costs only its rest. */
const leftTokens = "CASE WHEN state = 'waiting' THEN max(tokens - done_tokens, 0) ELSE 0 END";
const leftChunks = "CASE WHEN state <> 'waiting' THEN 0 WHEN tokens = 0 THEN chunks ELSE (chunks * max(tokens - done_tokens, 0) + tokens - 1) / tokens END";

/**
 * What the preview and progress show: per project and agent, counts, times, rough tokens and a
 * rough cost at the observer's price. Counts, size and cost cover only what is still waiting, so
 * the preview never promises work or cost for what Brain already read. Each batch also carries the
 * observer's instructions and about half a full log of notes. The reflector's rewrites are not in
 * the estimate.
 */
export const readBackfill = (database: DatabaseSync, labelOf: (agentId: string) => string, notesTokens: number, asked?: MemoryBackfillChoicesV1): MemoryBackfillV1 => {
  const row = backfillRow(database);
  // SAFETY: the one row of memory_state.
  const observer = (database.prepare("SELECT observer_model FROM memory_state WHERE singleton = 1").get() as { observer_model: string | null }).observer_model;
  const candidates = memoryCandidates(database);
  const price = candidates.find((candidate) => candidate.model === observer) ?? candidates[0];
  const perBatch = roughTokens(observerSystem) + notesTokens / 2;
  const cents = (tokens: number, chunks: number): number | null => price === undefined ? null
    : Math.round(((tokens + chunks * perBatch) * (price.blended - price.output) / 3 + chunks * answerTokens * price.output) / 10_000 * 100) / 100;
  // SAFETY: aggregate rows of memory_backfill_sources.
  const groups = (database.prepare(`SELECT project, agent_id, max(folder_gone) AS gone, sum(kind = 'session' AND state = 'waiting') AS sessions, sum(kind = 'notes' AND state = 'waiting') AS files, sum(kind = 'session' AND state = 'done') AS read_sessions, sum(kind = 'notes' AND state = 'done') AS read_files, min(first_at) AS first, max(last_at) AS last, sum(${leftTokens}) AS tokens, sum(${leftChunks}) AS chunks FROM memory_backfill_sources WHERE skip IS NULL GROUP BY project, agent_id ORDER BY max(last_at) DESC, project, agent_id`).all() as GroupRow[])
    .map((group): MemoryBackfillGroupV1 => ({
      project: group.project, projectLabel: group.project === null ? null : projectLabelOf(group.project), folderGone: Number(group.gone) === 1, agentId: group.agent_id, agentLabel: labelOf(group.agent_id),
      sessions: Number(group.sessions), files: Number(group.files), readSessions: Number(group.read_sessions), readFiles: Number(group.read_files), from: group.first, to: group.last, tokens: Number(group.tokens), estimatedCents: cents(Number(group.tokens), Number(group.chunks)),
    }));
  // SAFETY: one aggregate row.
  const skipped = database.prepare("SELECT coalesce(sum(skip = 'marked'), 0) AS marked, coalesce(sum(skip = 'live'), 0) AS live FROM memory_backfill_sources").get() as { marked: number; live: number };
  const choices = row.choices_json === null ? null : JSON.parse(row.choices_json) as MemoryBackfillChoicesV1;
  const totalsOf = (picked: MemoryBackfillChoicesV1): MemoryBackfillTotalsV1 => {
    // SAFETY: one aggregate row.
    const total = database.prepare(`SELECT sum(kind = 'session' AND state = 'waiting') AS sessions, sum(kind = 'notes' AND state = 'waiting') AS files, sum(${leftTokens}) AS tokens, sum(${leftChunks}) AS chunks FROM memory_backfill_sources WHERE ${pickedWhere}`).get(JSON.stringify(picked)) as TotalRow;
    return { sessions: Number(total.sessions ?? 0), files: Number(total.files ?? 0), tokens: Number(total.tokens ?? 0), estimatedCents: cents(Number(total.tokens ?? 0), Number(total.chunks ?? 0)) };
  };
  const shown = asked ?? choices;
  // SAFETY: one aggregate row. Progress is this run's parts only; earlier runs are not counted again.
  const progress = choices === null ? null : database.prepare(`SELECT coalesce(sum(kind = 'session'), 0) AS sessions, coalesce(sum(kind = 'session' AND state = 'done'), 0) AS sessionsDone, coalesce(sum(kind = 'notes'), 0) AS files, coalesce(sum(kind = 'notes' AND state = 'done'), 0) AS filesDone, coalesce(sum(tokens), 0) AS tokens, coalesce(sum(done_tokens), 0) AS tokensDone FROM memory_backfill_sources WHERE in_run = 1 AND ${pickedWhere}`).get(row.choices_json) as { sessions: number; sessionsDone: number; files: number; filesDone: number; tokens: number; tokensDone: number };
  return {
    state: row.state, scannedAt: row.scanned_at, startedAt: row.started_at, finishedAt: row.finished_at, priceModel: price?.model ?? null,
    groups, skipped: { marked: Number(skipped.marked), live: Number(skipped.live) }, choices,
    selected: shown === null ? null : totalsOf(shown),
    progress: progress === null ? null : { sessions: Number(progress.sessions), sessionsDone: Number(progress.sessionsDone), files: Number(progress.files), filesDone: Number(progress.filesDone), tokens: Number(progress.tokens), tokensDone: Number(progress.tokensDone), spentCents: Math.round(row.spent_cents * 100) / 100 },
  };
};
