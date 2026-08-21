import { describe, expect, it } from "vitest";
import { normalizeModelRequest, normalizeSseEvents } from "../../packages/connect/src/internal/agents/model-contract.js";

describe("the internal model compatibility contract", () => {
  it("names the three supported agent dialects without retaining a transcript", () => {
    expect(normalizeModelRequest("/v1/chat/completions", { model: "gpt", stream: true, messages: [{ role: "user", content: "hello" }] })).toMatchObject({ dialect: "openai_chat", model: "gpt", streaming: true });
    expect(normalizeModelRequest("/v1/responses", { model: "gpt", input: "hello" })).toMatchObject({ dialect: "openai_responses", streaming: false });
    expect(normalizeModelRequest("/v1/messages", { model: "claude", messages: [] })).toMatchObject({ dialect: "anthropic_messages" });
    expect(normalizeModelRequest("/v1/unknown", { model: "gpt" })).toBeUndefined();
  });

  it("normalizes SSE framing, heartbeats and terminals before a dialect adapter reads chunks", () => {
    expect(normalizeSseEvents(": heartbeat\n\ndata:{\"id\":\"one\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\"}\n\ndata: [DONE]\n\n")).toEqual([
      { schema: "NormalizedModelEventV1", kind: "data", payload: { id: "one" } },
      { schema: "NormalizedModelEventV1", kind: "terminal", event: "response.completed" },
      { schema: "NormalizedModelEventV1", kind: "terminal" },
    ]);
  });
});
