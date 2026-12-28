import type { DatabaseSync } from "node:sqlite";
import type { BackgroundClock } from "../background-clock.js";
import { memoryAgentId, memoryLearningSince, memorySpentSince, readMemorySession, servicesAgentId, sha256 } from "../persistence/memory-store.js";
import { trustAmount } from "../trust/trust-settings.js";
import { OutboundTransportError } from "../upstream/http-request.js";
import { agentDisplayName } from "./agent-adapter.js";
import type { GrantRegister } from "./grants.js";
import { backfillRunning, recoverBackfill, runBackfill } from "./memory-backfill-run.js";
import { brainAsk, BrainCallFailed, memoryProbe, pickMemoryModels, spendGate, SpendReached, type BrainAsk } from "./memory-models.js";
import { currentMemoryProject } from "./memory-project.js";
import { observerPrompt, observerSystem, parseNotes, reflectorPrompt, reflectorSystem, type WrittenNote } from "./memory-prompts.js";
import { redactSecrets } from "./memory-redact.js";
import { keepTurn, turnIdOf, turnRefs, type TurnRef } from "./memory-turns.js";
import { confirmedUpdate, currentFact, digest, eraseGeneration, factKeys, fingerprints, forgottenEvidence, identifierKeys, memoryContext, needsExactFact, noteHash, recalledFact, reflectTokens, remainingEvidence, replacementQuote, retiredEvidence, scrubQueuedEvidence } from "./memory-quality.js";

/* Mastra's sizes, not limits: a session is read once it holds this much or has gone quiet; reflectTokens (memory-quality.ts) bounds the log. */
export const observeTokens = 30_000;
const quietMs = 10 * 60_000;
const keepTurnsMs = 7 * 24 * 60 * 60_000;
/** The time one pass reads ready sessions for; the clock never starts a pass while the last one goes on. */
const PASS_MS = 45_000;

type Turn = { id: number; agent_id: string; project: string | null; scope: string; at: string; user_text: string; assistant_text: string };
type Item = { id: number; text: string; text_hash: string; priority: string; project: string | null; happened_at: string; agent_ids_json: string; sources_json: string; topic: string };
type Source = { agent: string; at: string; hash?: string; keys?: string[]; lengths?: number[]; turns?: TurnRef[] };

class UnreadableNotes extends Error { constructor() { super("Brain's model gave notes Connect could not read"); this.name = "UnreadableNotes"; } }
class NoMemoryModel extends Error { constructor() { super("No priced model passed Brain's probe"); this.name = "NoMemoryModel"; } }

/** The same fact written with other spacing or case is the same fact. */
export { noteHash, reflectTokens };
const nameOf = (agentId: string): string => agentDisplayName(agentId) ?? "another harness";
/** General notes reach every project, so never promote a known project hash to general. */
const known = (database: DatabaseSync, text: string, hash: string, project: string | null, scope: string, correction: boolean, keys: string[]): boolean => {
  // Keep all legacy tombstone checks even when a lossy fact key cannot establish a duplicate.
  const exact = [hash, ...identifierKeys(text)];
  const all = JSON.stringify([...exact, ...keys]);
  return database.prepare(`SELECT 1 FROM memory_items
  WHERE (project IS NULL OR project = ? OR ? IS NULL) AND scope IN ('own', ?) AND json_extract(sources_json, '$[0].resolvedAt') IS NULL AND (text_hash = ? OR
    ((state = 'forgotten' OR ? = 0) AND EXISTS (SELECT 1 FROM json_each(sources_json) WHERE json_extract(value, '$.hash') = ?)) OR
    EXISTS (SELECT 1 FROM json_each(sources_json) s, json_each(s.value, '$.keys') k
      WHERE (state = 'forgotten' OR ? = 0) AND k.value IN (SELECT value FROM json_each(CASE WHEN state = 'forgotten' THEN ? ELSE ? END)))) LIMIT 1`)
    .get(project, project, scope, hash, Number(correction), hash, Number(correction), all, needsExactFact(text) ? JSON.stringify(exact) : all) !== undefined;
};

const evidence = `SELECT id, text, text_hash, priority, project, happened_at, agent_ids_json, sources_json, topic FROM memory_items WHERE state = 'active' AND project IS ? AND scope = ?`;
const lineage = (items: Item[], first?: Source, current = "") => {
  const retained = new Set(identifierKeys(current));
  const agents = new Set<string>(first ? [first.agent] : []);
  const sources = new Set<string>(first ? [JSON.stringify(first)] : []);
  for (const item of items) {
    // SAFETY: stored observer and reflector provenance. Reject missing or malformed lineage before writing.
    const ids = JSON.parse(item.agent_ids_json) as string[];
    const history = JSON.parse(item.sources_json) as Source[];
    if (!Array.isArray(ids) || !ids.length || !Array.isArray(history) || !history.length || ids.some((id) => typeof id !== "string" || !id.trim() || !history.some(source => source?.agent === id))
      || item.text_hash !== noteHash(item.text) || !history.some(source => (source?.hash ?? item.text_hash) === item.text_hash && source?.at === item.happened_at)) throw new UnreadableNotes();
    for (const id of ids) agents.add(id);
    for (const source of history) {
      if (!ids.includes(source?.agent) || typeof source.at !== "string" || !Number.isFinite(Date.parse(source.at))
        || source.hash !== undefined && !digest(source.hash) || source.keys !== undefined && (!Array.isArray(source.keys) || !source.keys.every(digest))
        || source.lengths !== undefined && (!Array.isArray(source.lengths) || !source.lengths.every(n => Number.isSafeInteger(n) && n > 0))) throw new UnreadableNotes();
      const hash = source.hash ?? item.text_hash;
      const keys = new Set(source.keys);
      const lengths = new Set(source.lengths);
      if (hash === item.text_hash) {
        for (const key of factKeys(item.text, lengths)) keys.add(key);
        if (first) for (const key of identifierKeys(`${item.topic} ${recalledFact(item.text)}`)) if (!retained.has(key)) keys.add(key);
      }
      const turns = turnRefs(source.turns);
      sources.add(JSON.stringify({ agent: source.agent, at: source.at, hash, keys: [...keys], lengths: [...lengths], ...(turns.length ? { turns } : {}) }));
    }
  }
  return { agents: JSON.stringify([...agents]), sources: `[${[...sources].join(",")}]` };
};

/** Cents Brain's own calls cost since local midnight. */
export const memorySpentToday = (database: DatabaseSync, now: Date): number => {
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  return memorySpentSince(database, midnight.toISOString());
};

const insertNote = (database: DatabaseSync, note: WrittenNote, project: string | null, scope: string, turn: ObservedTurn, now: Date, cites: readonly TurnRef[], prior?: Item): void => {
  const text = redactSecrets(prior ? currentFact(note.text) : note.text).replace(/\s+/g, " ").trim();
  const hash = noteHash(text);
  const lengths = new Set<number>();
  const keys = factKeys(text, lengths);
  const current = recalledFact(text);
  if (!text || !current || prior && current === recalledFact(prior.text)) return;
  if (prior) keys.push(...factKeys(current, lengths).filter(key => !keys.includes(key)));
  const { agents, sources } = lineage(prior ? [prior] : [], { agent: turn.agentId, at: turn.at, hash, keys, lengths: [...lengths], ...(cites.length ? { turns: [...cites] } : {}) }, current);
  if (known(database, text, hash, project, scope, prior !== undefined, keys)) return;
  let topic = note.topic;
  if (prior) {
    // An older observer may have put the retired label in the topic as well.
    const kept = new Set(identifierKeys(current));
    const removed = new Set([...identifierKeys(`${prior.topic} ${prior.text}`)].filter(key => !kept.has(key)));
    topic = topic.replace(/[\p{L}\p{N}_-]+/gu, word => [...identifierKeys(word)].some(key => removed.has(key)) ? "" : word).trim() || "Decision";
  }
  database.prepare("INSERT INTO memory_items (text, priority, project, happened_at, learned_at, agent_ids_json, sources_json, origin, state, text_hash, topic, scope) VALUES (?, ?, ?, ?, ?, ?, ?, 'observer', 'active', ?, ?, ?)")
    .run(text, note.priority, project, turn.at, now.toISOString(), agents, sources, hash, redactSecrets(topic).slice(0, 80), scope);
  if (prior) database.prepare("DELETE FROM memory_items WHERE id = ? AND project IS ? AND state = 'active'").run(prior.id, project);
};

const inOneStep = (database: DatabaseSync, work: () => void): void => {
  database.exec("BEGIN IMMEDIATE");
  try { work(); database.exec("COMMIT"); } catch (error) { try { database.exec("ROLLBACK"); } catch { /* the failed statement already ended it */ } throw error; }
};

/** Topics of active notes in scope, most used first, so the observer can reuse one. Bounded by characters, not a count. */
const topicsInUse = (database: DatabaseSync, project: string | null, scope: string, excluded: ReturnType<typeof forgottenEvidence>): string => {
  let remaining = 2_048;
  const lines: string[] = [];
  // SAFETY: named memory_items columns, scoped like memoryContext.
  for (const { topic } of database.prepare(`SELECT topic FROM memory_items WHERE state = 'active' AND (project IS NULL OR project = ?) AND scope IN ('own', ?)
    GROUP BY topic ORDER BY count(*) DESC, max(happened_at) DESC`).iterate(project, scope) as Iterable<{ topic: string }>) {
    const line = `{${redactSecrets(topic)}}`;
    if (excluded(topic, true) || line.length + 1 > remaining) continue;
    lines.push(line);
    remaining -= line.length + 1;
  }
  return lines.join("\n");
};

/** A notes file can supply observations, but its lines are not owner corrections. */
export interface ObservedTurn { readonly at: string; readonly agentId: string; readonly user: string; readonly assistant: string; readonly canCorrect?: boolean; readonly turnId?: string; readonly sessionId?: string }
/** Writes notes from turns of one project and scope, in order. Each note is dated inside the turns' own times; then, in the same step, done runs. */
export type ObserveTurns = (turns: readonly ObservedTurn[], project: string | null, done: () => void, current: () => boolean, source: readonly (string | number | null)[], scope?: string) => Promise<void>;
export const observeTurns = async (database: DatabaseSync, ask: BrainAsk, observer: string, now: Date, queued: readonly ObservedTurn[], project: string | null, done: () => void, current: () => boolean = () => backfillRunning(database), scope = "own"): Promise<void> => {
  if (!current() || !currentMemoryProject(database, project)) return;
  let excluded = forgottenEvidence(database, project, true);
  let retired = retiredEvidence(database, project, true);
  const generation = eraseGeneration(database);
  const turns = queued.flatMap(turn => {
    const kept = remainingEvidence(redactSecrets(turn.user), redactSecrets(turn.assistant), text => excluded(text, true) || retired(text, turn.at));
    return kept ? [{ ...turn, ...kept, said: turn }] : [];
  });
  if (!turns.length) { inOneStep(database, () => { if (current()) done(); }); return; }
  const visible = new Set<number>();
  const context = () => memoryContext(database, project, scope, (item) => `#${item.id} ${item.happened_at} ${item.priority} [${item.project === null ? "general" : "project"}] {${redactSecrets(item.topic)}} ${redactSecrets(item.text)}`, 0, now.getTime(), visible);
  const existing = context();
  const setting = project === null ? "No project. Only explicitly universal [general] facts qualify." : "Project session. Keep every note [project].";
  const answer = redactSecrets(await ask(observer, `${observerSystem}\n${setting}`, observerPrompt(existing, turns.map((turn) => ({ at: turn.at, agent: nameOf(turn.agentId), user: turn.user, assistant: turn.assistant })), topicsInUse(database, project, scope, excluded))));
  const notes = parseNotes(answer);
  if (notes === undefined) throw new UnreadableNotes();
  inOneStep(database, () => {
    if (generation !== eraseGeneration(database) || !current() || !currentMemoryProject(database, project) || existing !== context()) return;
    // A forget or retirement can affect hidden evidence without changing the
    // prompt. Retry only the affected batch, never another project's work.
    excluded = forgottenEvidence(database, project, true);
    retired = retiredEvidence(database, project, true);
    if (turns.some(turn => excluded(turn.user, true) || excluded(turn.assistant, true)
      || retired(turn.user, turn.at) || retired(turn.assistant, turn.at))) return;
    // Every turn read is kept as it was said, without what is forgotten, before any item cites it.
    for (const { said, turnId, sessionId } of turns) {
      const kept = turnId && sessionId ? remainingEvidence(said.user, said.assistant, text => excluded(text, true) || retired(text, said.at)) : undefined;
      if (kept) keepTurn(database, { turnId: turnId!, sessionId: sessionId!, agentId: said.agentId, project, at: said.at, ...kept, scope });
    }
    // The turns a note names by label, or else every turn of its session in this batch.
    const cites = (note: WrittenNote, turn: ObservedTurn): TurnRef[] => {
      const named = note.turns.map(label => turns[label - 1]).filter(each => each?.turnId !== undefined);
      const chosen = named.length ? named : turns.filter(each => each.turnId !== undefined && each.sessionId === turn.sessionId);
      return chosen.map(each => ({ turnId: each.turnId!, sessionId: each.sessionId! }));
    };
    const byMinute = new Map<string, ObservedTurn[]>();
    for (const turn of turns) {
      const minute = turn.at.slice(0, 16);
      const group = byMinute.get(minute);
      if (group) group.push(turn); else byMinute.set(minute, [turn]);
    }
    // Conflicting citations must not let model output order decide which evidence survives.
    const cited = new Set<number>();
    const ambiguous = new Set<number>();
    for (const note of notes) for (const id of note.from) {
      if (cited.has(id)) ambiguous.add(id);
      cited.add(id);
    }
    let changed = false;
    // Apply confirmed updates first, so an earlier echo in the very same
    // observer answer cannot be inserted as a fresh fact after its retirement.
    for (const note of [...notes].sort((a, b) => b.from.length - a.from.length)) {
      if (note.general !== (project === null) || excluded(note.text, true) || excluded(note.topic, true)) continue;
      const minute = byMinute.get(note.at?.slice(0, 16) ?? "");
      if (!minute) continue;
      // A minute is not a turn ID. A paraphrased decision may still have a
      // unique owner when all its distinctive names occur in just one turn.
      const names = [...identifierKeys(note.text)];
      const candidates = minute.length === 1 ? minute : minute.filter(turn => {
        if (turn.user.includes(note.text)) return true;
        if (note.from.length || !names.length) return false;
        const owner = new Set(identifierKeys(turn.user));
        return names.every(key => owner.has(key));
      });
      const turn = candidates[0];
      if (candidates.length !== 1 || !turn || !turn.agentId.trim() || !Number.isFinite(Date.parse(turn.at))) continue;
      // A recall answer is not an owner decision. In particular, never turn a
      // guessed or echoed label into a permanent fact in a fresh session.
      if (note.priority !== "medium") {
        const owner = new Set(identifierKeys(turn.user));
        if (names.some(key => !owner.has(key)) || !note.from.length && [...identifierKeys(note.topic)].some(key => !owner.has(key))) continue;
      }
      const id = note.from[0];
      if (id === undefined) {
        if (note.priority !== "medium" && !turn.user.split(/(?<=[.!?])\s+|\n+/).some(line => line.trim() && !line.includes("?")
          && !/^(?:please |can |could |would |which |what |when |who |where |how |why |recall |give |reply |answer |acknowledge |use unknown|no tools|from project context|using only project context)/i.test(line.trim()))) continue;
        // An uncited replacement would leave both versions in future prompts.
        if (note.priority === "high" && recalledFact(note.text) !== note.text) continue;
        if (note.priority === "low" && /\b(?:resolved|unblocked|no longer blocked|fixed|cleared|no remaining blockers?)\b/i.test(note.text)) continue;
        if (!retired(note.text, turn.at) && !retired(note.topic, turn.at)) insertNote(database, note, project, scope, turn, now, cites(note, turn));
        continue;
      }
      if (turn.canCorrect === false || note.from.length !== 1 || ambiguous.has(id) || !visible.has(id) || note.priority === "medium") continue;
      // SAFETY: only the exact, still-visible note cited by a later owner statement.
      const prior = database.prepare(`${evidence} AND id = ? AND priority = ? AND topic = ?`).get(project, scope, id, note.priority, note.topic) as Item | undefined;
      const quote = replacementQuote(note.text, turn.user);
      if (!prior || excluded(quote, true) || !(Date.parse(turn.at) > Date.parse(prior.happened_at)) || !confirmedUpdate(prior, quote, turn.user)) continue;
      if (note.priority === "low") {
        lineage([prior]);
        // A resolution suppresses historical replay, not a genuinely new blocker.
        const lengths = new Set<number>();
        const keys = new Set([...fingerprints(prior, lengths), ...identifierKeys(`${prior.topic} ${prior.text}`)]);
        database.prepare("UPDATE memory_items SET text = '', topic = '', state = 'forgotten', sources_json = ? WHERE id = ? AND project IS ? AND state = 'active' AND priority = 'low'")
          .run(JSON.stringify([{ resolvedAt: turn.at, keys: [...keys], lengths: [...lengths] }]), id, project);
      } else insertNote(database, { ...note, text: quote }, project, scope, turn, now, cites(note, turn), prior);
      changed = true;
      retired = retiredEvidence(database, project, true);
    }
    done();
    if (changed) {
      scrubQueuedEvidence(database, project, retiredEvidence(database, project));
      database.prepare("UPDATE memory_sessions SET snapshot_text = NULL WHERE project IS ? OR ? IS NULL").run(project, project);
    }
  });
};

/** Turns one quiet or full session into notes and lets its turns go. */
const observe = async (database: DatabaseSync, sessionHash: string, write: ObserveTurns): Promise<void> => {
  // SAFETY: the named columns of memory_turns.
  const read = () => database.prepare("SELECT id, agent_id, project, scope, at, user_text, assistant_text FROM memory_turns WHERE session_hash = ? ORDER BY id").all(sessionHash) as Turn[];
  const turns = read();
  const project = turns[0]?.project;
  if (project === undefined) return;
  // A session can move between projects, or out to no project. Its turns are read one project at a time, oldest first; the rest wait for the next pass.
  const agentId = turns[0]!.agent_id, scope = turns[0]!.scope;
  const since = memoryLearningSince(database, agentId);
  // Direct Trust changes can leave old and newly authorized turns in the same queue.
  if (since && turns.some(turn => turn.agent_id === agentId && turn.at <= since)) {
    database.prepare("DELETE FROM memory_turns WHERE session_hash = ? AND agent_id = ? AND at <= ?").run(sessionHash, agentId, since);
    return;
  }
  const moved = turns.findIndex((turn) => turn.project !== project || turn.agent_id !== agentId || turn.scope !== scope);
  const batch = moved === -1 ? turns : turns.slice(0, moved);
  const last = batch.at(-1)!;
  const done = () => database.prepare("DELETE FROM memory_turns WHERE session_hash = ? AND id <= ? AND agent_id = ? AND project IS ? AND scope = ?").run(sessionHash, last.id, agentId, project, scope);
  const allowed = () => {
    const session = readMemorySession(database, sessionHash);
    return session?.mode !== "private" && (!session || agentId === session.agentId) && currentMemoryProject(database, project)
      && since !== undefined && memoryLearningSince(database, agentId) === since;
  };
  if (!allowed()) { done(); return; }
  const observed = batch.map((turn) => ({ at: turn.at, agentId: turn.agent_id, user: turn.user_text, assistant: turn.assistant_text, sessionId: sessionHash, turnId: turnIdOf(sessionHash, turn.at, turn.user_text, turn.assistant_text) }));
  // The connected service items these turns came from are observed once the observer has read them.
  const settled = () => {
    done();
    if (agentId === servicesAgentId) database.prepare("UPDATE brain_source_items SET observed_at = ? WHERE observed_at IS NULL AND turn_id IN (SELECT value FROM json_each(?))").run(new Date().toISOString(), JSON.stringify(observed.map((turn) => turn.turnId)));
  };
  await write(observed, project, settled, () => allowed() && JSON.stringify(read().slice(0, batch.length)) === JSON.stringify(batch), [sessionHash, batch[0]!.id, last.id], scope);
};

/** Skip unchanged batches after a review or a possibly charged attempt, across restarts. Never use this hint to authorize writes. */
type Batch = { project: string | null; scope: string; items: Item[]; revision: string };
const grownLog = (database: DatabaseSync): Batch | undefined => {
  // A log is as long as its notes read to the reflector, each costed as below, never as a count of notes.
  const scopes = database.prepare(`SELECT project, scope FROM memory_items WHERE state = 'active' AND priority != 'high'
    GROUP BY project, scope HAVING count(*) > 1 AND sum(length(text) + length(topic) + 64) >= ? ORDER BY sum(length(text) + length(topic) + 64) DESC`);
  const rows = database.prepare(`${evidence} AND priority != 'high' ORDER BY priority, topic, happened_at DESC, id DESC`);
  const seen = database.prepare("SELECT 1 FROM memory_reflected WHERE revision = ?");
  // SAFETY: named scope and evidence columns from active memory_items.
  for (const { project, scope } of scopes.all(reflectTokens * 4) as { project: string | null; scope: string }[]) {
    if (!currentMemoryProject(database, project)) continue;
    let items: Item[] = [];
    let size = 128;
    const pending = () => {
      if (items.length < 2) return undefined;
      const revision = sha256(JSON.stringify(items));
      return seen.get(revision) ? undefined : { project, scope, items, revision };
    };
    for (const item of rows.iterate(project, scope) as Iterable<Item>) {
      const cost = item.text.length + item.topic.length + 64;
      if (cost > reflectTokens * 4 - 128) continue;
      if (size + cost > reflectTokens * 4) {
        const batch = pending();
        if (batch) return batch;
        items = [];
        size = 128;
      }
      items.push(item);
      size += cost;
    }
    const batch = pending();
    if (batch) return batch;
  }
  return undefined;
};

/** The model selects existing evidence. It never authors replacement facts or controls scope, time or lineage. */
export const reflect = async (database: DatabaseSync, ask: BrainAsk, reflector: string, log: Batch): Promise<void> => {
  const { project, scope, items } = log;
  if (!currentMemoryProject(database, project)) return;
  const excluded = forgottenEvidence(database, project, true);
  const retired = retiredEvidence(database, project, true);
  if (items.some(item => excluded(item.text, true) || excluded(item.topic, true) || retired(item.text, item.happened_at) || retired(item.topic, item.happened_at))) return;
  const prompt = reflectorPrompt(items.map((item) => ({ id: item.id, priority: item.priority, at: item.happened_at, topic: redactSecrets(item.topic), text: redactSecrets(item.text) })), 0);
  const answer = await ask(reflector, `${reflectorSystem}\nAll notes are [${project === null ? "general" : "project"}].`, prompt);
  const notes = parseNotes(redactSecrets(answer));
  if (!notes) throw new UnreadableNotes();
  const byId = new Map(items.map((item) => [item.id, item]));
  const used = new Set<number>();
  const merges: Item[][] = [];
  for (const note of notes) {
    if (note.general !== (project === null) || note.from.length < 2) throw new UnreadableNotes();
    const group = note.from.map((id) => {
      const item = byId.get(id);
      if (!item || used.has(id) || item.priority !== note.priority || item.priority === "high") throw new UnreadableNotes();
      used.add(id);
      return item;
    });
    const keep = group[0]!;
    const keys = needsExactFact(keep.text) ? [] : factKeys(keep.text);
    if (group.some(item => item.project !== project || item.text_hash !== keep.text_hash &&
      (needsExactFact(item.text) || !factKeys(item.text).some(key => keys.includes(key))))) throw new UnreadableNotes();
    if (keep.topic !== note.topic || keep.text !== note.text || keep.happened_at.slice(0, 16) !== note.at?.slice(0, 16)) throw new UnreadableNotes();
    if (keep.priority === "low" && group.some((item) => item.happened_at > keep.happened_at)) throw new UnreadableNotes();
    merges.push(group);
  }
  if (!merges.length) return;
  inOneStep(database, () => {
    if (!currentMemoryProject(database, project)) return;
    const current = database.prepare(`${evidence} AND id = ?`);
    if (items.some((item) => JSON.stringify(current.get(project, scope, item.id)) !== JSON.stringify(item))) return;
    const update = database.prepare("UPDATE memory_items SET agent_ids_json = ?, sources_json = ?, origin = 'reflector' WHERE id = ? AND project IS ? AND state = 'active' AND priority != 'high'");
    const remove = database.prepare("DELETE FROM memory_items WHERE id = ? AND project IS ? AND state = 'active' AND priority != 'high'");
    for (const group of merges) {
      const { agents, sources } = lineage(group);
      if (update.run(agents, sources, group[0]!.id, project).changes !== 1) throw new UnreadableNotes();
      for (const item of group.slice(1)) if (remove.run(item.id, project).changes !== 1) throw new UnreadableNotes();
    }
    database.prepare("UPDATE memory_sessions SET snapshot_text = NULL WHERE project IS ? OR ? IS NULL").run(project, project);
  });
};

// Provider outages and failures of a different batch never spend this retry allowance.
const unreadable = new WeakMap<DatabaseSync, { key: string; count: number }>();

/**
 * One pass of Brain's background work: let old turns go, then, unless backing
 * off or past the owner's daily spend, read ready sessions one after another
 * until PASS_MS is spent, rewriting a log that grew too long after each, and
 * read on in a running backfill. Nothing on a model call waits on this.
 */
export const runMemoryOnce = async (database: DatabaseSync, unheld: BrainAsk, now = new Date()): Promise<void> => {
  // A connected service's backfill may reach 90 days back, so its queued items keep that long.
  database.prepare("DELETE FROM memory_turns WHERE at < CASE WHEN agent_id = ? THEN ? ELSE ? END").run(servicesAgentId, new Date(now.getTime() - 91 * 86_400_000).toISOString(), new Date(now.getTime() - keepTurnsMs).toISOString());
  // SAFETY: the one row of memory_state.
  const state = database.prepare("SELECT backoff_until, failures FROM memory_state WHERE singleton = 1").get() as { backoff_until: string | null; failures: number };
  if (state.backoff_until !== null && state.backoff_until > now.toISOString()) return;
  const limit = trustAmount(database, "memory_spend");
  const canSpend = (): boolean => limit === undefined || memorySpentToday(database, now) < limit;
  // A call that goes out ends a spend hold.
  const ask = spendGate(database, (...call) => { database.prepare("UPDATE memory_state SET last_error_kind = NULL WHERE last_error_kind = 'spend_held'").run(); return unheld(...call); },
    () => limit === undefined ? undefined : limit - memorySpentToday(database, now));
  // A session read in this pass is not read again in it, as a session that moved projects keeps turns for the next pass.
  const tried: string[] = [];
  // SAFETY: one aggregate row.
  const readyQuery = database.prepare("SELECT session_hash FROM memory_turns WHERE session_hash NOT IN (SELECT value FROM json_each(?)) GROUP BY session_hash HAVING sum(tokens) >= ? OR max(at) <= ? ORDER BY min(at) LIMIT 1");
  const nextReady = () => readyQuery.get(JSON.stringify(tried), observeTokens, new Date(now.getTime() - quietMs).toISOString()) as { session_hash: string } | undefined;
  let ready = nextReady();
  const backfilling = backfillRunning(database);
  if (ready === undefined && grownLog(database) === undefined && !backfilling) return;
  let doing: "pick" | "observe" | "backfill" | "reflect" = "pick";
  let skip = false;
  try {
    const models = await pickMemoryModels(database, memoryProbe(ask));
    if (models === undefined) throw new NoMemoryModel();
    const write: ObserveTurns = async (turns, project, done, current, source, scope) => {
      try {
        await observeTurns(database, ask, models.observer, now, turns, project, done, current, scope);
        unreadable.delete(database);
      } catch (error) {
        if (error instanceof UnreadableNotes && current()) {
          const key = sha256(JSON.stringify([doing, source, project, scope, turns]));
          const previous = unreadable.get(database);
          const count = previous?.key === key ? previous.count + 1 : 1;
          if (count < 3) unreadable.set(database, { key, count });
          else {
            inOneStep(database, () => { if (current()) { done(); skip = true; } });
            unreadable.delete(database);
          }
        }
        throw error;
      }
    };
    // A log that grew too long is rewritten before the next session adds to it.
    const rewriteGrown = async () => {
      const grown = grownLog(database);
      if (grown === undefined) return;
      doing = "reflect";
      try { await reflect(database, ask, models.reflector, grown); }
      catch (error) {
        if (error instanceof SpendReached) throw error;
        // Only a proven pre-dispatch failure can safely enter the runner's backoff.
        if (error instanceof OutboundTransportError && error.dispatch === "not_sent") throw error;
        console.error(JSON.stringify({ event: "memory_runner_failed", doing, kind: error instanceof UnreadableNotes ? "unreadable_notes" : "reflection_failed" }));
      }
      database.prepare("INSERT INTO memory_reflected (revision) VALUES (?) ON CONFLICT DO NOTHING").run(grown.revision);
    };
    for (const end = Date.now() + PASS_MS; ready !== undefined && Date.now() < end; ready = nextReady()) {
      doing = "observe";
      tried.push(ready.session_hash);
      await observe(database, ready.session_hash, write);
      await rewriteGrown();
    }
    if (backfilling && canSpend()) { doing = "backfill"; await runBackfill(database, write, canSpend, observeTokens); }
    await rewriteGrown();
    // A pass with no call leaves a spend hold standing.
    database.prepare("UPDATE memory_state SET failures = 0, backoff_until = NULL, last_error_kind = CASE last_error_kind WHEN 'spend_held' THEN 'spend_held' END WHERE singleton = 1").run();
  } catch (error) {
    if (error instanceof SpendReached) {
      // Once per hold, not once a minute: only a call that goes out ends it. A cut answer is held by the next pass, which knows the amounts.
      if (error.neededCents !== undefined && database.prepare("UPDATE memory_state SET last_error_kind = 'spend_held' WHERE singleton = 1 AND last_error_kind IS NOT 'spend_held'").run().changes === 1)
        console.error(JSON.stringify({ event: "memory_spend_held", doing, neededCents: Number(error.neededCents.toFixed(4)), leftCents: Number(error.leftCents!.toFixed(4)) }));
      return;
    }
    const failures = state.failures + 1;
    const kind = error instanceof BrainCallFailed ? `status_${error.status}` : error instanceof UnreadableNotes ? "unreadable_notes" : error instanceof NoMemoryModel ? "no_model" : error instanceof OutboundTransportError ? "unreachable" : "internal";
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
