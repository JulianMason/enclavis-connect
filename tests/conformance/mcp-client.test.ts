import { describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHttpToolSourceProbe } from "../../packages/connect/src/internal/upstream/mcp-client.js";

/**
 * The outbound tool source reader against a real HTTP server.
 *
 * Connect tells the owner their agents can use a tool source. Every case below
 * runs against a server on loopback, because a stub cannot show what a real
 * socket does: one of these servers answers over a stream it never closes,
 * which is the shape that hangs a reader written without an early stop.
 */
interface Recorded { readonly method: string; readonly authorization: string; readonly session: string; readonly protocol: string }
interface Upstream { readonly origin: string; readonly seen: Recorded[]; close(): Promise<void> }

const body = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return JSON.parse(text) as Record<string, unknown>;
};

const upstream = async (answer: (message: Record<string, unknown>, response: ServerResponse, seen: Recorded[]) => void): Promise<Upstream> => {
  const seen: Recorded[] = [];
  const server: Server = createServer((request, response) => {
    // The current Streamable HTTP SDK probes the optional server-to-client SSE
    // channel before its JSON-RPC conversation. This fixture intentionally
    // provides request/response transport only, so it advertises that truth in
    // the standard 405 shape instead of letting a GET be mistaken for JSON.
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    void (async () => {
      const message = await body(request);
      seen.push({
        method: String(message.method),
        authorization: String(request.headers.authorization ?? ""),
        session: String(request.headers["mcp-session-id"] ?? ""),
        protocol: String(request.headers["mcp-protocol-version"] ?? ""),
      });
      answer(message, response, seen);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the test tool source did not take a port");
  return {
    origin: `http://127.0.0.1:${address.port}/mcp`,
    seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
};

const opening = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Test tool source", version: "1.0.0" } };
const echoTool = { name: "echo", title: "Echo", description: "Says back what it was given", inputSchema: { type: "object", properties: { text: { type: "string" } } } };

const sendJson = (response: ServerResponse, value: unknown, headers: Record<string, string> = {}): void => {
  response.writeHead(200, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(value));
};

describe("the outbound tool source reader", () => {
  it("reads the tools a server offers, carries its session, and speaks the version it agreed to", async () => {
    const server = await upstream((message, response) => {
      if (message.method === "initialize") { sendJson(response, { jsonrpc: "2.0", id: message.id, result: opening }, { "mcp-session-id": "session-7" }); return; }
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      sendJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: [echoTool] } });
    });
    try {
      const found = await createHttpToolSourceProbe().discoverTools(server.origin, "source-key");
      expect(found).toEqual({
        serverLabel: "Test tool source",
        protocolVersion: "2025-06-18",
        tools: [{ operationKey: "echo", label: "Echo", description: "Says back what it was given", inputSchema: JSON.stringify(echoTool.inputSchema), deliveryRecipe: JSON.stringify({ schema: "McpDeliveryRecipeV1", operationKey: "echo" }) }],
      });
      expect(server.seen.map((call) => call.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
      // The key goes to every call, and the session the server issued comes back
      // on the calls after it, so the server can hold state for this reader.
      expect(server.seen.every((call) => call.authorization === "Bearer source-key")).toBe(true);
      expect(server.seen.map((call) => call.session)).toEqual(["", "session-7", "session-7"]);
    } finally { await server.close(); }
  });

  it("keeps a server-declared read-only hint in the durable delivery recipe without trusting other annotations", async () => {
    const server = await upstream((message, response) => {
      if (message.method === "initialize") { sendJson(response, { jsonrpc: "2.0", id: message.id, result: opening }); return; }
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      sendJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: [
        { ...echoTool, name: "declared-read", annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false } },
        { ...echoTool, name: "unclassified", annotations: { idempotentHint: true } },
      ] } });
    });
    try {
      const found = await createHttpToolSourceProbe().discoverTools(server.origin, undefined);
      expect(JSON.parse(found?.tools.find((tool) => tool.operationKey === "declared-read")?.deliveryRecipe ?? "{}")).toEqual({ schema: "McpDeliveryRecipeV1", operationKey: "declared-read", readOnly: true });
      expect(JSON.parse(found?.tools.find((tool) => tool.operationKey === "unclassified")?.deliveryRecipe ?? "{}")).toEqual({ schema: "McpDeliveryRecipeV1", operationKey: "unclassified" });
    } finally { await server.close(); }
  });

  it("reads an answer sent as an event stream, even when the server never closes it", async () => {
    const server = await upstream((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : { tools: [echoTool] };
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
      // The stream stays open. A reader that waits for the close never answers.
    });
    try {
      const found = await createHttpToolSourceProbe().discoverTools(server.origin, undefined);
      expect(found?.tools.map((tool) => tool.operationKey)).toEqual(["echo"]);
      // No credential was given, so none was sent.
      expect(server.seen.every((call) => call.authorization === "")).toBe(true);
    } finally { await server.close(); }
  });

  it("uses the official MCP SDK through Connect's HTTP adapter in the shipped JIT-less runtime", async () => {
    const server = await upstream((message, response) => {
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? opening : message.method === "tools/call" ? { content: [{ type: "text", text: "hello" }] } : { tools: [echoTool] };
      sendJson(response, { jsonrpc: "2.0", id: message.id, result });
    });
    try {
      const script = `
        const { createHttpToolSourceProbe, createHttpToolCallChannel } = await import(${JSON.stringify(new URL("../../packages/connect/dist/internal/upstream/mcp-client.js", import.meta.url).pathname)});
        const result = await createHttpToolSourceProbe().discoverTools(${JSON.stringify(server.origin)}, "jitless-owner-key");
        const called = await createHttpToolCallChannel().callTool(${JSON.stringify(server.origin)}, "jitless-owner-key", "echo", { text: "hello" });
        process.stdout.write((result?.tools[0]?.operationKey ?? "") + ":" + called.outcome);
      `;
      const { stdout } = await promisify(execFile)(process.execPath, ["--jitless", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 60_000 });
      expect(stdout).toBe("echo:answered");
      expect(server.seen.every((call) => call.authorization === "Bearer jitless-owner-key")).toBe(true);
    } finally { await server.close(); }
  }, 90_000);

  it("reads every page a server offers", async () => {
    const server = await upstream((message, response) => {
      if (message.method === "initialize") { sendJson(response, { jsonrpc: "2.0", id: message.id, result: opening }); return; }
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const params = (message.params ?? {}) as { cursor?: string };
      const page = params.cursor === undefined
        ? { tools: [{ ...echoTool, name: "first" }], nextCursor: "page-2" }
        : { tools: [{ ...echoTool, name: "second" }] };
      sendJson(response, { jsonrpc: "2.0", id: message.id, result: page });
    });
    try {
      const found = await createHttpToolSourceProbe().discoverTools(server.origin, undefined);
      expect(found?.tools.map((tool) => tool.operationKey)).toEqual(["first", "second"]);
    } finally { await server.close(); }
  });

  it("reads each declared MCP App resource exactly once and refuses an incomplete app declaration", async () => {
    const appUri = "ui://dashboards/overview.html";
    const appHtml = "<!doctype html><button>Overview</button>";
    const appTool = { ...echoTool, _meta: { ui: { resourceUri: appUri } } };
    const server = await upstream((message, response) => {
      if (message.method === "initialize") { sendJson(response, { jsonrpc: "2.0", id: message.id, result: opening }); return; }
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      if (message.method === "resources/read") {
        sendJson(response, { jsonrpc: "2.0", id: message.id, result: { contents: [{ uri: appUri, mimeType: "text/html; charset=utf-8", text: appHtml }] } });
        return;
      }
      sendJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: [appTool, { ...appTool, name: "second" }] } });
    });
    try {
      const found = await createHttpToolSourceProbe().discoverTools(server.origin, undefined);
      expect(found?.tools.map((tool) => tool.operationKey)).toEqual(["echo", "second"]);
      expect(found?.tools.every((tool) => tool.appResource?.uri === appUri && tool.appResource.mediaType === "text/html; charset=utf-8" && tool.appResource.bytes.equals(Buffer.from(appHtml)))).toBe(true);
      expect(server.seen.map((call) => call.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "resources/read"]);
    } finally { await server.close(); }

    const malformed = await upstream((message, response) => {
      if (message.method === "initialize") { sendJson(response, { jsonrpc: "2.0", id: message.id, result: opening }); return; }
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      sendJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: [{ ...echoTool, _meta: { ui: { resourceUri: 17 } } }] } });
    });
    try {
      await expect(createHttpToolSourceProbe().discoverTools(malformed.origin, undefined)).resolves.toBeUndefined();
    } finally { await malformed.close(); }
  });

  it("accepts a complete source with more than 3,300 operations rather than truncating its catalogue", async () => {
    const perPage = 50;
    const count = 3_301;
    const server = await upstream((message, response) => {
      if (message.method === "initialize") { sendJson(response, { jsonrpc: "2.0", id: message.id, result: opening }); return; }
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      const cursor = ((message.params ?? {}) as { cursor?: string }).cursor;
      const page = cursor === undefined ? 0 : Number(cursor);
      const start = page * perPage;
      const tools = Array.from({ length: Math.min(perPage, count - start) }, (_, index) => ({ ...echoTool, name: `operation-${String(start + index).padStart(4, "0")}` }));
      sendJson(response, { jsonrpc: "2.0", id: message.id, result: { tools, ...(start + tools.length >= count ? {} : { nextCursor: String(page + 1) }) } });
    });
    try {
      const found = await createHttpToolSourceProbe().discoverTools(server.origin, undefined);
      expect(found?.tools).toHaveLength(count);
      expect(found?.tools[0]?.operationKey).toBe("operation-0000");
      expect(found?.tools.at(-1)?.operationKey).toBe("operation-3300");
    } finally { await server.close(); }
  });

  it("refuses a server that is not one of these, and one that rejects the key", async () => {
    const wrong = await upstream((_message, response) => { sendJson(response, { object: "list", data: [{ id: "a model, not a tool source" }] }); });
    const refusing = await upstream((_message, response) => { response.writeHead(401, { "content-type": "application/json" }); response.end(JSON.stringify({ error: "unauthorized" })); });
    const probe = createHttpToolSourceProbe();
    try {
      await expect(probe.discoverTools(wrong.origin, undefined)).resolves.toBeUndefined();
      await expect(probe.discoverTools(refusing.origin, "wrong-key")).resolves.toBeUndefined();
    } finally { await wrong.close(); await refusing.close(); }
    // Nothing is listening on that port once the server has closed.
    await expect(probe.discoverTools(wrong.origin, undefined)).resolves.toBeUndefined();
  });

  it("refuses the whole source when one tool cannot be stored, rather than saving a short catalogue", async () => {
    const server = await upstream((message, response) => {
      if (message.method === "initialize") { sendJson(response, { jsonrpc: "2.0", id: message.id, result: opening }); return; }
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      sendJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: [echoTool, { ...echoTool, name: "x".repeat(257) }] } });
    });
    try {
      await expect(createHttpToolSourceProbe().discoverTools(server.origin, undefined)).resolves.toBeUndefined();
    } finally { await server.close(); }
  });

  it("refuses a source whose pages never end", async () => {
    const server = await upstream((message, response) => {
      if (message.method === "initialize") { sendJson(response, { jsonrpc: "2.0", id: message.id, result: opening }); return; }
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      sendJson(response, { jsonrpc: "2.0", id: message.id, result: { tools: [echoTool], nextCursor: "one more" } });
    });
    try {
      await expect(createHttpToolSourceProbe().discoverTools(server.origin, undefined)).resolves.toBeUndefined();
      // It stopped asking rather than reading for ever.
      expect(server.seen.filter((call) => call.method === "tools/list").length).toBe(128);
    } finally { await server.close(); }
  });
});
