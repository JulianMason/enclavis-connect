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

/**
 * Watches a native Responses stream until its protocol terminal event.
 *
 * This is deliberately separate from the broad refusal watcher: direct
 * Responses succeeds only on response.completed. A socket ending, or an
 * arbitrary terminal-looking payload, is not completion.
 */
export const createResponsesOutcomeWatch = () => {
  let pending = "";
  let outcome: "completed" | "refused" | undefined;

  const inspect = (block: string): "completed" | "refused" | undefined => {
    const data: string[] = [];
    const events: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      if (line.startsWith("event:")) events.push(line.slice(6).trim());
    }
    const names = data.flatMap((value) => {
      try {
        const parsed = JSON.parse(value) as { type?: unknown };
        return typeof parsed.type === "string" ? [parsed.type] : [];
      } catch { return [] as string[]; }
    });
    const failure = names.find((value) => value === "response.incomplete" || value === "response.failed" || value === "response.error" || value === "error");
    if (failure !== undefined) return "refused";
    const name = names.includes("response.completed") ? "response.completed" : events.find((value) => value === "response.completed" || value === "response.incomplete" || value === "response.failed" || value === "response.error" || value === "error");
    if (name === "response.completed") return "completed";
    if (name === "response.incomplete" || name === "response.failed" || name === "response.error" || name === "error") return "refused";
    return undefined;
  };

  return {
    read: (bytes: Buffer): void => {
      if (outcome !== undefined) return;
      pending = `${pending}${bytes.toString("utf8")}`.replace(/\r\n/g, "\n").replace(/\n(?=event:\s*response\.)/g, "\n\n");
      const frames = pending.split("\n\n");
      pending = frames.pop() ?? "";
      for (const frame of frames) {
        outcome = inspect(frame) ?? outcome;
        if (outcome !== undefined) break;
      }
    },
    finalize: (): void => {
      if (outcome === undefined && pending.length > 0) {
        outcome = inspect(pending) ?? outcome;
        pending = "";
      }
    },
    done: (): boolean => outcome !== undefined,
    succeeded: (): boolean => outcome === "completed",
    refused: (): boolean => outcome === "refused",
  };
};
