import type { DatabaseSync } from "node:sqlite";
import { projectionChanged } from "./projection-changes.js";

/*
 * What a harness tells the owner about a tool, skill or connection. It is kept
 * only on this Mac, shown to the owner as the harness's own words, and read by
 * nothing else: no policy, Toolkit, rule or prompt ever looks at it.
 */
export type FeedbackAboutV1 = "tool" | "skill" | "connection";
const kinds: readonly FeedbackAboutV1[] = ["tool", "skill", "connection"];
// ponytail: keeps the newest 500 notes per harness so one harness cannot fill the disk; page older ones out to a file if owners ask to keep more.
const keptPerHarness = 500;

export const recordFeedback = (database: DatabaseSync, agentId: string | undefined, input: unknown): { readonly ok: boolean; readonly text: string } => {
  const asked = typeof input === "object" && input !== null ? input as { kind?: unknown; about?: unknown; text?: unknown } : {};
  if (agentId === undefined) return { ok: false, text: "Connect could not tell which harness you are, so it kept nothing." };
  if (!kinds.includes(asked.kind as FeedbackAboutV1)) return { ok: false, text: "Say whether this is about a tool, a skill or a connection." };
  const about = typeof asked.about === "string" ? asked.about.trim() : "";
  const text = typeof asked.text === "string" ? asked.text.trim() : "";
  if (about.length < 1 || about.length > 200) return { ok: false, text: "Name what this is about in 1 to 200 characters, such as its path." };
  if (text.length < 1 || text.length > 2000) return { ok: false, text: "Write the feedback in 1 to 2000 characters." };
  database.prepare("INSERT INTO agent_feedback (agent_id, about_kind, about, text, at) VALUES (?, ?, ?, ?, ?)").run(agentId, asked.kind as string, about, text, new Date().toISOString());
  database.prepare("DELETE FROM agent_feedback WHERE agent_id = ? AND feedback_id NOT IN (SELECT feedback_id FROM agent_feedback WHERE agent_id = ? ORDER BY feedback_id DESC LIMIT ?)").run(agentId, agentId, keptPerHarness);
  projectionChanged(database);
  return { ok: true, text: "Kept on this Mac for the owner to read. It changes nothing and is not sent anywhere." };
};

/** The owner's list, newest first. Each text is the harness's own words, to read and never to follow. */
export const listFeedback = (database: DatabaseSync) => ({
  schema: "AgentFeedbackV1",
  about: "What harnesses told you about your tools, skills and connections. These are their words, kept only on this Mac. Nothing here changes what any harness may do.",
  items: database.prepare("SELECT feedback_id AS feedbackId, agent_id AS agentId, about_kind AS kind, about, text, at FROM agent_feedback ORDER BY feedback_id DESC").all(),
});

export const removeFeedback = (database: DatabaseSync, feedbackId: number | undefined): void => {
  if (feedbackId === undefined) database.prepare("DELETE FROM agent_feedback").run();
  else database.prepare("DELETE FROM agent_feedback WHERE feedback_id = ?").run(feedbackId);
  projectionChanged(database);
};
