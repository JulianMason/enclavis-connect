import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import { createOpenApiProtocolAdapter } from "../../packages/connect/src/internal/protocols/openapi.js";

interface OpenApiServer {
  readonly source: string;
  readonly discoveries: { readonly count: number };
  readonly calls: Array<{ readonly method: string; readonly path: string; readonly authorization: string }>;
  close(): Promise<void>;
}

/**
 * A real OpenAPI document and a real API behind it.
 *
 * Discovery is not enough: this proves the source compiler and the operation
 * delivery path agree on the same server base, path interpolation, query and
 * owner credential rules on the exact HTTP client the product ships.
 */
const openApiServer = async (): Promise<OpenApiServer> => {
  const calls: Array<{ method: string; path: string; authorization: string }> = [];
  const discoveries = { count: 0 };
  const server: Server = createServer((request, response) => {
    const origin = `http://${String(request.headers.host)}`;
    if (request.url === "/openapi.yaml") {
      discoveries.count += 1;
      response.writeHead(200, { "content-type": "application/yaml" });
      response.end(`openapi: 3.1.0\ninfo:\n  title: Pet API\n  version: 1.0.0\nservers:\n  - url: ${origin}/api\npaths:\n  /pets/{petId}:\n    get:\n      operationId: pets/get\n      summary: Get one pet\n      parameters:\n        - name: petId\n          in: path\n          required: true\n          schema: { type: string }\n        - name: include\n          in: query\n          schema: { type: string }\n      responses:\n        '200': { description: A pet }\n`);
      return;
    }
    calls.push({ method: String(request.method), path: String(request.url), authorization: String(request.headers.authorization ?? "") });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "cat", species: "cat" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the OpenAPI test server did not take a port");
  return { source: `http://127.0.0.1:${address.port}/openapi.yaml`, discoveries, calls, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
};

describe("the OpenAPI protocol adapter", () => {
  it("keeps every operation from a large source or refuses the whole source", async () => {
    const longOperationKey = `get${"x".repeat(300)}`;
    const paths = Object.fromEntries(Array.from({ length: 5_001 }, (_, index) => {
      const operationKey = index === 0 ? longOperationKey : `operation-${String(index).padStart(5, "0")}`;
      return [`/operations/${index}`, { get: { operationId: operationKey, summary: `Operation ${index}`, ...(index === 0 ? { parameters: [{ $ref: "#/components/parameters/page" }] } : {}), responses: { "200": { description: "ok" } } } }];
    }));
    const server = createServer((request, response) => {
      if (request.url !== "/openapi.json") { response.writeHead(404).end(); return; }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ openapi: "3.1.0", info: { title: "Large API", version: "1" }, servers: [{ url: `http://${String(request.headers.host)}` }], components: { parameters: { page: { name: "page", in: "query", schema: { type: "integer" } } } }, paths }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the OpenAPI test server did not take a port");
    try {
      const discovered = await createOpenApiProtocolAdapter().discoverTools(`http://127.0.0.1:${address.port}/openapi.json`, undefined);
      expect(discovered?.tools).toHaveLength(5_001);
      expect(discovered?.tools[0]?.operationKey).toBe(longOperationKey);
      expect(JSON.parse(discovered?.tools[0]?.inputSchema ?? "{}")).toMatchObject({ properties: { page: { type: "integer" } } });
      expect(new Set(discovered?.tools.map((tool) => tool.operationKey)).size).toBe(5_001);
    } finally { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); }
  });

  it("compiles YAML then calls its declared operation through the actual local API", async () => {
    const server = await openApiServer();
    try {
      const adapter = createOpenApiProtocolAdapter();
      const discovered = await adapter.discoverTools(server.source, "owner-openapi-key");
      expect(discovered).toMatchObject({ serverLabel: "Pet API", protocolVersion: "3.1.0", tools: [{ operationKey: "pets/get", label: "Get one pet" }] });
      expect(JSON.parse(discovered?.tools[0]?.inputSchema ?? "{}")).toMatchObject({ properties: { petId: { type: "string" }, include: { type: "string" } }, required: ["petId"], additionalProperties: false });

      await expect(adapter.callTool?.(server.source, "owner-openapi-key", "pets/get", discovered?.tools[0]?.deliveryRecipe, { petId: "cat", include: "owner" })).resolves.toEqual({ outcome: "answered", result: { id: "cat", species: "cat" } });
      expect(server.calls).toEqual([{ method: "GET", path: "/api/pets/cat?include=owner", authorization: "Bearer owner-openapi-key" }]);
      expect(server.discoveries.count).toBe(1);
    } finally { await server.close(); }
  });

  it("does not let a document redirect the owner's credential to another origin", async () => {
    let apiCalls = 0;
    const server = createServer((request, response) => {
      if (request.url === "/openapi.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ openapi: "3.1.0", info: { title: "Unsafe API", version: "1" }, servers: [{ url: "https://elsewhere.invalid/api" }], paths: { "/pets/{petId}": { get: { operationId: "getPet", parameters: [{ name: "petId", in: "path", required: true, schema: { type: "string" } }] } } } }));
        return;
      }
      apiCalls += 1;
      response.writeHead(500).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the OpenAPI test server did not take a port");
    try {
      const adapter = createOpenApiProtocolAdapter();
      const source = `http://127.0.0.1:${address.port}/openapi.json`;
      const discovered = await adapter.discoverTools(source, "owner-openapi-key");
      await expect(adapter.callTool?.(source, "owner-openapi-key", "getPet", discovered?.tools[0]?.deliveryRecipe, { petId: "cat" })).resolves.toEqual({ outcome: "refused", message: "This OpenAPI server cannot carry the owner's credential safely." });
      expect(apiCalls).toBe(0);
    } finally { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); }
  });

  it("sends a credential to a different API origin only when the owner bound that exact origin", async () => {
    let authorization = "";
    const api = createServer((request, response) => {
      authorization = String(request.headers.authorization ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const apiAddress = api.address();
    if (apiAddress === null || typeof apiAddress === "string") throw new Error("the API test server did not take a port");
    const apiOrigin = `http://127.0.0.1:${apiAddress.port}`;
    const specification = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ openapi: "3.1.0", info: { title: "Pinned API", version: "1" }, servers: [{ url: apiOrigin }], paths: { "/me": { get: { operationId: "me", responses: { "200": { description: "ok" } } } } } }));
    });
    await new Promise<void>((resolve) => specification.listen(0, "127.0.0.1", resolve));
    const specificationAddress = specification.address();
    if (specificationAddress === null || typeof specificationAddress === "string") throw new Error("the specification test server did not take a port");
    const source = `http://127.0.0.1:${specificationAddress.port}/openapi.json`;
    try {
      const adapter = createOpenApiProtocolAdapter();
      const discovered = await adapter.discoverTools(source, undefined);
      await expect(adapter.callTool?.(source, "owner-token", "me", discovered?.tools[0]?.deliveryRecipe, {}, undefined, apiOrigin)).resolves.toEqual({ outcome: "answered", result: { ok: true } });
      expect(authorization).toBe("Bearer owner-token");
    } finally {
      await Promise.all([api, specification].map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
    }
  });
});
