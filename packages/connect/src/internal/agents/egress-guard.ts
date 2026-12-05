/**
 * What may leave this daemon on its way to an attached agent.
 *
 * Connect exists to hold the owner's key so an agent never sees it. An upstream
 * that echoes the request it received, whether by a debugging setting, a fault
 * or by design, would hand that key back through Connect and undo the whole
 * arrangement. So nothing an upstream says is passed on unread: the answer is
 * searched for the key first, and a call that carries it is broken rather than
 * delivered.
 */

/**
 * Below this length a value is too common to search for without matching
 * ordinary text.
 *
 * The two mistakes are not equal. A search that matches ordinary text breaks
 * one call; a search that misses hands over a credential for good. So this is
 * short enough to cover anything a provider would call a key, and no shorter.
 */
const shortestSearchableSecret = 8;

/** The most characters one character can become when it is written as an escape. */
const escapeExpansion = 6;

/** The longest unfinished line kept while looking for the end of a stream. */
const longestPendingLine = 8192;

/**
 * The same text with its escapes undone.
 *
 * An upstream can write the owner's key so that no byte of it appears in the
 * answer, as `sk-...` or as `s\k-...`, and the agent's own JSON reader
 * puts it back together. A search of the bytes alone would pass that answer
 * straight through, so the escaped reading is searched as well.
 */
export const unwrapped = (text: string): string => {
  if (!text.includes("\\")) return text;
  let out = "";
  for (let at = 0; at < text.length; at += 1) {
    if (text[at] !== "\\") { out += text[at]; continue; }
    const next = text[at + 1];
    if (next === undefined) break;
    if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(at + 2, at + 6))) {
      out += String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 6), 16));
      at += 5;
      continue;
    }
    // Every other escape stands for the character written after it. Dropping
    // the backslash is enough to read what the agent will read.
    out += next;
    at += 1;
  }
  return out;
};

const holds = (text: string, secret: string): boolean => text.includes(secret) || unwrapped(text).includes(secret);

/**
 * Whether one line of a stream says the answer is finished.
 *
 * The words alone are not enough. A model asked to write about these protocols
 * will put `[DONE]` or `message_stop` in its own text, and treating that as the
 * end would cut the answer off and call it whole. So the line must be the
 * protocol's own event: a data line that is exactly the end marker, or a data
 * or event line naming the finishing type outside any quoted text.
 */
const saysComplete = (line: string): boolean => {
  const value = line.trim();
  if (value === "data: [DONE]" || value === "data:[DONE]") return true;
  if (!value.startsWith("data:") && !value.startsWith("event:")) return false;
  if (/^event: (response\.completed|response\.incomplete|response\.failed|message_stop|transcript\.text\.done|image_edit\.completed|image_generation\.completed|interaction\.completed)$/.test(value)) return true;
  return /"type"\s*:\s*"(response\.completed|response\.incomplete|response\.failed|message_stop|transcript\.text\.done|image_edit\.completed|image_generation\.completed)"/.test(value)
    || /"event_type"\s*:\s*"interaction\.completed"/.test(value)
    || /"finishReason"\s*:\s*"[A-Z_]+"/.test(value);
};

export interface StreamGuard {
  /** False when these bytes carry the owner's key. The caller must not pass them on. */
  accepts(bytes: Buffer): boolean;
  /** True once the upstream has said the answer is whole. */
  complete(): boolean;
}

export const createStreamGuard = (secret: string | undefined): StreamGuard => {
  const needle = secret !== undefined && secret.length >= shortestSearchableSecret ? secret : undefined;
  // A key can be split across two network reads, so each read is searched
  // together with the tail of the one before it. The tail is long enough to
  // hold the key written entirely as escapes, because that is the longest
  // shape the same key can take.
  const carrySize = needle === undefined ? 0 : needle.length * escapeExpansion;
  let carry = "";
  let pending = "";
  let finished = false;
  return {
    accepts: (bytes) => {
      const text = bytes.toString("utf8");
      const lines = (pending + text).split("\n");
      pending = (lines.pop() ?? "").slice(-longestPendingLine);
      if (!finished) for (const line of lines) if (saysComplete(line)) { finished = true; break; }
      if (needle === undefined) return true;
      const window = carry + text;
      carry = window.slice(Math.max(0, window.length - carrySize));
      return !holds(window, needle);
    },
    complete: () => finished,
  };
};

/** Whether a whole answer already in hand carries the owner's key. */
export const carriesSecret = (body: string, secret: string | undefined): boolean =>
  secret !== undefined && secret.length >= shortestSearchableSecret && holds(body, secret);

/**
 * The one content type this answer may be given, or nothing.
 *
 * The type is chosen from a fixed list rather than copied, because a type an
 * upstream chooses is a type an upstream controls, and a browser told to treat
 * an answer as a page would run whatever the upstream put in it.
 */
export const allowedContentType = (offered: string | undefined): string | undefined => {
  const media = (offered ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (media === "text/event-stream") return "text/event-stream";
  if (media === "application/json") return "application/json";
  return undefined;
};
