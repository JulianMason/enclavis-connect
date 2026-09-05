import { createIncrementalModelEventParser } from "./model-contract.js";

/**
 * Watches a streamed answer for the model saying it refused.
 *
 * A failure can arrive inside a tidy stream sent with a 200, so the status
 * alone does not say the agent was answered. The watcher only observes the
 * error markers shared by both supported dialects; it never alters bytes sent
 * to the agent.
 */
export const createModelStreamRefusalWatch = () => {
  let refused = false;
  const parser = createIncrementalModelEventParser((event) => {
    if (event.kind === "malformed") { refused = true; return; }
    if (event.kind === "terminal" && (event.event === "response.incomplete" || event.event === "response.failed" || event.event === "response.error")) refused = true;
    if (event.kind === "data" && (event.event === "error" || event.payload.type === "error" || event.payload.type === "response.incomplete" || event.payload.type === "response.failed" || event.payload.type === "response.error" || event.payload.error !== undefined)) refused = true;
  });

  return {
    read: (bytes: Buffer): void => { parser.push(bytes); },
    finish: (): void => { parser.finish(); },
    refused: (): boolean => refused,
  };
};
