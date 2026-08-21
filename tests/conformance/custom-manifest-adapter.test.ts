import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import { createCustomManifestProtocolAdapter } from "../../packages/connect/src/internal/protocols/custom-manifest.js";

describe("the portable custom-manifest protocol adapter", () => {
  it("executes only a declared operation through its captured origin-bound recipe", async () => {
    const calls: Array<{ readonly method: string; readonly path: string; readonly authorization: string }> = [];
    const server: Server = createServer((request, response) => {
      const origin = `http://${String(request.headers.host)}`;
      if (request.url === "/connect-manifest.json") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ schema: "EnclavisCustomManifestV1", title: "Notes", version: "2026-08", origin, operations: [{ key: "notes.get", label: "Get note", method: "GET", path: "/v1/notes/{noteId}", parameters: [{ name: "noteId", in: "path", required: true, schema: { type: "string" } }, { name: "view", in: "query", schema: { type: "string" } }] }] })); return; }
      calls.push({ method: String(request.method), path: String(request.url), authorization: String(request.headers.authorization ?? "") }); response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ id: "n-1", text: "Keep the operation bounded." }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (address === null || typeof address === "string") throw new Error("the custom manifest test server did not take a port");
    const source = `http://127.0.0.1:${address.port}/connect-manifest.json`;
    try {
      const adapter = createCustomManifestProtocolAdapter(); const discovered = await adapter.discoverTools(source, "owner-key");
      expect(discovered).toMatchObject({ serverLabel: "Notes", protocolVersion: "2026-08", tools: [{ operationKey: "notes.get", label: "Get note" }] });
      await expect(adapter.callTool?.(source, "owner-key", "notes.get", discovered?.tools[0]?.deliveryRecipe, { noteId: "n-1", view: "full" })).resolves.toEqual({ outcome: "answered", result: { id: "n-1", text: "Keep the operation bounded." } });
      expect(calls).toEqual([{ method: "GET", path: "/v1/notes/n-1?view=full", authorization: "Bearer owner-key" }]);
    } finally { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); }
  });

  it("does not allow a portable manifest to send an owner credential to a different origin", async () => {
    const server = createServer((request, response) => { const origin = `http://${String(request.headers.host)}`; response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ schema: "EnclavisCustomManifestV1", origin: "https://elsewhere.invalid", operations: [{ key: "unsafe", method: "GET", path: "/x" }] })); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); const address = server.address(); if (address === null || typeof address === "string") throw new Error("test server unavailable");
    try { const source = `http://127.0.0.1:${address.port}/manifest.json`; const adapter = createCustomManifestProtocolAdapter(); const discovered = await adapter.discoverTools(source, "owner-key"); await expect(adapter.callTool?.(source, "owner-key", "unsafe", discovered?.tools[0]?.deliveryRecipe, {})).resolves.toEqual({ outcome: "refused", message: "This custom-manifest operation cannot carry the owner's credential safely." }); } finally { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); }
  });
});
