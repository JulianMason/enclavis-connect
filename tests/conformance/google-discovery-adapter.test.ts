import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import { createGoogleDiscoveryProtocolAdapter } from "../../packages/connect/src/internal/protocols/google-discovery.js";

describe("the Google Discovery protocol adapter", () => {
  it("declares one fixed public Books search as its only non-empty attachment canary", async () => {
    const server: Server = createServer((request, response) => {
      const origin = `http://${String(request.headers.host)}`;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ name: "books", title: "Books", revision: "2026", rootUrl: origin, servicePath: "api/", methods: {}, resources: { volumes: { methods: { list: { id: "books.volumes.list", path: "volumes", httpMethod: "GET", parameters: { q: { location: "query", required: true, type: "string" } } } } } } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the Books Discovery test server did not take a port");
    try {
      const discovered = await createGoogleDiscoveryProtocolAdapter().discoverTools(`http://127.0.0.1:${address.port}/discovery.json`, undefined);
      expect(JSON.parse(discovered?.tools[0]?.deliveryRecipe ?? "{}")).toMatchObject({ schema: "GoogleDiscoveryDeliveryRecipeV1", operationKey: "volumes.list", canaryInput: { q: "Enclavis Connect" } });
    } finally { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); }
  });

  it("compiles nested methods and executes their captured HTTP recipe", async () => {
    const calls: Array<{ readonly path: string; readonly authorization: string }> = [];
    const server: Server = createServer((request, response) => {
      const origin = `http://${String(request.headers.host)}`;
      if (request.url === "/discovery.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ title: "Test Calendar", revision: "2026", rootUrl: origin, servicePath: "api/", methods: {}, resources: { events: { methods: { get: { id: "calendar.events.get", path: "events/{eventId}", httpMethod: "GET", description: "Gets an event", parameters: { eventId: { location: "path", required: true, type: "string" }, calendarId: { location: "query", required: true, type: "string" } } } } } } }));
        return;
      }
      calls.push({ path: String(request.url), authorization: String(request.headers.authorization ?? "") });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "event-1", summary: "Planning" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the Discovery test server did not take a port");
    const source = `http://127.0.0.1:${address.port}/discovery.json`;
    try {
      const adapter = createGoogleDiscoveryProtocolAdapter();
      const discovered = await adapter.discoverTools(source, "google-owner-key");
      expect(discovered?.tools.map((tool) => tool.operationKey)).toEqual(["events.get"]);
      const operation = discovered?.tools[0];
      await expect(adapter.callTool?.(source, "google-owner-key", "events.get", operation?.deliveryRecipe, { eventId: "event-1", calendarId: "primary" })).resolves.toEqual({ outcome: "answered", result: { id: "event-1", summary: "Planning" } });
      expect(calls).toEqual([{ path: "/api/events/event-1?calendarId=primary", authorization: "Bearer google-owner-key" }]);
    } finally { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); }
  });
});
