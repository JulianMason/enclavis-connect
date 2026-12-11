import type { DatabaseSync } from "node:sqlite";
import type { MemoryChangeV1 } from "../../contracts/memory-types.js";
import { sha256 } from "../persistence/memory-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import type { HistoryEvent } from "./memory-backfill-read.js";
import { projectKeyOf } from "./memory-project.js";
import { redactSecrets } from "./memory-redact.js";
import { history, notice, visibleSession } from "./session-history.js";
import { sessionProjects } from "./session-settings.js";
import { writeClaudeSession } from "./session-write-claude.js";
import { writeOpenCodeSession } from "./session-write-opencode.js";
import { writePiSession } from "./session-write-pi.js";

export interface ImportedTool { readonly id: string; readonly name: string; readonly args: Record<string, unknown>; readonly result: string }
/** One person message, or one run of agent text and tool calls. Text is redacted; why notes are labelled plain text. */
export interface ImportStep { readonly who: "person" | "agent"; readonly at: string; readonly texts: string[]; readonly tools: ImportedTool[] }
/** A past session as every writer takes it: source harness and id, its folder, a title and the steps. */
export interface ImportedSession { readonly from: string; readonly session: string; readonly folder: string; readonly title: string; readonly steps: readonly ImportStep[] }
export interface WrittenSession { readonly session: string; readonly path: string; readonly resume: string }

const writers = { "claude-code": writeClaudeSession, opencode: writeOpenCodeSession, pi: writePiSession };
const safeName = (text: string, fallback: string) => text.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || fallback;
const argsOf = (raw: string): Record<string, unknown> => {
  try { const value: unknown = JSON.parse(raw); if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>; } catch { /* plain text arguments */ }
  return raw ? { input: raw } : {};
};

/** The notice comes first, once: a session imported before already opens with it. Each why note joins the agent run
 *  it explains; text after a tool call opens a new run. */
const stepsOf = (events: readonly HistoryEvent[], from: string): ImportStep[] => {
  let at = events.find((event) => event.at)?.at ?? new Date().toISOString();
  const steps: ImportStep[] = [{ who: "person", at, texts: [notice], tools: [] }];
  const first = events.findIndex((event) => event.who === "person");
  for (const [index, event] of events.entries()) {
    at = event.at ?? at;
    if (event.who === "person") { if (index !== first || event.text.trim() !== notice) steps.push({ who: "person", at, texts: [redactSecrets(event.text)], tools: [] }); continue; }
    let step = steps.at(-1)!;
    if (step.who === "person" || (event.who !== "tool" && step.tools.length > 0)) steps.push(step = { who: "agent", at, texts: [], tools: [] });
    if (event.who === "tool") step.tools.push({ id: safeName(event.id ?? "", `call_${index}`), name: safeName(event.name ?? "", "tool"), args: argsOf(redactSecrets(event.args ?? "")), result: redactSecrets(event.text) });
    else step.texts.push(event.who === "why" ? `Why (reasoning from the earlier ${from} session): ${redactSecrets(event.text)}` : redactSecrets(event.text));
  }
  return steps;
};

/** Copies one past session from a project with session reading on into another harness. Each try lands in session_reads. */
export async function importSession(db: DatabaseSync, input: Extract<MemoryChangeV1, { readonly op: "import" }>): Promise<{ error?: string; data?: WrittenSession & { harness: string } }> {
  const finish = (label: string, data?: WrittenSession & { harness: string }) => {
    db.prepare("INSERT INTO session_reads(at, attachment, agent, action, label, refused) VALUES (?, 'owner', 'owner', 'import_session', ?, ?)").run(new Date().toISOString(), label, data ? 0 : 1);
    projectionChanged(db);
    return data ? { data } : { error: label };
  };
  const write = writers[input.to];
  if (!sessionProjects(db).includes(input.project)) return finish("Session reading is off or unavailable for this project.");
  for await (const source of history(input.from, true)) {
    if (!source) continue;
    const { past } = source;
    if (!past.sessionId || (past.sessionId !== input.session && sha256(`${source.agent}:${past.sessionId}`) !== input.session)) continue;
    if (!past.folder || past.marked || past.helper || !past.turns.length || projectKeyOf(past.folder) !== input.project || !visibleSession(db, sha256(past.sessionId))) break;
    const title = redactSecrets((past.turns.find((turn) => turn.user.trim() !== notice) ?? past.turns[0]!).user).replace(/\s+/g, " ").trim().slice(0, 80);
    try {
      const written = await write({ from: source.agent, session: past.sessionId, folder: past.folder, title, steps: stepsOf(source.events, source.agent) });
      return finish(`Imported ${source.agent} session into ${input.to}: ${title}`, { harness: input.to, ...written });
    } catch { return finish(`Could not write the session into ${input.to}.`); }
  }
  return finish("This session is unavailable in your project.");
}
