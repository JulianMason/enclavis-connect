import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import { createGraphqlProtocolAdapter } from "../../packages/connect/src/internal/protocols/graphql.js";

const nonNull = (name: string) => ({ kind: "NON_NULL", name: null, ofType: { kind: "SCALAR", name, ofType: null } });
const object = (name: string) => ({ kind: "OBJECT", name, ofType: null });
const cappedNonNullList = () => ({ kind: "NON_NULL", name: null, ofType: { kind: "LIST", name: null, ofType: { kind: "NON_NULL", name: null, ofType: null } } });
const schema = {
  data: {
    __schema: {
      queryType: { name: "Query" }, mutationType: { name: "Mutation" },
      types: [
        { kind: "OBJECT", name: "Query", fields: [{ name: "pet", description: "Gets one pet", args: [{ name: "id", type: nonNull("ID") }], type: object("Pet") }, { name: "pets", description: "Gets every pet", args: [], type: cappedNonNullList() }] },
        { kind: "OBJECT", name: "Mutation", fields: [{ name: "renamePet", description: "Renames one pet", args: [{ name: "id", type: nonNull("ID") }, { name: "name", type: nonNull("String") }], type: object("Pet") }] },
        { kind: "OBJECT", name: "Pet", fields: [{ name: "id", args: [], type: { kind: "SCALAR", name: "ID", ofType: null } }, { name: "name", args: [], type: { kind: "SCALAR", name: "String", ofType: null } }] },
      ],
    },
  },
};

describe("the GraphQL protocol adapter", () => {
  it("captures introspection as bounded operations and invokes the stored query recipe", async () => {
    const calls: Array<{ readonly query: string; readonly variables: Record<string, unknown>; readonly authorization: string }> = [];
    const introspections: string[] = [];
    const server: Server = createServer((request, response) => {
      void (async () => {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const input = JSON.parse(body) as { query?: string; variables?: Record<string, unknown> };
        if (input.query?.includes("__schema")) { introspections.push(input.query); response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(schema)); return; }
        calls.push({ query: String(input.query), variables: input.variables ?? {}, authorization: String(request.headers.authorization ?? "") });
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { pet: { id: "cat", name: "Paws" } } }));
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the GraphQL test server did not take a port");
    const endpoint = `http://127.0.0.1:${address.port}/graphql`;
    try {
      const adapter = createGraphqlProtocolAdapter();
      const discovered = await adapter.discoverTools(endpoint, "graphql-owner-key");
      expect(discovered?.tools.map((tool) => tool.operationKey)).toEqual(["query.pet", "query.pets", "mutation.renamePet"]);
      expect(introspections[0]?.match(/ofType/g)?.length).toBe(5);
      const pet = discovered?.tools.find((tool) => tool.operationKey === "query.pet");
      await expect(adapter.callTool?.(endpoint, "graphql-owner-key", "query.pet", pet?.deliveryRecipe, { id: "cat" })).resolves.toEqual({ outcome: "answered", result: { pet: { id: "cat", name: "Paws" } } });
      expect(calls).toEqual([{ query: "query Pet($id: ID!) { pet(id: $id) { id name } }", variables: { id: "cat" }, authorization: "Bearer graphql-owner-key" }]);
      expect(JSON.parse(discovered?.tools.find((tool) => tool.operationKey === "query.pets")?.deliveryRecipe ?? "{}").query).toContain("pets { __typename }");
    } finally { await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }); }
  });
});
