import { existsSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { memoryAgentId, roughTokens, sha256 } from "../persistence/memory-store.js";
import { listOpenCodeSessions, readClaudeSession, readCodexSession, readNotesFile, readOpenCodeSession, type PastHomes, type PastSession, type PastTurn } from "./memory-backfill-read.js";
import { projectKeyOf, worktreeRootOf } from "./memory-project.js";

/** One session or notes file found on this Mac, without any of its text. */
export interface PastSource {
  readonly kind: "session" | "notes";
  readonly agentId: string;
  /** A file path, or for OpenCode its database path, table and session id. */
  readonly locator: string;
  readonly folder: string | undefined;
  readonly sessionHash: string | undefined;
  /** Notes that hold in every project. */
  readonly general: boolean;
}

export const sourceKeyOf = (source: Pick<PastSource, "kind" | "locator">): string => sha256(`${source.kind}\u0000${source.locator}`);
/** What the observer is told a notes file is, from where it lies. */
export const notesLabelOf = (agentId: string, path: string, general: boolean): string =>
  /\/projects\/[^/]+\/memory\//.test(path) ? "Claude Code memory file" : /\/memories\//.test(path) && agentId === "codex" ? "Codex memory file" : `${basename(path)} file${general ? " for every project" : ""}`;
export const turnTokens = (turn: PastTurn): number => roughTokens(turn.user) + roughTokens(turn.assistant);

/** Splits turns into observer batches as live capture does: a batch closes once it holds the batch size, never between two turns of the same time. */
export const batchesOf = (turns: readonly PastTurn[], batchTokens: number): PastTurn[][] => {
  const batches: PastTurn[][] = [];
  let current: PastTurn[] = [], tokens = 0;
  for (const turn of turns) {
    if (current.length > 0 && tokens >= batchTokens && current.at(-1)!.at !== turn.at) { batches.push(current); current = []; tokens = 0; }
    current.push(turn);
    tokens += turnTokens(turn);
  }
  if (current.length > 0) batches.push(current);
  return batches;
};

/**
 * The turns live learning did not already cover. Connect keeps when it first saw each session;
 * the person message open at that moment and every later one went through live capture, so
 * only the turns before it are left. A session Brain made, a private one, or one seen before
 * Connect kept that time is left out whole.
 */
export const notLive = (database: DatabaseSync, sessionHash: string | undefined, turns: readonly PastTurn[]): readonly PastTurn[] => {
  if (sessionHash === undefined) return turns;
  // SAFETY: one primary key row of memory_sessions with the named columns.
  const row = database.prepare("SELECT agent_id, mode, first_seen_at FROM memory_sessions WHERE session_hash = ?").get(sessionHash) as { agent_id: string; mode: string | null; first_seen_at: string | null } | undefined;
  if (row === undefined) return turns;
  if (row.agent_id === memoryAgentId || row.mode === "private" || row.first_seen_at === null) return [];
  let open = -1;
  turns.forEach((turn, index) => { if (turn.at <= row.first_seen_at!) open = index; });
  return open < 0 ? [] : turns.slice(0, open);
};

/** Reads one found source again, as the observer will see it. */
export const readPastSource = async (source: Pick<PastSource, "kind" | "agentId" | "locator" | "folder" | "general">): Promise<PastSession> => {
  if (source.kind === "notes") return { sessionId: undefined, folder: source.folder, helper: false, marked: false, turns: await readNotesFile(source.locator, notesLabelOf(source.agentId, source.locator, source.general)) };
  if (source.agentId === "claude-code") return readClaudeSession(source.locator);
  if (source.agentId === "codex") return readCodexSession(source.locator);
  const [path, place] = [source.locator.slice(0, source.locator.lastIndexOf("#")), source.locator.slice(source.locator.lastIndexOf("#") + 1)];
  const [table, id] = [place.slice(0, place.indexOf(":")), place.slice(place.indexOf(":") + 1)];
  return readOpenCodeSession(path, table === "session_v2" ? "session_v2" : "session", id, source.folder);
};

export const entries = async (folder: string): Promise<{ name: string; file: boolean; folder: boolean }[]> => {
  try { return (await readdir(folder, { withFileTypes: true })).map((entry) => ({ name: entry.name, file: entry.isFile(), folder: entry.isDirectory() })); } catch { return []; }
};
export const walk = async (folder: string, keep: (name: string) => boolean): Promise<string[]> => {
  const found: string[] = [];
  for (const entry of await entries(folder)) {
    if (entry.folder) found.push(...await walk(join(folder, entry.name), keep));
    else if (entry.file && keep(entry.name)) found.push(join(folder, entry.name));
  }
  return found;
};
const sizeOf = (path: string): number => { try { return statSync(path).size; } catch { return -1; } };
const changedOf = (path: string): number => { try { return Math.trunc(statSync(path).mtimeMs); } catch { return -1; } };
const notesNames = [["AGENTS.md", "codex"], ["CLAUDE.md", "claude-code"], ["CLAUDE.local.md", "claude-code"], [join(".claude", "CLAUDE.md"), "claude-code"]] as const;

type Previous = { source_key: string; size: number; folder: string | null; first_at: string; last_at: string; turns: number; tokens: number; chunks: number; skip: string | null; session_hash: string | null };

/**
 * Finds every past session and notes file of Claude Code, Codex and OpenCode on this Mac and
 * keeps, per source, only counts, times, the project and the agent. A session file the same size
 * as last time is not read again. Nothing is sent anywhere and no text is kept.
 */
export const scanPastHistory = async (database: DatabaseSync, homes: PastHomes, batchTokens: number): Promise<{ readonly unreadable: number }> => {
  // SAFETY: the named columns of memory_backfill_sources.
  const previous = new Map((database.prepare("SELECT source_key, size, folder, first_at, last_at, turns, tokens, chunks, skip, session_hash FROM memory_backfill_sources").all() as Previous[]).map((row) => [row.source_key, row]));
  const rows: { source: PastSource; size: number; firstAt: string; lastAt: string; turns: number; tokens: number; chunks: number; skip: "marked" | "live" | null }[] = [];
  const folders = new Set<string>();
  let unreadable = 0;
  const count = (source: PastSource, size: number, session: PastSession): void => {
    if (session.helper || session.turns.length === 0) return;
    const left = notLive(database, source.sessionHash, session.turns);
    const skip = session.marked ? "marked" : left.length === 0 ? "live" : null;
    const counted = skip === null ? left : session.turns;
    rows.push({ source, size, firstAt: counted[0]!.at, lastAt: counted.at(-1)!.at, turns: counted.length, tokens: counted.reduce((sum, turn) => sum + turnTokens(turn), 0), chunks: batchesOf(counted, batchTokens).length, skip });
  };
  const session = async (agentId: string, locator: string, size: number, read: () => Promise<PastSession> | PastSession, folderHint?: string): Promise<string | undefined> => {
    const key = sourceKeyOf({ kind: "session", locator });
    const kept = previous.get(key);
    if (kept !== undefined && kept.size === size) {
      if (kept.folder !== null) folders.add(kept.folder);
      rows.push({ source: { kind: "session", agentId, locator, folder: kept.folder ?? undefined, sessionHash: kept.session_hash ?? undefined, general: false }, size, firstAt: kept.first_at, lastAt: kept.last_at, turns: kept.turns, tokens: kept.tokens, chunks: kept.chunks, skip: kept.skip as "marked" | "live" | null });
      return kept.folder ?? undefined;
    }
    try {
      const past = await read();
      const folder = past.folder ?? folderHint;
      if (folder !== undefined) folders.add(folder);
      count({ kind: "session", agentId, locator, folder, sessionHash: past.sessionId === undefined ? undefined : sha256(past.sessionId), general: false }, size, past);
      return folder;
    } catch { unreadable += 1; return undefined; }
  };
  const notes = async (agentId: string, path: string, folder: string | undefined): Promise<void> => {
    const source: PastSource = { kind: "notes", agentId, locator: path, folder, sessionHash: undefined, general: folder === undefined };
    try { count(source, changedOf(path), await readPastSource(source)); } catch { unreadable += 1; }
  };

  for (const project of await entries(join(homes.claude, "projects"))) {
    if (!project.folder) continue;
    const place = join(homes.claude, "projects", project.name);
    let folder: string | undefined;
    for (const file of await entries(place)) if (file.file && file.name.endsWith(".jsonl")) folder = await session("claude-code", join(place, file.name), sizeOf(join(place, file.name)), () => readClaudeSession(join(place, file.name))) ?? folder;
    // Claude Code's memory folder belongs to the folder its sessions ran in; without one it has no project to go to.
    if (folder !== undefined) for (const file of await walk(join(place, "memory"), (name) => name.endsWith(".md"))) await notes("claude-code", file, folder);
  }
  for (const file of await walk(join(homes.codex, "sessions"), (name) => /^rollout-.*\.jsonl(\.zst)?$/.test(name))) await session("codex", file, sizeOf(file), () => readCodexSession(file));
  let openCode: ReturnType<typeof listOpenCodeSessions> = [];
  try { openCode = listOpenCodeSessions(homes.opencode); } catch { unreadable += 1; }
  for (const found of openCode) {
    await session("opencode", `${homes.opencode}#${found.table}:${found.id}`, found.updated, () => readOpenCodeSession(homes.opencode, found.table, found.id, found.folder), found.folder);
    await new Promise((next) => setImmediate(next));
  }

  // Notes files in every folder a session ran in and at the top of its worktree; the same text in two worktrees is read once.
  const places = new Set([...folders].filter((folder) => existsSync(folder)).flatMap((folder) => [folder, worktreeRootOf(folder) ?? folder]));
  const seen = new Set<string>();
  for (const place of places) for (const [name, agentId] of notesNames) {
    const path = join(place, name);
    if (!existsSync(path)) continue;
    let text: string;
    try { text = await readFile(path, "utf8"); } catch { unreadable += 1; continue; }
    const same = `${projectKeyOf(place)}\u0000${sha256(text)}`;
    if (seen.has(same)) continue;
    seen.add(same);
    await notes(agentId, path, place);
  }
  for (const [path, agentId] of [[join(homes.claude, "CLAUDE.md"), "claude-code"], [join(homes.codex, "AGENTS.md"), "codex"]] as const) if (existsSync(path)) await notes(agentId, path, undefined);
  for (const path of await walk(join(homes.codex, "memories"), (name) => name.endsWith(".md"))) await notes("codex", path, undefined);

  const keys = new Set<string>();
  database.exec("BEGIN IMMEDIATE");
  try {
    const upsert = database.prepare(`INSERT INTO memory_backfill_sources (source_key, kind, agent_id, locator, session_hash, folder, project, folder_gone, first_at, last_at, turns, tokens, chunks, size, skip, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting')
      ON CONFLICT (source_key) DO UPDATE SET agent_id = excluded.agent_id, session_hash = excluded.session_hash, folder = excluded.folder, project = excluded.project, folder_gone = excluded.folder_gone,
        first_at = excluded.first_at, last_at = excluded.last_at, turns = excluded.turns, tokens = excluded.tokens, chunks = excluded.chunks, size = excluded.size, skip = excluded.skip,
        state = CASE WHEN memory_backfill_sources.done_at IS NOT NULL AND memory_backfill_sources.done_at >= excluded.last_at THEN 'done' ELSE 'waiting' END`);
    for (const row of rows) {
      const key = sourceKeyOf(row.source);
      if (keys.has(key)) continue;
      keys.add(key);
      const folder = row.source.folder;
      upsert.run(key, row.source.kind, row.source.agentId, row.source.locator, row.source.sessionHash ?? null, folder ?? null, row.source.general || folder === undefined ? null : projectKeyOf(folder) ?? (existsSync(folder) ? null : folder), folder !== undefined && !existsSync(folder) ? 1 : 0, row.firstAt, row.lastAt, row.turns, row.tokens, row.chunks, row.size, row.skip);
    }
    for (const key of previous.keys()) if (!keys.has(key)) database.prepare("DELETE FROM memory_backfill_sources WHERE source_key = ?").run(key);
    database.exec("COMMIT");
  } catch (error) { try { database.exec("ROLLBACK"); } catch { /* already ended */ } throw error; }
  return { unreadable };
};
