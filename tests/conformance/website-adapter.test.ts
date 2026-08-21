import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import { createGovernedWebsiteProtocolAdapter } from "../../packages/connect/src/internal/protocols/website.js";

describe("the governed website protocol adapter", () => {
  it("reads a same-origin public page through the actual bounded HTTP client", async () => {
    const calls: Array<{ readonly method: string; readonly path: string; readonly authorization: string }> = [];
    const server: Server = createServer((request, response) => { calls.push({ method: String(request.method), path: String(request.url), authorization: String(request.headers.authorization ?? "") }); response.writeHead(200, { "content-type": "text/html; charset=utf-8" }); response.end("<h1>Connect documentation</h1>"); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); const address = server.address(); if (address === null || typeof address === "string") throw new Error("website test server unavailable");
    try { const adapter = createGovernedWebsiteProtocolAdapter(); const source = `http://127.0.0.1:${address.port}`; const discovered = await adapter.discoverTools(source, undefined); expect(discovered).toMatchObject({ protocolVersion: "GovernedWebsiteV1", tools: [{ operationKey: "website.read" }] }); await expect(adapter.callTool?.(source, undefined, "website.read", discovered?.tools[0]?.deliveryRecipe, { page: "/docs" })).resolves.toEqual({ outcome: "answered", result: { url: `${source}/docs`, contentType: "text/html; charset=utf-8", body: "<h1>Connect documentation</h1>" } }); expect(calls).toEqual([{ method: "GET", path: "/docs", authorization: "" }]); } finally { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); }
  });

  it("rejects credentials, cross-origin URLs, and write-shaped input", async () => {
    const adapter = createGovernedWebsiteProtocolAdapter();
    expect(await adapter.discoverTools("https://example.test", "owner-key")).toBeUndefined();
    const discovered = await adapter.discoverTools("https://example.test", undefined);
    await expect(adapter.callTool?.("https://example.test", undefined, "website.read", discovered?.tools[0]?.deliveryRecipe, { page: "https://elsewhere.test/secret" })).resolves.toEqual({ outcome: "refused", message: "The website page must be an absolute path at the configured origin." });
    await expect(adapter.callTool?.("https://example.test", "owner-key", "website.read", discovered?.tools[0]?.deliveryRecipe, {})).resolves.toEqual({ outcome: "refused", message: "Governed websites are public read-only connections and cannot carry an owner credential." });
  });
});
