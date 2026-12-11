import { execFile } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { createZstdDecompress } from "node:zlib";
import { openForeignReadOnly } from "../persistence/foreign-database.js";
import { harnessNotes, promptMarker, sessionMarker } from "./memory-mode.js";
import { redactSecrets } from "./memory-redact.js";

/** One person message from past history, with every answer text that followed it. */
export interface PastTurn { readonly at: string; readonly user: string; readonly assistant: string }
/** One past session as live capture would have seen it: the person's words and the answer text only. */
export interface PastSession {
  readonly sessionId: string | undefined;
  readonly folder: string | undefined;
  /** Another agent's helper session, not the person's own. Never read. */
  readonly helper: boolean;
  /** The person used a [private] or [no memory] marker somewhere in it. */
  readonly marked: boolean;
  readonly end?: string | undefined;
  readonly turns: readonly PastTurn[];
}

/** Where each harness keeps its history on this Mac. Read only; nothing here ever writes there. */
export interface PastHomes { readonly claude: string; readonly codex: string; readonly opencode: string }
export const pastHomes = (): PastHomes => ({
  claude: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
  codex: process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  opencode: join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "opencode.db"),
});

type Loose = { readonly [key: string]: unknown };
const isLoose = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const textIn = (content: unknown, types: readonly string[]): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.flatMap((part) => isLoose(part) && types.includes(String(part.type)) && typeof part.text === "string" ? [part.text] : []).join("\n") : "";
const isoOf = (value: unknown): string | undefined => {
  const at = typeof value === "number" ? new Date(value) : typeof value === "string" ? new Date(value) : undefined;
  return at === undefined || Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};
const codexInstructions = /^#\s*AGENTS\.md instructions\b/i;

/** Builds turns as live capture keeps them: a person message opens one, and answer text after it joins it. */
export type HistoryEvent = { who: "person" | "agent" | "tool"; text: string; name?: string; args?: string; paths?: string[]; at?: string | undefined };
const turnBuilder = (events?: HistoryEvent[]) => {
  const turns: PastTurn[] = [];
  let open: { at: string; user: string; answers: string[] } | undefined;
  let marked = false;
  let end: string | undefined;
  const close = (): void => { if (open !== undefined) turns.push({ at: open.at, user: open.user, assistant: open.answers.join("\n").trim() }); open = undefined; };
  return {
    person: (at: string | undefined, raw: string): void => {
      const text = raw.replace(harnessNotes, "").trim();
      if (sessionMarker.test(text) || promptMarker.test(text)) marked = true;
      if (at === undefined || text.length === 0) return;
      events?.push({ who: "person", text, at });
      end = at;
      close();
      open = { at, user: text, answers: [] };
    },
    answer: (text: string, at?: string): void => {
      if (open === undefined || !text.trim()) return;
      open.answers.push(text.trim());
      end = at ?? end;
      events?.push({ who: "agent", text, at });
    },
    tool: (part: Loose, at?: string): void => {
      if (!events || !open) return;
      const state = isLoose(part.state) ? part.state : part;
      const name = String(part.name ?? part.tool ?? "tool");
      const input = state.input ?? state.arguments ?? state.args ?? {};
      const fields = isLoose(input) ? input : typeof input === "string" ? parsed(input) : undefined;
      // Redact before JSON escaping obscures quoted secrets in commands and patches.
      const args = typeof input === "string" && !fields ? redactSecrets(input) : JSON.stringify(fields ?? input, (key, value) => {
        if (/(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|^pass)$/i.test(key)) return "[secret]";
        return typeof value === "string" ? redactSecrets(value) : value;
      });
      const paths = /edit|write|patch/i.test(name) ? [fields?.filePath, fields?.file_path, fields?.path].filter((p): p is string => typeof p === "string") : [];
      const patch = String(fields?.patchText ?? fields?.patch ?? (typeof input === "string" ? input : ""));
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) paths.push(match[1]!);
      events.push({ who: "tool", name, args, paths, text: typeof state.output === "string" ? state.output : "", at });
    },
    done: () => { close(); return { turns, marked, end }; },
  };
};

async function* linesOf(path: string) {
  const raw = createReadStream(path);
  const input = path.endsWith(".zst") ? raw.pipe(createZstdDecompress()) : raw;
  if (input !== raw) raw.on("error", (error) => input.destroy(error));
  try { yield* createInterface({ input, crlfDelay: Infinity }); }
  finally { input.destroy(); raw.destroy(); }
}
type AcceptSession = (id: string, folder: string) => boolean;
const parsed = (line: string): Loose | undefined => { try { const value: unknown = JSON.parse(line); return isLoose(value) ? value : undefined; } catch { return undefined; } };

/** A Claude Code transcript. Tool results, thinking, side chains, meta rows and its own notices are left out. */
export const readClaudeSession = async (path: string, events?: HistoryEvent[], accept?: AcceptSession): Promise<PastSession> => {
  const build = turnBuilder(events);
  let sessionId: string | undefined, folder: string | undefined;
  for await (const line of linesOf(path)) {
    const row = parsed(line);
    const message = row !== undefined && isLoose(row.message) ? row.message : undefined;
    if (row === undefined || message === undefined || row.isSidechain === true) continue;
    if (accept && typeof row.sessionId === "string" && sessionId !== undefined && sessionId !== row.sessionId) throw new Error("Mixed session identifiers");
    sessionId ??= typeof row.sessionId === "string" ? row.sessionId : undefined;
    if (typeof row.cwd === "string" && row.cwd !== folder) {
      if (accept && (!sessionId || !accept(sessionId, row.cwd))) throw new Error("Unrelated session");
      folder ??= row.cwd;
    }
    if (row.type === "user" && message.role === "user") {
      const said = message.content;
      const toolResult = Array.isArray(said) && said.some((part) => isLoose(part) && part.type === "tool_result");
      const byPerson = !isLoose(row.origin) || row.origin.kind === "human";
      if (byPerson && row.isMeta !== true && row.isCompactSummary !== true) build.person(toolResult ? undefined : isoOf(row.timestamp), textIn(said, ["text"]));
    } else if (row.type === "assistant" && row.isApiErrorMessage !== true && message.model !== "<synthetic>") {
      build.answer(textIn(message.content, ["text"]), isoOf(row.timestamp));
      if (Array.isArray(message.content)) for (const part of message.content) if (isLoose(part) && part.type === "tool_use") build.tool(part, isoOf(row.timestamp));
    }
  }
  return { sessionId, folder, helper: false, ...build.done() };
};

/** A Codex rollout, plain or compressed. Its own instruction and context messages, tools and reasoning are left out. */
export const readCodexSession = async (path: string, events?: HistoryEvent[], accept?: AcceptSession): Promise<PastSession> => {
  const build = turnBuilder(events);
  let sessionId: string | undefined, folder: string | undefined, helper = false;
  for await (const line of linesOf(path)) {
    if (!events && !line.includes("\"session_meta\"") && !line.includes("\"message\"") && !(accept && line.includes("\"turn_context\""))) continue;
    const row = parsed(line);
    const payload = row !== undefined && isLoose(row.payload) ? row.payload : undefined;
    if (row === undefined || payload === undefined) continue;
    if (row.type === "session_meta" || (accept && row.type === "turn_context")) {
      if (row.type === "session_meta") {
        if (accept && typeof payload.id === "string" && sessionId !== undefined && sessionId !== payload.id) throw new Error("Mixed session identifiers");
        sessionId ??= typeof payload.id === "string" ? payload.id : undefined;
        helper ||= isLoose(payload.source) && payload.source.subagent !== undefined;
      }
      if (typeof payload.cwd === "string" && payload.cwd !== folder) {
        if (accept && (!sessionId || !accept(sessionId, payload.cwd))) throw new Error("Unrelated session");
        folder ??= payload.cwd;
      }
    } else if (row.type === "response_item" && payload.type === "message") {
      if (payload.role === "user") { const text = textIn(payload.content, ["input_text"]); if (!codexInstructions.test(text.trim())) build.person(isoOf(row.timestamp), text); }
      else if (payload.role === "assistant") build.answer(textIn(payload.content, ["output_text"]), isoOf(row.timestamp));
    } else if (row.type === "response_item" && (payload.type === "function_call" || payload.type === "custom_tool_call")) build.tool(payload, isoOf(row.timestamp));
  }
  return { sessionId, folder, helper, ...build.done() };
};

/** OpenCode keeps sessions in one SQLite file in two layouts. */
const openOpenCode = openForeignReadOnly;
const tablesIn = (database: DatabaseSync): Set<string> => new Set((database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name));

/** Every top level OpenCode session, as table and id. Child sessions are another agent's helpers. */
export const listOpenCodeSessions = (path: string): { readonly table: "session" | "session_v2"; readonly id: string; readonly folder: string | undefined; readonly updated: number }[] => {
  if (!existsSync(path)) return [];
  const database = openOpenCode(path);
  try {
    const tables = tablesIn(database);
    return (["session", "session_v2"] as const).filter((table) => tables.has(table)).flatMap((table) =>
      // SAFETY: the named columns of OpenCode's session tables.
      (database.prepare(`SELECT id, directory, coalesce(time_updated, time_created) AS updated FROM ${table} WHERE parent_id IS NULL`).all() as { id: string; directory: string | null; updated: number }[])
        .map((row) => ({ table, id: row.id, folder: row.directory ?? undefined, updated: Number(row.updated) })));
  } finally { database.close(); }
};

export const readOpenCodeSession = (path: string, table: "session" | "session_v2", id: string, folder: string | undefined, events?: HistoryEvent[]): PastSession => {
  const build = turnBuilder(events);
  const database = openOpenCode(path);
  try {
    // SAFETY: text only, by message and role, in order: tool, reasoning, file and synthetic parts never leave SQLite.
    const rows = (table === "session"
      ? database.prepare("SELECT message.id AS message, message.time_created AS at, json_extract(message.data, '$.role') AS role, json_extract(part.data, '$.text') AS text FROM message JOIN part ON part.message_id = message.id WHERE message.session_id = ? AND json_extract(part.data, '$.type') = 'text' AND coalesce(json_extract(part.data, '$.synthetic'), 0) = 0 AND coalesce(json_extract(part.data, '$.ignored'), 0) = 0 ORDER BY message.time_created, message.id, part.id").all(id)
      : database.prepare("SELECT id AS message, time_created AS at, type AS role, CASE type WHEN 'user' THEN json_extract(data, '$.text') ELSE (SELECT group_concat(json_extract(item.value, '$.text'), char(10)) FROM json_each(data, '$.content') AS item WHERE json_extract(item.value, '$.type') = 'text') END AS text FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq").all(id)) as { message: string; at: number; role: string; text: string | null }[];
    for (let index = 0; index < rows.length;) {
      const first = rows[index]!;
      let text = "";
      for (; index < rows.length && rows[index]!.message === first.message; index += 1) text += `${text.length === 0 ? "" : "\n"}${rows[index]!.text ?? ""}`;
      if (first.role === "user") build.person(isoOf(Number(first.at)), text);
      else if (first.role === "assistant") build.answer(text, isoOf(Number(first.at)));
    }
    if (events) {
      const tools = table === "session"
        ? database.prepare("SELECT p.data, p.time_created AS at FROM part p JOIN message m ON m.id = p.message_id AND m.session_id = p.session_id WHERE p.session_id = ? AND json_extract(m.data,'$.role') = 'assistant' AND json_extract(p.data,'$.type') = 'tool' ORDER BY p.time_created, p.id").all(id)
        : database.prepare("SELECT item.value AS data, m.time_created AS at FROM session_message m, json_each(m.data,'$.content') item WHERE m.session_id = ? AND m.type = 'assistant' AND item.type = 'object' AND json_extract(item.value,'$.type') IN ('tool','tool-call','tool_use') ORDER BY m.seq").all(id);
      for (const tool of tools) {
        const part = parsed(String(tool.data));
        if (part && !part.ignored && !part.synthetic) build.tool(part, isoOf(Number(tool.at)));
      }
      events.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
    }
  } finally { database.close(); }
  return { sessionId: id, folder, helper: false, ...build.done() };
};

/* Dating a notes file. Git's own blame gives each line the time it last changed; lines git does
   not hold yet, and files outside git, take the file's modified time. Only a git found at a fixed
   install place runs, never the system shim that may ask to install tools. */
const gitPlaces = ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/Library/Developer/CommandLineTools/usr/bin/git"];
const gitBinary = (): string | undefined => gitPlaces.find((place) => { try { return statSync(place).isFile(); } catch { return false; } });
const blame = (git: string, file: string): Promise<string | undefined> => new Promise((done) => {
  execFile(git, ["--no-optional-locks", "blame", "--line-porcelain", "--", file], { cwd: dirname(file), timeout: 15_000, maxBuffer: 64 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", HOME: homedir(), GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } }, (error, stdout) => done(error === null ? stdout : undefined));
});

/** A notes file as dated groups of lines, oldest first. Each group is one turn for the observer. */
export const readNotesFile = async (path: string, label: string): Promise<PastTurn[]> => {
  const text = await readFile(path, "utf8");
  const changed = statSync(path).mtime.toISOString();
  const git = gitBinary();
  const blamed = git === undefined ? undefined : await blame(git, path);
  const dated: { at: string; line: string }[] = [];
  if (blamed !== undefined) {
    let at = changed, committed = true;
    for (const line of blamed.split("\n")) {
      if (/^[0-9a-f]{40} /.test(line)) committed = !/^0{40} /.test(line);
      else if (line.startsWith("author-time ")) at = committed ? new Date(Number(line.slice(12)) * 1000).toISOString() : changed;
      else if (line.startsWith("\t")) dated.push({ at: committed ? at : changed, line: line.slice(1) });
    }
  } else for (const line of text.split("\n")) dated.push({ at: changed, line });
  const groups = new Map<string, string[]>();
  for (const { at, line } of dated) if (line.trim().length > 0) groups.set(at, [...groups.get(at) ?? [], line]);
  return [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([at, lines]) => ({ at, user: `The person's ${label} says:\n${lines.join("\n")}`, assistant: "" }));
};
