import { describe, expect, it, vi } from "vitest";
import { answerMcpMessage } from "../../packages/connect/src/internal/agents/mcp-resource.js";
import type { Catalogue } from "../../packages/connect/src/catalogue/index.js";
import type { ResourceAddressV1 } from "../../packages/connect/src/contracts/types.js";

const address: ResourceAddressV1 = {
  schema: "ResourceAddressV1", authorityId: "local", resourceKind: "tool",
  connectionId: "source-a", connectionGeneration: 4, operationKey: "echo",
};

const catalogue = (): Catalogue => ({
  search: vi.fn(async () => ({ schema: "SearchPageV1", status: "ready", authorityRevision: 9, nextCursor: null, total: 1, items: [{ address, label: "Echo", description: "Returns the supplied text" }] })),
  describe: vi.fn(async () => ({ schema: "ResourceDescriptionV1", status: "available", address, label: "Echo", description: "Returns the supplied text", inputSchema: { type: "object" }, outputSchema: {} })),
  explainPolicy: vi.fn(),
  invoke: vi.fn(async () => ({ schema: "InvocationResultV1", status: "completed", invocationId: "invoke-1", output: { kind: "inline_json", canonicalJson: '{"content":[{"type":"text","text":"ok"}]}', sha256: "a".repeat(64), mediaType: "application/json", size: 42 } })),
  execute: vi.fn(async () => ({ schema: "InvocationResultV1", status: "completed", invocationId: "execute-1", output: { kind: "inline_json", canonicalJson: '{"answer":42}', sha256: "b".repeat(64), mediaType: "application/json", size: 13 } })),
  resume: vi.fn(),
});

const call = (id: number, name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const toolResult = (answer: Awaited<ReturnType<typeof answerMcpMessage>>): Record<string, unknown> => {
  if (answer.value === undefined || typeof answer.value !== "object") throw new Error("MCP did not answer");
  const result = (answer.value as { result?: unknown }).result;
  if (typeof result !== "object" || result === null) throw new Error("MCP did not return a tool result");
  return result as Record<string, unknown>;
};

describe("the fixed Connect MCP catalogue surface", () => {
  it("uses direct-provider-safe top-level schemas for every published tool", async () => {
    const listed = await answerMcpMessage(catalogue(), "attachment-1", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const advertised = JSON.stringify(listed.value);

    expect(advertised).toContain("artifact_create");
    expect(advertised).toContain("artifact_update");
    expect(advertised).not.toContain('"anyOf"');
    expect(advertised).not.toContain('"oneOf"');
    expect(advertised).not.toContain('"allOf"');
    expect(advertised).not.toContain('"const"');
    expect(advertised).not.toContain('"not"');
  });

  it("lists its stable catalogue and artifact tools, then resolves one qualified operation through them", async () => {
    const owner = catalogue();
    const completed = vi.fn();

    const listed = await answerMcpMessage(owner, "attachment-1", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const list = (listed.value as { result?: { tools?: Array<{ name?: string }> } }).result?.tools;
    expect(list?.map((tool) => tool.name)).toEqual(["offline_inbox", "offline_send", "offline_revoke", "project_status", "wait_project_status", "claim_work", "handoff_private", "handoff_shared", "handoff_group", "project_inbox", "wait_project_inbox", "finish_work", "list_sessions", "read_session", "search", "describe", "invoke", "call", "resume", "requests", "result", "skills", "execute", "propose_tool", "tool_files", "save_tool", "propose_schedule", "events", "whoami", "ask_to_connect", "feedback", "artifact_create", "artifact_show", "artifact_update", "artifact_delete"]);
    expect(owner.search).not.toHaveBeenCalled();
    expect(owner.describe).not.toHaveBeenCalled();

    const searched = toolResult(await answerMcpMessage(owner, "attachment-1", call(2, "search", { text: "echo", resourceKind: "tool" })));
    expect(owner.search).toHaveBeenCalledWith({ attachmentId: "attachment-1", text: "echo", resourceKind: "tool" });
    expect(searched.structuredContent).toMatchObject({ authorityRevision: 9, items: [{ address }] });

    const described = toolResult(await answerMcpMessage(owner, "attachment-1", call(3, "describe", { address, catalogueRevision: 9 })));
    expect(owner.describe).toHaveBeenCalledWith(address, 9, "attachment-1");
    expect(described.structuredContent).toMatchObject({ status: "available", address });

    const invoked = toolResult(await answerMcpMessage(owner, "attachment-1", call(4, "invoke", { clientRequestId: "agent-request-7", address, catalogueRevision: 9, input: { text: "hello" } }), undefined, undefined, undefined, completed));
    expect(owner.invoke).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: "attachment-1", clientRequestId: expect.stringMatching(/^[a-f0-9]{64}$/), address, catalogueRevision: 9, input: { text: "hello" } }), undefined);
    expect(invoked.structuredContent).toMatchObject({ status: "completed", invocationId: "invoke-1", output: { content: [{ text: "ok" }] } });
    expect(completed).toHaveBeenCalledTimes(1);

    const executed = toolResult(await answerMcpMessage(owner, "attachment-1", call(5, "execute", { clientRequestId: "program-7", code: "return { answer: 42 };" }), undefined, undefined, undefined, completed));
    expect(owner.execute).toHaveBeenCalledWith({ schema: "ConductorRunRequestV1", attachmentId: "attachment-1", clientRequestId: expect.stringMatching(/^[a-f0-9]{64}$/), code: "return { answer: 42 };" }, undefined);
    expect(executed.structuredContent).toMatchObject({ status: "completed", invocationId: "execute-1", output: { answer: 42 } });
    expect(completed).toHaveBeenCalledTimes(2);
  });

  it("normalizes a qualified address before it reaches the durable catalogue owner", async () => {
    const owner = catalogue();
    const clientAddress = { displayName: "Echo for a human", ...address };
    await answerMcpMessage(owner, "attachment-1", call(6, "invoke", {
      clientRequestId: "agent-request-normalized",
      address: clientAddress,
      catalogueRevision: 9,
      input: {},
    }));
    expect(owner.invoke).toHaveBeenCalledWith(expect.objectContaining({ address }), undefined);
  });

  it("keeps an explicit agent request id as the retry identity and scopes an unlabelled call to its MCP envelope", async () => {
    const owner = catalogue();
    await answerMcpMessage(owner, "attachment-1", call(7, "invoke", { clientRequestId: "meta-get-zen", address, catalogueRevision: 9, input: {} }));
    await answerMcpMessage(owner, "attachment-1", call(8, "invoke", { clientRequestId: "meta-get-zen", address, catalogueRevision: 10, input: {} }));
    await answerMcpMessage(owner, "attachment-1", call(9, "invoke", { address, catalogueRevision: 9, input: {} }));
    await answerMcpMessage(owner, "attachment-1", call(10, "invoke", { address, catalogueRevision: 9, input: {} }));
    const requests = (owner.invoke as ReturnType<typeof vi.fn>).mock.calls.map(([request]) => (request as { clientRequestId: string }).clientRequestId);
    expect(requests).toHaveLength(4);
    expect(requests[0]).toBe(requests[1]);
    expect(requests[2]).not.toBe(requests[3]);
    expect(new Set(requests).size).toBe(3);
  });

  it("returns an authenticated local resource link for a durable artifact", async () => {
    const owner = catalogue();
    (owner.invoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ schema: "InvocationResultV1", status: "completed", invocationId: "invoke-artifact", output: { kind: "artifact", artifactId: "4a63b0e0-0a83-4fc7-9f51-4a2de5c5ad0e", sha256: "b".repeat(64), mediaType: "application/octet-stream", size: 524288 } });
    const answered = toolResult(await answerMcpMessage(owner, "attachment-1", call(5, "invoke", { address, catalogueRevision: 9, input: {} }), undefined, (artifactId) => `http://127.0.0.1:43121/artifacts/${artifactId}`));
    expect(answered.content).toEqual([{ type: "resource_link", uri: "http://127.0.0.1:43121/artifacts/4a63b0e0-0a83-4fc7-9f51-4a2de5c5ad0e", name: "Tool result 4a63b0e0-0a83-4fc7-9f51-4a2de5c5ad0e", mimeType: "application/octet-stream" }]);
    expect(answered.structuredContent).toMatchObject({ invocationId: "invoke-artifact", output: { kind: "artifact" } });
  });
});
