import { StringDecoder } from "node:string_decoder";
import { restoreOllamaAdditionalToolNamespaces } from "./opencode-responses-compat.js";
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
      records.push(`${rewrite(pending.slice(0, boundary))}\n\n`);
      pending = pending.slice(boundary + 2);
    }
    if (final && pending.length > 0) {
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
    finish: (): Buffer => {
      pending += decoder.end();
      return drain(true);
    },
  };
};
