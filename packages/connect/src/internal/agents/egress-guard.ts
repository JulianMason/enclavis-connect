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

/** Below this length a value is too common to search for without matching ordinary text. */
const shortestSearchableSecret = 12;

/**
 * What the end of a whole streamed answer looks like.
 *
 * A stream that stops early and closes cleanly reads exactly like a complete
 * one, so an agent would treat half an answer as the whole answer. These are
 * the three ways the shapes Connect carries say they are finished.
 */
const completionMarkers = ["[DONE]", "response.completed", "message_stop"] as const;

export interface StreamGuard {
  /** False when these bytes carry the owner's key. The caller must not pass them on. */
  accepts(bytes: Buffer): boolean;
  /** True once the upstream has said the answer is whole. */
  complete(): boolean;
}

export const createStreamGuard = (secret: string | undefined): StreamGuard => {
  const needles = secret === undefined || secret.length < shortestSearchableSecret ? [] : [Buffer.from(secret, "utf8")];
  const markers = completionMarkers.map((marker) => Buffer.from(marker, "utf8"));
  // A key can be split across two network reads, so each read is searched
  // together with the tail of the one before it. Without that carry, a key
  // arriving in two pieces would pass a search of either piece.
  const carrySize = Math.max(0, ...[...needles, ...markers].map((needle) => needle.byteLength)) - 1;
  let carry = Buffer.alloc(0);
  let finished = false;
  return {
    accepts: (bytes) => {
      const window = carry.byteLength === 0 ? bytes : Buffer.concat([carry, bytes]);
      carry = carrySize <= 0 ? Buffer.alloc(0) : Buffer.from(window.subarray(Math.max(0, window.byteLength - carrySize)));
      if (!finished) for (const marker of markers) if (window.includes(marker)) { finished = true; break; }
      for (const needle of needles) if (window.includes(needle)) return false;
      return true;
    },
    complete: () => finished,
  };
};

/** Whether a whole answer already in hand carries the owner's key. */
export const carriesSecret = (body: string, secret: string | undefined): boolean =>
  secret !== undefined && secret.length >= shortestSearchableSecret && body.includes(secret);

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
