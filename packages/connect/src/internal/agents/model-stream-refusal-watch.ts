/**
 * Watches a streamed answer for the model saying it refused.
 *
 * A failure can arrive inside a tidy stream sent with a 200, so the status
 * alone does not say the agent was answered. The watcher only observes the
 * error markers shared by both supported dialects; it never alters bytes sent
 * to the agent.
 */
export const createModelStreamRefusalWatch = () => {
  let tail = "";
  let refused = false;

  return {
    read: (bytes: Buffer): void => {
      // SSE permits CRLF line endings. Normalize after joining the tail so a
      // CRLF split across network chunks is still one logical line.
      const text = (tail + bytes.toString("utf8")).replace(/\r\n/g, "\n");
      if (/^event:[ \t]*error[ \t]*$/m.test(text) || /"type"[ \t]*:[ \t]*"error"/.test(text)) refused = true;
      tail = text.slice(-64);
    },
    refused: (): boolean => refused,
  };
};
