/* The turns Brain observed, kept so an item can cite the exchange it came from. A turn is one person turn and the answer to it. */
import type { DatabaseSync } from "node:sqlite";
import type { MemoryTurnV1 } from "../../contracts/memory-types.js";
import { sha256 } from "../persistence/memory-store.js";
import { registeredMemoryFolder } from "./memory-project.js";

export type TurnRef = { readonly turnId: string; readonly sessionId: string };
export type KeptTurn = TurnRef & { readonly agentId: string; readonly project: string | null; readonly at: string; readonly user: string; readonly assistant: string; readonly origin?: string | null; readonly scope?: string };

/** Stable for the same exchange in the same session, so a turn seen twice is kept once. */
export const turnIdOf = (sessionId: string, at: string, user: string, assistant: string): string => sha256(JSON.stringify([sessionId, at, user, assistant])).slice(0, 32);

const id = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 200;
/** The well formed turn references in a value, anything else dropped. */
export const turnRefs = (value: unknown): TurnRef[] => Array.isArray(value)
  ? value.filter((ref): ref is TurnRef => typeof ref === "object" && ref !== null && id(ref.turnId) && id(ref.sessionId)).map(({ turnId, sessionId }) => ({ turnId, sessionId }))
  : [];

/** Every turn an item's sources cite, once each. */
export const citedTurns = (sourcesJson: string): TurnRef[] => {
  const seen = new Map<string, TurnRef>();
  let sources: unknown;
  try { sources = JSON.parse(sourcesJson); } catch { return []; }
  if (Array.isArray(sources)) for (const source of sources as { turns?: unknown }[]) for (const ref of turnRefs(source?.turns)) seen.set(ref.turnId, ref);
  return [...seen.values()];
};

export const keepTurn = (database: DatabaseSync, turn: KeptTurn): void => {
  // A turn kept again with a scope moves to that scope; with no scope it keeps the one it has.
  database.prepare("INSERT INTO memory_kept_turns (turn_id, session_hash, agent_id, project, at, user_text, assistant_text, origin, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, coalesce(?, 'own')) ON CONFLICT (turn_id) DO UPDATE SET scope = excluded.scope WHERE ? IS NOT NULL AND scope <> excluded.scope")
    .run(turn.turnId, turn.sessionId, turn.agentId, turn.project, turn.at, turn.user, turn.assistant, turn.origin ?? null, turn.scope ?? null, turn.scope ?? null);
};

/** After a forget, the turns the forgotten items cited go too, unless an active item still cites them. */
export const dropUncitedTurns = (database: DatabaseSync, turnIds: Iterable<string>): void => {
  // SAFETY: the turn ids inside active items' sources.
  const cited = database.prepare("SELECT 1 FROM memory_items i, json_each(i.sources_json) s, json_each(s.value, '$.turns') t WHERE i.state = 'active' AND json_extract(t.value, '$.turnId') = ? LIMIT 1");
  const drop = database.prepare("DELETE FROM memory_kept_turns WHERE turn_id = ?");
  for (const turnId of new Set(turnIds)) if (cited.get(turnId) === undefined) drop.run(turnId);
};

type Row = { turn_id: string; session_hash: string; agent_id: string; project: string | null; at: string; user_text: string; assistant_text: string };
export const readKeptTurn = (database: DatabaseSync, turnId: string): MemoryTurnV1 | undefined => {
  // SAFETY: the named columns of memory_kept_turns.
  const row = database.prepare("SELECT turn_id, session_hash, agent_id, project, at, user_text, assistant_text FROM memory_kept_turns WHERE turn_id = ?").get(turnId) as Row | undefined;
  return row === undefined ? undefined : {
    schema: "MemoryTurnV1", turnId: row.turn_id, sessionId: row.session_hash, agentId: row.agent_id, at: row.at, project: row.project, projectFolder: row.project === null ? null : registeredMemoryFolder(row.project) ?? null,
    user: row.user_text, assistant: row.assistant_text, locator: `turn://${row.session_hash}/${row.turn_id}`,
  };
};
