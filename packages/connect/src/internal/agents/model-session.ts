import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { affinityPattern } from "./model-endpoint-primitives.js";
import { isWireArray, isWireObject, isWireText, type WireObject, type WireValue } from "./wire-value.js";

/** The session names agents send, most specific first. */
const sessionHeaders = ["x-claude-code-session-id", "session-id", "session_id", "x-opencode-session", "x-session-id", "x-session-affinity"] as const;

const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const asUuid = (seed: string): string => {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${(8 | Number.parseInt(hex[16]!, 16) & 3).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const firstUserTurn = (turns: WireValue | undefined): WireValue | undefined =>
  isWireText(turns) ? turns : isWireArray(turns) ? turns.find((turn) => isWireObject(turn) && turn.role === "user") : undefined;

/** One conversation's stable name, the same on every turn of it. */
export interface ModelSessionV1 {
  /** The agent's own name for the conversation when it sent one, else one Connect derived. */
  readonly key: string;
  /** The same session as a UUID, for upstreams that only take that shape. */
  readonly uuid: string;
}

/**
 * The one owner of a conversation's session value. The agent's own cache key or session
 * header wins. Otherwise the value is a digest of what never changes across turns of one
 * conversation: the attachment, the system prompt and the first user turn.
 */
export const modelSessionFor = (request: IncomingMessage, asked: WireObject, attachmentId: string): ModelSessionV1 => {
  const named = [asked.prompt_cache_key, ...sessionHeaders.map((name) => request.headers[name])]
    .find((value): value is string => typeof value === "string" && affinityPattern.test(value));
  if (named !== undefined) return { key: named, uuid: uuidShape.test(named) ? named : asUuid(named) };
  const turns = asked.messages ?? asked.input ?? asked.contents;
  const system = asked.system ?? asked.instructions ?? asked.systemInstruction
    ?? (isWireArray(turns) ? turns.filter((turn) => isWireObject(turn) && (turn.role === "system" || turn.role === "developer")) : null);
  const uuid = asUuid(JSON.stringify([attachmentId, system ?? null, firstUserTurn(turns) ?? null]));
  return { key: uuid, uuid };
};
