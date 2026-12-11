import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("typebox", () => ({
  Type: {
    Object: (value: unknown) => value,
    Literal: (value: unknown) => value,
    Union: (value: unknown) => value,
    String: () => ({}),
    Integer: () => ({}),
    Optional: (value: unknown) => value,
    Record: () => ({}),
    Unknown: () => ({}),
  },
}));
import extension from "../../packages/connect/src/runtime/pi-connect-extension.mjs";

describe("the Pi Connect extension", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("gives a fresh invocation identity and surfaces an MCP tool error", async () => {
    const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    let rejectTool = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, request: RequestInit) => {
      const body = JSON.parse(String(request.body)) as { method: string; params: Record<string, unknown> };
      calls.push(body);
      const result = body.method === "initialize" ? {} : rejectTool ? { content: [{ type: "text", text: "the invocation failed" }], isError: true } : { content: [{ type: "text", text: "ok" }], isError: false };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: calls.length, result }), { status: 200 });
    }));
    vi.stubEnv("ENCLAVIS_CONNECT_MODEL_ORIGIN", "http://127.0.0.1:43123");
    vi.stubEnv("ENCLAVIS_CONNECT_TOKEN", "test-pass");
    const tools: Array<{ readonly name: string; readonly execute: (_id: string, parameters: Record<string, unknown>) => Promise<unknown> }> = [];
    extension({ registerTool: (tool: { readonly name: string; readonly execute: (_id: string, parameters: Record<string, unknown>) => Promise<unknown> }) => tools.push(tool) });

    expect(tools.map((tool) => tool.name)).toEqual([
      "enclavis_connect_list_sessions", "enclavis_connect_read_session",
      "enclavis_connect_search", "enclavis_connect_describe", "enclavis_connect_invoke",
      "enclavis_conductor_run",
      "enclavis_connect_artifact_create", "enclavis_connect_artifact_show",
      "enclavis_connect_artifact_update", "enclavis_connect_artifact_delete",
    ]);

    await tools.find((tool) => tool.name === "enclavis_connect_invoke")?.execute("call-1", { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 1, resourceKind: "tool", operationKey: "whoami" }, catalogueRevision: 1, input: {} });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ method: "tools/call", params: { name: "invoke" } });
    const arguments_ = (calls[1].params.arguments as Record<string, unknown>);
    expect(arguments_.clientRequestId).toMatch(/^pi-[0-9a-f-]{36}$/);
    await tools.find((tool) => tool.name === "enclavis_conductor_run")?.execute("code-1", { code: "return { ok: true };" });
    expect(calls.at(-1)).toMatchObject({ method: "tools/call", params: { name: "execute", arguments: { code: "return { ok: true };" } } });
    await tools.find((tool) => tool.name === "enclavis_connect_artifact_create")?.execute("artifact-1", { content: "first version", label: "Pi artifact" });
    expect(calls.at(-1)).toMatchObject({ method: "tools/call", params: { name: "artifact_create", arguments: { content: "first version", label: "Pi artifact" } } });
    const filters = { project: "demo", agent: "pi", since: "2026-12-01", until: "2026-12-10" };
    await tools.find((tool) => tool.name === "enclavis_connect_list_sessions")?.execute("list-1", filters);
    expect(calls.at(-1)?.params).toEqual({ name: "list_sessions", arguments: filters });
    rejectTool = true;
    const page = { session_id: "session-1", cursor: "next" };
    await expect(tools.find((tool) => tool.name === "enclavis_connect_read_session")?.execute("read-1", page)).rejects.toThrow("the invocation failed");
    expect(calls.at(-1)?.params).toEqual({ name: "read_session", arguments: page });
    await expect(tools.find((tool) => tool.name === "enclavis_connect_invoke")?.execute("call-1", { address: {}, catalogueRevision: 1 })).rejects.toThrow("the invocation failed");
  });
});
