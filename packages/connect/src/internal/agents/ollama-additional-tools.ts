import { StringDecoder } from "node:string_decoder";
import { restoreOllamaAdditionalToolNamespaces, type ModelStreamRewriter } from "./opencode-responses-compat.js";
import type { IncrementalModelEventV1 } from "./model-contract.js";
import { parseWireObject, type WireInput } from "./wire-value.js";

/**
 * Reframe complete native Responses SSE records without buffering a turn.
 *
 * Ollama emits a flat function name after Connect lowers Codex's namespace
 * envelope. Codex must receive the namespace it declared, or it cannot route
 * the returned call to its MCP client. Only JSON `data:` records are changed;
 * malformed records and terminal markers remain the upstream's own bytes.
 */
export const createOllamaAdditionalToolsStreamRewriter = (asked: WireInput) => {
  const wireAsked = parseWireObject(asked) ?? {};
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let finished = false;
  let succeeded = false;
  let failed = false;

  const observe = (name: string | undefined, terminal: boolean): void => {
    if (!terminal) return;
    if (name === "response.completed") { finished = true; succeeded = !failed; }
    else if (name === "response.incomplete" || name === "response.failed" || name === "response.error" || name === "error") { finished = true; failed = true; succeeded = false; }
    else if (name === undefined) finished = true;
  };

  const rewrite = (record: string): string => {
    const lines = record.split("\n");
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
    if (data.length === 0) return record;
    try {
      const parsed = parseWireObject(JSON.parse(data.join("\n")));
      if (parsed === undefined) return record;
      const mapped = JSON.stringify(restoreOllamaAdditionalToolNamespaces(parsed, wireAsked));
      const next: string[] = [];
      let replaced = false;
      for (const line of lines) {
        if (!line.startsWith("data:")) next.push(line);
        else if (!replaced) { next.push(`data: ${mapped}`); replaced = true; }
      }
      return next.join("\n");
    } catch { return record; }
  };

  const drain = (final: boolean): Buffer => {
    const records: string[] = [];
    for (;;) {
      const boundary = pending.indexOf("\n\n");
      if (boundary < 0) break;
      const record = pending.slice(0, boundary);
      const name = record.match(/^event:\s*([^\n]+)\s*$/m)?.[1]?.trim();
      observe(name, /^event:\s*response\.(?:completed|incomplete|failed)\s*$/m.test(record) || /^data:\s*\[DONE\]\s*$/m.test(record));
      records.push(`${rewrite(record)}\n\n`);
      pending = pending.slice(boundary + 2);
    }
    if (final && pending.length > 0) {
      const name = pending.match(/^event:\s*([^\n]+)\s*$/m)?.[1]?.trim();
      observe(name, /^event:\s*response\.(?:completed|incomplete|failed)\s*$/m.test(pending) || /^data:\s*\[DONE\]\s*$/m.test(pending));
      records.push(rewrite(pending));
      pending = "";
    }
    return Buffer.from(records.join(""), "utf8");
  };

  return {
    push: (bytes: Buffer): Buffer => {
      pending += decoder.write(bytes);
      return drain(false);
    },
    pushEvent: (event: IncrementalModelEventV1): Buffer => {
      if (event.kind === "comment" || event.kind === "malformed" || event.payload === undefined) {
        if (event.kind === "malformed") { failed = true; finished = true; succeeded = false; }
        if (event.kind === "terminal") observe(event.event, true);
        return event.raw;
      }
      observe(event.event, event.kind === "terminal");
      const mapped = JSON.stringify(restoreOllamaAdditionalToolNamespaces(event.payload, wireAsked));
      const prefix = event.event === undefined ? "" : `event: ${event.event}\n`;
      return Buffer.from(`${prefix}data: ${mapped}\n\n`, "utf8");
    },
    finish: (): Buffer => {
      pending += decoder.end();
      return drain(true);
    },
    done: (): boolean => finished,
    succeeded: (): boolean => succeeded,
  } satisfies ModelStreamRewriter;
};
