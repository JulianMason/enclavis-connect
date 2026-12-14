import { describe, expect, it } from "vitest";
import { createIncrementalModelEventParser, normalizeModelRequest, normalizeSseEvents } from "../../packages/connect/src/internal/agents/model-contract.js";
import { chatRequestToResponses, createResponsesToChatCompletionsStreamRewriter, responsesToChatCompletions } from "../../packages/connect/src/internal/agents/codex-chat-compat.js";
import { chatToResponse, chatToResponses, needsChatCompatibility } from "../../packages/connect/src/internal/agents/opencode-responses-compat.js";

describe("the internal model compatibility contract", () => {
  it("names the three supported agent dialects without retaining a transcript", () => {
    expect(normalizeModelRequest("/v1/chat/completions", { model: "gpt", stream: true, messages: [{ role: "user", content: "hello" }] })).toMatchObject({ dialect: "openai_chat", model: "gpt", streaming: true });
    expect(normalizeModelRequest("/v1/responses", { model: "gpt", input: "hello" })).toMatchObject({ dialect: "openai_responses", streaming: false });
    expect(normalizeModelRequest("/v1/messages", { model: "claude", messages: [] })).toMatchObject({ dialect: "anthropic_messages" });
    expect(normalizeModelRequest("/v1/unknown", { model: "gpt" })).toBeUndefined();
  });

  it("uses the Chat compatibility seam only for the provider and inbound dialect that need it", () => {
    expect(needsChatCompatibility("opencode-zen", "/v1/responses", { model: "gpt-5.6-sol" })).toBe(false);
    expect(needsChatCompatibility("opencode-zen", "/v1/responses", { model: "glm-5.3" })).toBe(true);
    expect(needsChatCompatibility("opencode-zen", "/v1/messages", {})).toBe(true);
    expect(needsChatCompatibility("opencode-zen", "/v1/chat/completions", {})).toBe(false);
    expect(needsChatCompatibility("openai", "/v1/messages", {})).toBe(true);
    expect(needsChatCompatibility("openai", "/v1/responses", {})).toBe(false);
    expect(needsChatCompatibility("anthropic", "/v1/messages", {})).toBe(false);
  });

  it("translates OpenCode's Chat request into the Codex Responses dialect", () => {
    expect(chatRequestToResponses({
      model: "gpt-5.6-luna",
      messages: [{ role: "system", content: "Be concise" }, { role: "user", content: "hello" }, { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "probe", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call-1", content: "ok" }],
      tools: [{ type: "function", function: { name: "probe", description: "Probe", parameters: { type: "object", properties: {} } } }],
      stream: true,
      stream_options: { include_usage: true },
    })).toEqual({
      model: "gpt-5.6-luna",
      instructions: "Be concise",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
        { type: "function_call", call_id: "call-1", name: "probe", arguments: "{}" },
        { type: "function_call_output", call_id: "call-1", output: "ok" },
      ],
      stream: true,
      tools: [{ type: "function", name: "probe", description: "Probe", parameters: { type: "object", properties: {} }, strict: false }],
    });
  });

  it("translates a completed Codex Responses stream into OpenCode Chat SSE", () => {
    const responses = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp-1","model":"gpt-5.6-luna","created_at":1}}',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","content":[{"type":"output_text","text":"hello"}]}}',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-1","model":"gpt-5.6-luna","created_at":1,"usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}}',
      "",
    ].join("\n\n");
    const chat = responsesToChatCompletions(responses, { model: "gpt-5.6-luna" });
    expect(chat).toContain('"content":"hello"');
    expect(chat).toContain('"finish_reason":"stop"');
    expect(chat).toContain('"prompt_tokens":3');
    expect(chat).toContain("data: [DONE]");
  });

  it("rewrites data-only Responses frames with CRLF framing and preserves content filtering", () => {
    const rewrite = createResponsesToChatCompletionsStreamRewriter({ model: "gpt-5.6-luna" });
    const source = [
      'data: {"type":"response.created","response":{"id":"resp-data-only","model":"gpt-5.6-luna","created_at":1}}',
      'data: {"type":"response.output_text.delta","delta":"hello"}',
      'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"}}}',
      "",
    ].join("\r\n\r\n");
    const body = rewrite.push(Buffer.from(source, "utf8")) + rewrite.finish().toString("utf8");
    expect(body).toContain('"content":"hello"');
    expect(body).toContain('"finish_reason":"content_filter"');
    expect(body).toContain("data: [DONE]");
    expect(rewrite.done()).toBe(true);
  });

  it("keeps OpenCode's one Chat choice at index zero when Responses emits reasoning first", () => {
    const rewrite = createResponsesToChatCompletionsStreamRewriter({ model: "gpt-5.6-luna" });
    const source = [
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning"}}',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":1,"delta":"live"}',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-reasoning-first","model":"gpt-5.6-luna","created_at":1}}',
      "",
    ].join("\n\n");
    const body = Buffer.concat([rewrite.push(Buffer.from(source, "utf8")), rewrite.finish()]).toString("utf8");
    const choiceIndexes = body.split("\n\n")
      .filter((record) => record.startsWith("data: {"))
      .map((record) => (JSON.parse(record.slice(6)) as { choices: Array<{ index: number }> }).choices[0]?.index);
    expect(choiceIndexes).toEqual([0, 0]);
  });

  it("maps a token-limited incomplete Responses frame to Chat length", () => {
    const rewrite = createResponsesToChatCompletionsStreamRewriter({ model: "gpt-5.6-luna" });
    const source = 'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}\n\n';
    const body = rewrite.push(Buffer.from(source, "utf8")) + rewrite.finish().toString("utf8");
    expect(body).toContain('"finish_reason":"length"');
  });

  it("uses Chat tool indexes and root-level usage for a Responses stream", () => {
    const rewrite = createResponsesToChatCompletionsStreamRewriter({ model: "gpt-5.6-luna" });
    const source = [
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"call-1","name":"probe"}}',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{}"}',
      'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}}',
      "",
    ].join("\n\n");
    const body = rewrite.push(Buffer.from(source, "utf8")).toString("utf8") + rewrite.finish().toString("utf8");
    const records = body.split("\n\n").filter((record) => record.startsWith("data: {")).map((record) => JSON.parse(record.slice(6)) as { choices: Array<{ delta: { tool_calls?: Array<{ index: number }> } }>; usage?: { prompt_tokens: number } });
    expect(records[0]?.choices[0]?.delta.tool_calls?.[0]?.index).toBe(0);
    expect(records.at(-1)?.usage?.prompt_tokens).toBe(3);
    expect(records.at(-1)?.choices).toEqual([]);
    expect(records.at(-2)).not.toHaveProperty("usage");
  });

  it("normalizes SSE framing, heartbeats and terminals before a dialect adapter reads chunks", () => {
    expect(normalizeSseEvents(": heartbeat\n\ndata:{\"id\":\"one\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\"}\n\ndata: [DONE]\n\n")).toEqual([
      { schema: "NormalizedModelEventV1", kind: "data", payload: { id: "one" } },
      { schema: "NormalizedModelEventV1", kind: "terminal", event: "response.completed" },
      { schema: "NormalizedModelEventV1", kind: "terminal" },
    ]);
  });

  it("bounds one fragmented SSE record without rejecting a large batch of small records", () => {
    const parser = createIncrementalModelEventParser(() => undefined);
    const oversized = Buffer.from(`data: {"text":"${"x".repeat(1024 * 1024)}"}\n`);
    expect(() => {
      for (let offset = 0; offset < oversized.byteLength; offset += 4096) parser.push(oversized.subarray(offset, offset + 4096));
    }).toThrow("larger than this call accepts");
    const batched = createIncrementalModelEventParser(() => undefined);
    const small = Buffer.from(`${"data: {}\n\n".repeat(150_000)}`);
    expect(() => batched.push(small)).not.toThrow();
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
