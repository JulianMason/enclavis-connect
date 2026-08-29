import { describe, expect, it } from "vitest";
import { normalizeModelRequest, normalizeSseEvents } from "../../packages/connect/src/internal/agents/model-contract.js";
import { chatToResponse, chatToResponses, needsChatCompatibility } from "../../packages/connect/src/internal/agents/opencode-responses-compat.js";

describe("the internal model compatibility contract", () => {
  it("names the three supported agent dialects without retaining a transcript", () => {
    expect(normalizeModelRequest("/v1/chat/completions", { model: "gpt", stream: true, messages: [{ role: "user", content: "hello" }] })).toMatchObject({ dialect: "openai_chat", model: "gpt", streaming: true });
    expect(normalizeModelRequest("/v1/responses", { model: "gpt", input: "hello" })).toMatchObject({ dialect: "openai_responses", streaming: false });
    expect(normalizeModelRequest("/v1/messages", { model: "claude", messages: [] })).toMatchObject({ dialect: "anthropic_messages" });
    expect(normalizeModelRequest("/v1/unknown", { model: "gpt" })).toBeUndefined();
  });

  it("uses the Chat compatibility seam only for the provider and inbound dialect that need it", () => {
    expect(needsChatCompatibility("opencode-zen", "/v1/responses", {})).toBe(true);
    expect(needsChatCompatibility("opencode-zen", "/v1/messages", {})).toBe(true);
    expect(needsChatCompatibility("opencode-zen", "/v1/chat/completions", {})).toBe(false);
    expect(needsChatCompatibility("openai", "/v1/messages", {})).toBe(true);
    expect(needsChatCompatibility("openai", "/v1/responses", {})).toBe(false);
    expect(needsChatCompatibility("anthropic", "/v1/messages", {})).toBe(false);
  });

  it("normalizes SSE framing, heartbeats and terminals before a dialect adapter reads chunks", () => {
    expect(normalizeSseEvents(": heartbeat\n\ndata:{\"id\":\"one\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\"}\n\ndata: [DONE]\n\n")).toEqual([
      { schema: "NormalizedModelEventV1", kind: "data", payload: { id: "one" } },
      { schema: "NormalizedModelEventV1", kind: "terminal", event: "response.completed" },
      { schema: "NormalizedModelEventV1", kind: "terminal" },
    ]);
  });

  it("keeps simultaneous tool calls from separate chat choices distinct", () => {
    const stream = [
      'data: {"id":"chatcmpl_multi","created":1,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_glob","function":{"name":"glob","arguments":""}}]}},{"index":1,"delta":{"tool_calls":[{"index":0,"id":"call_read","function":{"name":"read","arguments":""}}]}}]}',
      'data: {"id":"chatcmpl_multi","created":1,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"src\\"}"}}]}},{"index":1,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"filePath\\":\\"README.md\\"}"}}]}}]}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const events = normalizeSseEvents(chatToResponses(stream, { model: "opencode" })).filter((event) => event.kind === "data" && event.event === "response.output_item.done");
    expect(events).toHaveLength(2);
    // SAFETY: the immediately preceding length assertion establishes that
    // these fixture output items are the two tool calls encoded above.
    expect(events.map((event) => ({ index: event.payload.output_index, call: (event.payload.item as { call_id: string; arguments: string }).call_id, arguments: (event.payload.item as { call_id: string; arguments: string }).arguments }))).toEqual([
      { index: 0, call: "call_glob", arguments: '{"path":"src"}' },
      { index: 1, call: "call_read", arguments: '{"filePath":"README.md"}' },
    ]);
  });

  it("does not invent a completed Response when the compatible upstream errors or ends early", () => {
    const interrupted = chatToResponses('data: {"id":"partial","choices":[{"index":0,"delta":{"content":"half"}}]}\n\n', { model: "opencode" });
    const upstreamError = chatToResponses('event: error\ndata: {"error":{"message":"rate limited"}}\n\n', { model: "opencode" });
    for (const response of [interrupted, upstreamError]) {
      const events = normalizeSseEvents(response);
      expect(events.some((event) => event.kind === "data" && event.event === "response.completed")).toBe(false);
      expect(events.find((event) => event.kind === "data" && event.event === "response.failed")?.payload.response).toMatchObject({ status: "failed" });
    }
  });

  it("fails closed instead of fabricating an incomplete streamed tool call", () => {
    const stream = [
      'data: {"id":"malformed-tool","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_missing_name","function":{"arguments":"{}"}}]}}]}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const events = normalizeSseEvents(chatToResponses(stream, { model: "opencode" }));
    expect(events.some((event) => event.kind === "data" && event.event === "response.completed")).toBe(false);
    expect(events.find((event) => event.kind === "data" && event.event === "response.failed")?.payload.response).toMatchObject({ status: "failed", error: { code: "invalid_tool_call" } });
  });

  it("emits a complete Responses usage shape when a Chat provider omits usage", () => {
    const stream = [
      'data: {"id":"chatcmpl_usage","created":1,"choices":[{"index":0,"delta":{"content":"ok"}}]}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    expect(chatToResponse(stream, { model: "opencode" }).usage).toEqual({
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    });
  });

  it("preserves text and a tool call from separate chat choices as separate output items", () => {
    const stream = [
      'data: {"id":"mixed","created":1,"choices":[{"index":0,"delta":{"content":"I will check."}},{"index":1,"delta":{"tool_calls":[{"index":0,"id":"call_read","function":{"name":"read","arguments":"{\\"filePath\\":\\"README.md\\"}"}}]}}]}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const completed = normalizeSseEvents(chatToResponses(stream, { model: "opencode" })).find((event) => event.kind === "terminal" && event.event === "response.completed");
    expect(completed).toBeDefined();
    const done = normalizeSseEvents(chatToResponses(stream, { model: "opencode" })).filter((event) => event.kind === "data" && event.event === "response.output_item.done");
    // SAFETY: this fixed stream encodes one text message and one function call.
    expect(done.map((event) => ({ index: event.payload.output_index, type: (event.payload.item as { type: string }).type }))).toEqual([{ index: 0, type: "message" }, { index: 1, type: "function_call" }]);
  });
});
