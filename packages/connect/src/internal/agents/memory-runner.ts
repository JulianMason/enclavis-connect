import type { DatabaseSync } from "node:sqlite";
import type { BackgroundClock } from "../background-clock.js";
import { memoryAgentId, memorySpentSince, roughTokens, sha256 } from "../persistence/memory-store.js";
import { trustAmount } from "../trust/trust-settings.js";
import { OutboundTransportError } from "../upstream/http-request.js";
import { agentDisplayName } from "./agent-adapter.js";
import type { GrantRegister } from "./grants.js";
import { backfillRunning, recoverBackfill, runBackfill, skipBackfillPart } from "./memory-backfill-run.js";
import { brainAsk, BrainCallFailed, memoryProbe, pickMemoryModels, spendGate, SpendReached, type BrainAsk } from "./memory-models.js";
import { observerPrompt, observerSystem, parseNotes, reflectorPrompt, reflectorSystem, type WrittenNote } from "./memory-prompts.js";
import { redactSecrets } from "./memory-redact.js";

/* Batch sizes, not limits: a session is read once it holds this much or has gone quiet, and a log is rewritten once it grows past this. */
export const observeTokens = 10_000;
const quietMs = 10 * 60_000;
export const reflectTokens = 12_000;
const keepTurnsMs = 7 * 24 * 60 * 60_000;

type Turn = { id: number; agent_id: string; project: string | null; at: string; user_text: string; assistant_text: string };
type Item = { id: number; text: string; priority: string; project: string | null; happened_at: string; agent_ids_json: string; sources_json: string; topic: string };
type Source = { readonly agent: string; readonly at: string };

class UnreadableNotes extends Error { constructor() { super("Brain's model gave notes Connect could not read"); this.name = "UnreadableNotes"; } }
class NoMemoryModel extends Error { constructor() { super("No priced model passed Brain's probe"); this.name = "NoMemoryModel"; } }

/** The same fact written with other spacing or case is the same fact. */
export const noteHash = (text: string): string => sha256(text.toLowerCase().replace(/\s+/g, " ").trim());
const nameOf = (agentId: string): string => agentDisplayName(agentId) ?? "another harness";
/** A note is known when the same text is already kept, or was forgotten, in the same project; another project's copy is a different note. */
const known = (database: DatabaseSync, hash: string, project: string | null): boolean => database.prepare("SELECT 1 FROM memory_items WHERE text_hash = ? AND project IS ? LIMIT 1").get(hash, project) !== undefined;
const scoped = (project: string | null): [string, (string | null)[]] => project === null ? ["project IS NULL", []] : ["project = ?", [project]];
const activeIn = (database: DatabaseSync, project: string | null, orGeneral: boolean): Item[] => {
  const [where, values] = scoped(project);
  // SAFETY: the named columns of memory_items.
  return database.prepare(`SELECT id, text, priority, project, happened_at, agent_ids_json, sources_json, topic FROM memory_items WHERE state = 'active' AND (${where}${orGeneral ? " OR project IS NULL" : ""}) ORDER BY happened_at, id`).all(...values) as Item[];
};

/** Cents Brain's own calls cost since local midnight. */
export const memorySpentToday = (database: DatabaseSync, now: Date): number => {
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  return memorySpentSince(database, midnight.toISOString());
};

const insertNote = (database: DatabaseSync, note: WrittenNote, values: { readonly project: string | null; readonly at: string; readonly learned: string; readonly agents: readonly string[]; readonly sources: readonly Source[]; readonly origin: "observer" | "reflector" }): void => {
  const text = redactSecrets(note.text).replace(/\s+/g, " ").trim();
  const hash = noteHash(text);
  if (text.length === 0 || known(database, hash, values.project)) return;
  database.prepare("INSERT INTO memory_items (text, priority, project, happened_at, learned_at, agent_ids_json, sources_json, origin, state, text_hash, topic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)")
    .run(text, note.priority, values.project, values.at, values.learned, JSON.stringify(values.agents), JSON.stringify(values.sources), values.origin, hash, redactSecrets(note.topic).slice(0, 80));
};

const inOneStep = (database: DatabaseSync, work: () => void): void => {
  database.exec("BEGIN IMMEDIATE");
  try { work(); database.exec("COMMIT"); } catch (error) { try { database.exec("ROLLBACK"); } catch { /* the failed statement already ended it */ } throw error; }
};

/** One person message and its answer, as the observer reads it. */
export interface ObservedTurn { readonly at: string; readonly agentId: string; readonly user: string; readonly assistant: string }
/** Writes notes from turns of one project, in order. Each note is dated inside the turns' own times; then, in the same step, done runs. */
export type ObserveTurns = (turns: readonly ObservedTurn[], project: string | null, done: () => void) => Promise<void>;
const observeTurns = async (database: DatabaseSync, ask: BrainAsk, observer: string, now: Date, turns: readonly ObservedTurn[], project: string | null, done: () => void): Promise<void> => {
  const first = turns[0], last = turns.at(-1);
  if (first === undefined || last === undefined) { inOneStep(database, done); return; }
  const existing = activeIn(database, project, true).map((item) => `- ${item.text}`).join("\n");
  const answer = redactSecrets(await ask(observer, observerSystem, observerPrompt(existing, turns.map((turn) => ({ at: turn.at, agent: nameOf(turn.agentId), user: turn.user, assistant: turn.assistant })))));
  const notes = parseNotes(answer);
  if (notes === undefined) throw new UnreadableNotes();
  inOneStep(database, () => {
    for (const note of notes) {
      const at = note.at === undefined || note.at > last.at || note.at < first.at.slice(0, 16) ? last.at : note.at;
      insertNote(database, note, { project: note.general ? null : project, at, learned: now.toISOString(), agents: [last.agentId], sources: [{ agent: last.agentId, at }], origin: "observer" });
    }
    done();
  });
};

/** Turns one quiet or full session into notes and lets its turns go. */
const observe = async (database: DatabaseSync, ask: BrainAsk, observer: string, sessionHash: string, now: Date): Promise<void> => {
  // SAFETY: the named columns of memory_turns.
  const turns = database.prepare("SELECT id, agent_id, project, at, user_text, assistant_text FROM memory_turns WHERE session_hash = ? ORDER BY id").all(sessionHash) as Turn[];
  const project = turns[0]?.project;
  if (project === undefined) return;
  // A session can move between projects, or out to no project. Its turns are read one project at a time, oldest first; the rest wait for the next pass.
  const moved = turns.findIndex((turn) => turn.project !== project);
  const batch = moved === -1 ? turns : turns.slice(0, moved);
  const last = batch.at(-1)!;
  await observeTurns(database, ask, observer, now, batch.map((turn) => ({ at: turn.at, agentId: turn.agent_id, user: turn.user_text, assistant: turn.assistant_text })), project,
    () => database.prepare("DELETE FROM memory_turns WHERE session_hash = ? AND id <= ?").run(sessionHash, last.id));
};

/** Rewrites one project's notes, or the general ones, shorter. Each level asks for more; the first short enough is kept. */
const reflect = async (database: DatabaseSync, ask: BrainAsk, reflector: string, project: string | null, now: Date, canSpend: () => boolean): Promise<void> => {
  const items = activeIn(database, project, false);
  const before = roughTokens(items.map((item) => item.text).join("\n"));
  let notes: readonly WrittenNote[] | undefined;
  for (let level = 0; level <= 2 && canSpend(); level += 1) {
    let answer: string;
    try { answer = await ask(reflector, reflectorSystem, reflectorPrompt(items.map((item) => ({ id: item.id, priority: item.priority, at: item.happened_at, topic: item.topic, text: item.text })), level)); }
    catch (error) { if (error instanceof SpendReached && notes !== undefined) break; throw error; }
    const written = parseNotes(redactSecrets(answer));
    if (written === undefined || written.length === 0) throw new UnreadableNotes();
    const after = roughTokens(written.map((note) => note.text).join("\n"));
    if (after < before) notes = written;
    if (after < reflectTokens) break;
  }
  if (notes === undefined) { if (canSpend()) throw new UnreadableNotes(); return; }
  const byId = new Map(items.map((item) => [item.id, item]));
  inOneStep(database, () => {
    // A note the owner forgot while the rewrite ran must not come back through it.
    const stillActive = new Set((database.prepare(`SELECT id FROM memory_items WHERE state = 'active' AND id IN (${items.map(() => "?").join(",")})`).all(...items.map((item) => item.id)) as { id: number }[]).map((row) => row.id));
    database.prepare(`DELETE FROM memory_items WHERE state = 'active' AND id IN (${[...stillActive].map(() => "?").join(",") || "NULL"})`).run(...stillActive);
    for (const note of notes!) {
      const from = note.from.flatMap((id) => { const item = byId.get(id); return item === undefined ? [] : [item]; });
      if (note.from.some((id) => byId.has(id) && !stillActive.has(id))) continue;
      const sources = from.flatMap((item) => JSON.parse(item.sources_json) as Source[]);
      const agents = [...new Set(from.flatMap((item) => JSON.parse(item.agent_ids_json) as string[]))];
      const at = note.at ?? from.map((item) => item.happened_at).sort().at(-1) ?? now.toISOString();
      insertNote(database, note, { project, at, learned: now.toISOString(), agents, sources, origin: "reflector" });
    }
  });
};

/**
 * One pass of Brain's background work: let old turns go, then, unless backing
 * off or past the owner's daily spend, read one ready session, read on in a
 * running backfill, and rewrite one log that grew too long. Nothing on a model
 * call waits on this.
 */
export const runMemoryOnce = async (database: DatabaseSync, unheld: BrainAsk, now = new Date()): Promise<void> => {
  database.prepare("DELETE FROM memory_turns WHERE at < ?").run(new Date(now.getTime() - keepTurnsMs).toISOString());
  // SAFETY: the one row of memory_state.
  const state = database.prepare("SELECT backoff_until, failures FROM memory_state WHERE singleton = 1").get() as { backoff_until: string | null; failures: number };
  if (state.backoff_until !== null && state.backoff_until > now.toISOString()) return;
  const limit = trustAmount(database, "memory_spend");
  const canSpend = (): boolean => limit === undefined || memorySpentToday(database, now) < limit;
  if (!canSpend()) return;
  const ask = spendGate(database, unheld, () => limit === undefined ? undefined : limit - memorySpentToday(database, now));
  // SAFETY: one aggregate row.
  const ready = database.prepare("SELECT session_hash FROM memory_turns GROUP BY session_hash HAVING sum(tokens) >= ? OR max(at) <= ? ORDER BY min(at) LIMIT 1").get(observeTokens, new Date(now.getTime() - quietMs).toISOString()) as { session_hash: string } | undefined;
  // SAFETY: one aggregate row.
  const grownNow = (): { project: string | null } | undefined => database.prepare("SELECT project FROM memory_items WHERE state = 'active' GROUP BY project HAVING sum(length(text)) / 4 >= ? ORDER BY sum(length(text)) DESC LIMIT 1").get(reflectTokens) as { project: string | null } | undefined;
  const backfilling = backfillRunning(database);
  if (ready === undefined && grownNow() === undefined && !backfilling) return;
  let doing: "pick" | "observe" | "backfill" | "reflect" = "pick";
  try {
    const models = await pickMemoryModels(database, memoryProbe(ask));
    if (models === undefined) throw new NoMemoryModel();
    if (ready !== undefined && canSpend()) { doing = "observe"; await observe(database, ask, models.observer, ready.session_hash, now); }
    if (backfilling && canSpend()) { doing = "backfill"; await runBackfill(database, (turns, project, done) => observeTurns(database, ask, models.observer, now, turns, project, done), canSpend, observeTokens); }
    const grown = grownNow();
    if (grown !== undefined && canSpend()) { doing = "reflect"; await reflect(database, ask, models.reflector, grown.project, now, canSpend); }
    database.prepare("UPDATE memory_state SET failures = 0, backoff_until = NULL, last_error_kind = NULL WHERE singleton = 1").run();
  } catch (error) {
    if (error instanceof SpendReached) return;
    const failures = state.failures + 1;
    const kind = error instanceof BrainCallFailed ? `status_${error.status}` : error instanceof UnreadableNotes ? "unreadable_notes" : error instanceof NoMemoryModel ? "no_model" : error instanceof OutboundTransportError ? "unreachable" : "internal";
    // After three failures in a row the batch that kept failing is let go, so one bad session cannot stop Brain for good.
    const skip = failures >= 3 && (doing === "observe" && ready !== undefined || doing === "backfill");
    if (skip && doing === "observe") database.prepare("DELETE FROM memory_turns WHERE session_hash = ?").run(ready!.session_hash);
    if (skip && doing === "backfill") skipBackfillPart(database);
    database.prepare("UPDATE memory_state SET failures = ?, backoff_until = ?, last_error_kind = ? WHERE singleton = 1").run(skip ? 0 : failures, new Date(now.getTime() + Math.min(2 ** failures * 60_000, 6 * 60 * 60_000)).toISOString(), kind);
    // The error's name and a platform or clock code only: never its message, which may hold a prompt or an address.
    console.error(JSON.stringify({ event: "memory_runner_failed", doing, kind, error: error instanceof Error ? error.name : typeof error, ...(error instanceof OutboundTransportError && error.code !== undefined ? { cause: error.code } : {}), failures, skipped: skip }));
  }
};

/** Brain's background work, one run at a time, once a minute, calling through Connect's own door under a pass of its own. */
export const startMemoryRunner = (clock: BackgroundClock, database: DatabaseSync, origin: () => string, grants: GrantRegister): void => {
  const ask = brainAsk(origin, () => grants.issue(memoryAgentId).token);
  recoverBackfill(database);
  clock.every({ name: "memory_runner_failed", everyMs: 60_000, run: () => runMemoryOnce(database, ask) });
};
