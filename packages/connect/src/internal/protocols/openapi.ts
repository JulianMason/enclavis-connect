import { load } from "js-yaml";
import { loopbackHost } from "../agents/adapters/local-address.js";
import { mayCarryCredential, OutboundTransportError, sendOutbound } from "../upstream/http-request.js";
import { literalAddressIsPublic } from "../upstream/public-address.js";
import type { ProtocolAdapter } from "./registry.js";

const methods = new Set<string>(["get", "put", "post", "delete", "patch", "head", "options"]);
type OpenApiMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS";
// Microsoft Graph's pinned OpenAPI v1.0 source is currently about 43 MiB and
// declares 17,531 operations.  This remains bounded: a larger source is
// rejected whole, never partially catalogued as if it were complete.
const maximumSpecBytes = 48 * 1024 * 1024;
const maximumOperations = 20_000;
const maximumOperationKeyLength = 512;
// OpenAPI only requires an operationId to be unique.  Well-known published
// specifications (including GitHub's OAS 3.1 description) use `/` to express
// a namespace, so an agent-tool-name character class is the wrong boundary:
// Connect names agent tools separately.  Keep the durable address bounded and
// reject controls/NUL, which have no safe representation in the catalogue.
const operationKeyPattern = new RegExp(`^[^\\u0000-\\u001F\\u007F]{1,${maximumOperationKeyLength}}$`);

const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const parse = (text: string): Record<string, unknown> | undefined => {
  try { return record(JSON.parse(text)); } catch {}
  try { return record(load(text)); } catch { return undefined; }
};
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
/** The first server a `servers` list names. A path or an operation may name its own. */
const firstServer = (value: unknown): string | undefined => Array.isArray(value) ? text(record(value[0])?.url) : undefined;
const maximumServers = 8;

interface Parameter {
  readonly name: string;
  readonly location: "path" | "query" | "header";
  readonly required: boolean;
  readonly schema: Record<string, unknown>;
}

interface Operation {
  readonly key: string;
  readonly method: OpenApiMethod;
  readonly path: string;
  readonly server: string;
  readonly label: string;
  readonly description: string;
  readonly schema: string;
  readonly parameters: readonly Parameter[];
  readonly acceptsBody: boolean;
  readonly bodyRequired: boolean;
}

/** The immutable, secret-free delivery contract stored beside the catalogue row. */
interface OpenApiDeliveryRecipeV1 {
  readonly schema: "OpenApiDeliveryRecipeV1";
  readonly operationKey: string;
  readonly method: OpenApiMethod;
  readonly path: string;
  readonly server: string;
  readonly parameters: readonly Pick<Parameter, "name" | "location" | "required">[];
  readonly acceptsBody: boolean;
  readonly bodyRequired: boolean;
}

/**
 * Resolve only an OpenAPI component held in these already-downloaded bytes.
 * A source cannot turn catalogue ingestion into a second network fetch, and a
 * reference chain is deliberately bounded so malformed component graphs fail
 * the whole source rather than consuming unbounded work.
 */
const localComponent = (document: Record<string, unknown>, value: unknown, kind: "parameters" | "requestBodies"): Record<string, unknown> | undefined => {
  let entry = record(value);
  for (let depth = 0; entry !== undefined && depth < 4; depth += 1) {
    const reference = text(entry.$ref);
    if (reference === undefined) return entry;
    if (!reference.startsWith(`#/components/${kind}/`)) return undefined;
    const encoded = reference.slice(`#/components/${kind}/`.length);
    if (encoded.length === 0 || encoded.includes("/")) return undefined;
    const name = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
    const components = record(document.components);
    const entries = record(components?.[kind]);
    if (entries === undefined || !Object.hasOwn(entries, name)) return undefined;
    entry = record(entries?.[name]);
  }
  return undefined;
};

const invalidSchema = (): Record<string, unknown> => ({ not: {} });
type SchemaContext = { readonly defs: Record<string, unknown>; readonly visiting: Set<string> };
const localSchema = (document: Record<string, unknown>, value: unknown, depth = 0, context: SchemaContext = { defs: {}, visiting: new Set() }): Record<string, unknown> => {
  if (!record(value) || depth > 8) return invalidSchema();
  const object = value as Record<string, unknown>;
  const reference = text(object.$ref);
  if (Object.hasOwn(object, "$ref") && (reference === undefined || !reference.startsWith("#/components/schemas/"))) return invalidSchema();
  if (reference?.startsWith("#/components/schemas/") === true) {
    const name = reference.slice("#/components/schemas/".length).replaceAll("~1", "/").replaceAll("~0", "~");
    const schemas = record(record(document.components)?.schemas) ? record(record(document.components)?.schemas) : undefined;
    if (schemas === undefined || !Object.hasOwn(schemas, name)) return invalidSchema();
    if (!Object.hasOwn(context.defs, name) && !context.visiting.has(name)) { context.visiting.add(name); context.defs[name] = localSchema(document, schemas[name], depth + 1, context); context.visiting.delete(name); }
    return { $ref: `#/$defs/${name}` };
  }
  return Object.fromEntries(Object.entries(object).map(([key, member]) => [key, key === "$ref" ? undefined : Array.isArray(member) ? member.map((item) => record(item) ? localSchema(document, item, depth + 1) : item) : record(member) ? localSchema(document, member, depth + 1) : member]).filter((entry): entry is [string, unknown] => entry[1] !== undefined));
};
const compactSchema = (document: Record<string, unknown>, value: unknown): Record<string, unknown> => {
  const context: SchemaContext = { defs: {}, visiting: new Set() };
  const schema = localSchema(document, value, 0, context);
  return Object.keys(context.defs).length === 0 ? schema : { ...schema, $defs: context.defs };
};

const parameter = (document: Record<string, unknown>, value: unknown): Parameter | undefined => {
  const entry = localComponent(document, value, "parameters");
  const name = text(entry?.name);
  const location = text(entry?.in);
  if (name === undefined || (location !== "path" && location !== "query" && location !== "header")) return undefined;
  return { name, location, required: entry?.required === true || location === "path", schema: entry?.schema === undefined ? {} : compactSchema(document, entry.schema) };
};

const requestBody = (document: Record<string, unknown>, value: unknown): { readonly accepts: boolean; readonly required: boolean; readonly schema: Record<string, unknown> } => {
  const body = localComponent(document, value, "requestBodies");
  const content = record(body?.content);
  const json = record(content?.["application/json"]);
  return json === undefined ? { accepts: false, required: false, schema: {} } : { accepts: true, required: body?.required === true, schema: json.schema === undefined ? {} : compactSchema(document, json.schema) };
};

const recipeFor = (operation: Operation): string => JSON.stringify({
  schema: "OpenApiDeliveryRecipeV1",
  operationKey: operation.key,
  method: operation.method,
  path: operation.path,
  server: operation.server,
  parameters: operation.parameters.map(({ name, location, required }) => ({ name, location, required })),
  acceptsBody: operation.acceptsBody,
  bodyRequired: operation.bodyRequired,
} satisfies OpenApiDeliveryRecipeV1);

const recipe = (value: string | undefined, operationKey: string): OpenApiDeliveryRecipeV1 | undefined => {
  if (value === undefined || value.length > 65_536) return undefined;
  let parsed: Record<string, unknown> | undefined;
  try { parsed = record(JSON.parse(value)); } catch { return undefined; }
  if (parsed?.schema !== "OpenApiDeliveryRecipeV1" || parsed.operationKey !== operationKey || typeof parsed.path !== "string" || !parsed.path.startsWith("/") || typeof parsed.server !== "string" || !methods.has(String(parsed.method).toLowerCase()) || typeof parsed.acceptsBody !== "boolean" || typeof parsed.bodyRequired !== "boolean" || !Array.isArray(parsed.parameters)) return undefined;
  try { new URL(parsed.server); } catch { return undefined; }
  const parameters = parsed.parameters.map((entry) => {
    const item = record(entry);
    if (typeof item?.name !== "string" || item.name.length === 0 || (item.location !== "path" && item.location !== "query" && item.location !== "header") || typeof item.required !== "boolean") return undefined;
    return { name: item.name, location: item.location, required: item.required } as const;
  });
  if (parameters.some((entry) => entry === undefined)) return undefined;
  return { schema: "OpenApiDeliveryRecipeV1", operationKey, method: String(parsed.method).toUpperCase() as OpenApiMethod, path: parsed.path, server: parsed.server, parameters: parameters as OpenApiDeliveryRecipeV1["parameters"], acceptsBody: parsed.acceptsBody, bodyRequired: parsed.bodyRequired };
};

const read = (source: string, document: Record<string, unknown>): readonly Operation[] | undefined => {
  const version = text(document.openapi);
  if (version === undefined || (!version.startsWith("3.0.") && !version.startsWith("3.1."))) return undefined;
  const paths = record(document.paths);
  if (paths === undefined) return undefined;
  const documentServer = firstServer(document.servers);
  const resolved = new Map<string, string | undefined>();
  const serverAt = (named: string): string | undefined => {
    if (!resolved.has(named)) { try { resolved.set(named, new URL(named, source).toString().replace(/\/$/, "")); } catch { resolved.set(named, undefined); } }
    return resolved.get(named);
  };
  const operations: Operation[] = [];
  for (const [path, item] of Object.entries(paths)) {
    const pathItem = record(item);
    if (pathItem === undefined || !path.startsWith("/")) return undefined;
    const pathParameters = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
    const pathServer = firstServer(pathItem.servers) ?? documentServer;
    for (const [method, raw] of Object.entries(pathItem)) {
      if (!methods.has(method.toLowerCase())) continue;
      const operation = record(raw);
      if (operation === undefined) return undefined;
      const named = firstServer(operation.servers) ?? pathServer;
      const server = named === undefined ? undefined : serverAt(named);
      if (server === undefined) return undefined;
      const key = text(operation.operationId) ?? `${method.toLowerCase()}:${path}`;
      if (!operationKeyPattern.test(key)) return undefined;
      const parameters = [...pathParameters, ...(Array.isArray(operation.parameters) ? operation.parameters : [])].map((value) => parameter(document, value));
      if (parameters.some((entry) => entry === undefined)) return undefined;
      const resolvedParameters = parameters as Parameter[];
      const body = requestBody(document, operation.requestBody);
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const entry of resolvedParameters) { properties[entry.name] = entry.schema; if (entry.required) required.push(entry.name); }
      if (body.accepts) { properties.body = body.schema; if (body.required) required.push("body"); }
      operations.push({ key, method: method.toUpperCase() as OpenApiMethod, path, server, label: text(operation.summary) ?? key, description: text(operation.description) ?? "", schema: JSON.stringify({ type: "object", properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false }), parameters: resolvedParameters, acceptsBody: body.accepts, bodyRequired: body.required });
      if (operations.length > maximumOperations) return undefined;
    }
  }
  const keys = new Set(operations.map((operation) => operation.key));
  return keys.size === operations.length && operations.length > 0 ? operations : undefined;
};

/**
 * How Connect may go on to an address a server named, from a call the owner
 * started at `start`: why it may not, or how the next call must connect.
 *
 * The same host is the owner's own choice and goes as it is, except from https
 * down to plain http. Any other host must be https, and the call connects only
 * to an address that is public when it connects. That holds wherever the call
 * started, so an API on the owner's own network cannot send a call on to
 * another machine there either. The start is never looked up again.
 */
const onward = (start: URL, to: URL): { readonly refusal: string } | { readonly requireCheckedAddress?: true } => {
  if (to.host === start.host) return start.protocol === "https:" && to.protocol !== "https:" ? { refusal: "it drops https" } : {};
  if (to.protocol !== "https:") return { refusal: "it is not an https address" };
  return { requireCheckedAddress: true };
};
const notPublic = "it points at an address that is not public. Connect sends a call on to another host only when that host is public, even when the API runs on your own network";
const notChecked = (refusal: "address_not_public" | "proxy_cannot_check"): string => refusal === "address_not_public" ? notPublic : "Connect cannot check this address through your proxy";

/**
 * The spec names each operation's server, so the first call to it is a hop
 * from the spec's own address. Two loopback hosts are both the owner's machine.
 */
const serverRoute = (source: string, server: string): ReturnType<typeof onward> => {
  const start = new URL(source);
  const to = new URL(server);
  if (loopbackHost(start.hostname) && loopbackHost(to.hostname)) return {};
  const route = onward(start, to);
  return "requireCheckedAddress" in route && literalAddressIsPublic(to.hostname) === false ? { refusal: notPublic } : route;
};
const serverRefused = (server: string, because: string): string => `This API description names ${new URL(server).host} as its server, and Connect will not call it because ${because}. Ask the API's owner for its https address, or add the description from the same host as the server.`;

/**
 * A spec that names a public server over plain http is asked once over https on
 * the same host. Many such servers moved to https and now answer the old
 * address with a redirect, so the https address is kept whenever it answers.
 * The server is named by the spec, so the probe goes only where `onward` lets
 * a call from the spec's own address go.
 */
const secureServer = async (server: string, source: string): Promise<string> => {
  const address = new URL(server);
  if (address.protocol !== "http:" || loopbackHost(address.hostname)) return server;
  address.protocol = "https:";
  try {
    const route = onward(new URL(source), address);
    if ("refusal" in route) return server;
    await sendOutbound({ url: address.toString(), method: "HEAD", timeoutMs: 5_000, overallTimeoutMs: 5_000, maximumBytes: 64 * 1024, ...route });
    return address.toString().replace(/\/$/, "");
  } catch { return server; }
};
const maximumRedirects = 3;
const keyOverPlainHttp = (origin: string): string => `Connect will not send your key to ${origin} over plain http. Ask the API's owner for its https address, then add the source again with it.`;

const sourceDocument = async (source: string): Promise<Record<string, unknown> | undefined> => {
  try {
    const answer = await sendOutbound({ url: source, method: "GET", headers: { accept: "application/json, application/yaml, text/yaml" }, timeoutMs: 15_000, overallTimeoutMs: 15_000, maximumBytes: maximumSpecBytes });
    return answer.status >= 200 && answer.status <= 299 ? parse(answer.body) : undefined;
  } catch { return undefined; }
};

export const createOpenApiProtocolAdapter = (): ProtocolAdapter => ({
  discoverTools: async (source, secret) => {
    const document = await sourceDocument(source);
    if (document === undefined) return undefined;
    const operations = read(source, document);
    if (operations === undefined) return undefined;
    const serverLabel = text(record(document.info)?.title) ?? "OpenAPI";
    const protocolVersion = text(document.openapi) ?? "";
    const named = [...new Set(operations.map((operation) => operation.server))];
    if (named.length > maximumServers) return { serverLabel, protocolVersion, tools: [], refusal: `This API description names ${named.length} servers, and Connect reads at most ${maximumServers} for one source. Ask the API's owner for a description with fewer servers, or add each part as its own source.` };
    const secured = new Map(await Promise.all(named.map(async (server) => [server, await secureServer(server, source)] as const)));
    for (const server of new Set(secured.values())) {
      const route = serverRoute(source, server);
      if ("refusal" in route) return { serverLabel, protocolVersion, tools: [], refusal: serverRefused(server, route.refusal) };
    }
    // A key for a server that only speaks plain http could never be sent.
    const plain = [...secured.values()].find((server) => secret !== undefined && !mayCarryCredential(server));
    if (plain !== undefined) return { serverLabel, protocolVersion, tools: [], refusal: keyOverPlainHttp(new URL(plain).origin) };
    return { serverLabel, protocolVersion, tools: operations.map((operation) => ({ operationKey: operation.key, label: operation.label.slice(0, 128), description: operation.description.slice(0, 2048), inputSchema: operation.schema, deliveryRecipe: recipeFor({ ...operation, server: secured.get(operation.server)! }) })) };
  },
  callTool: async (source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience) => {
    const operation = recipe(deliveryRecipe, operationKey);
    if (operation === undefined) return { outcome: "refused", message: "This OpenAPI catalogue entry has no valid durable delivery recipe; reconnect the source." };
    let sourceOrigin: string;
    let serverOrigin: string;
    let audienceOrigin: string | undefined;
    let first: ReturnType<typeof onward>;
    try {
      sourceOrigin = new URL(source).origin;
      serverOrigin = new URL(operation.server).origin;
      audienceOrigin = credentialAudience === undefined ? undefined : new URL(credentialAudience).origin;
      first = serverRoute(source, operation.server);
    } catch { return { outcome: "refused", message: "This OpenAPI server cannot carry the owner's credential safely." }; }
    // A recipe stored by an older build is checked again, not trusted.
    if ("refusal" in first) return { outcome: "refused", message: serverRefused(operation.server, first.refusal) };
    if (secret !== undefined && !mayCarryCredential(operation.server)) return { outcome: "refused", message: keyOverPlainHttp(serverOrigin) };
    if (secret !== undefined && serverOrigin !== sourceOrigin && serverOrigin !== audienceOrigin) return { outcome: "refused", message: "This OpenAPI server cannot carry the owner's credential safely." };
    let target: URL;
    try {
      let path = operation.path;
      for (const parameter of operation.parameters.filter((entry) => entry.location === "path")) {
        const value = input[parameter.name];
        if (value === undefined && parameter.required) return { outcome: "refused", message: `The OpenAPI operation requires path field ${parameter.name}.` };
        if (value !== undefined) path = path.replace(`{${parameter.name}}`, encodeURIComponent(String(value)));
      }
      if (/\{[^}]+\}/.test(path)) return { outcome: "refused", message: "The OpenAPI operation has an unresolved path field." };
      target = new URL(`${operation.server}${path}`);
      for (const parameter of operation.parameters.filter((entry) => entry.location === "query")) {
        const value = input[parameter.name];
        if (value === undefined && parameter.required) return { outcome: "refused", message: `The OpenAPI operation requires query field ${parameter.name}.` };
        if (value !== undefined) target.searchParams.set(parameter.name, String(value));
      }
    } catch { return { outcome: "refused", message: "The OpenAPI operation could not form a safe request URL." }; }
    try {
      const headers: Record<string, string> = { accept: "application/json, text/plain;q=0.9, */*;q=0.1", ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) };
      for (const parameter of operation.parameters.filter((entry) => entry.location === "header")) {
        const value = input[parameter.name];
        if (value === undefined && parameter.required) return { outcome: "refused", message: `The OpenAPI operation requires header field ${parameter.name}.` };
        if (value !== undefined) headers[parameter.name] = String(value);
      }
      const body = operation.acceptsBody && input.body !== undefined ? JSON.stringify(input.body) : undefined;
      if (operation.bodyRequired && body === undefined) return { outcome: "refused", message: "The OpenAPI operation requires a JSON body." };
      if (body !== undefined) headers["content-type"] = "application/json";
      const withoutCredential = Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "authorization"));
      const budget = Math.max(1, Math.min(60_000, budgetMs ?? 60_000));
      // A read may follow a redirect a few hops, over https only. The key goes
      // only to the host the owner connected; any other host gets the call
      // without it.
      let address = target;
      let answer: Awaited<ReturnType<typeof sendOutbound>>;
      try { answer = await sendOutbound({ url: address.toString(), method: operation.method, headers, body, timeoutMs: budget, overallTimeoutMs: budget, maximumBytes: 1024 * 1024, ...first }); }
      catch (error) { if (error instanceof OutboundTransportError && error.refusal !== undefined) return { outcome: "refused", message: serverRefused(operation.server, notChecked(error.refusal)) }; throw error; }
      for (let hop = 0; (operation.method === "GET" || operation.method === "HEAD") && answer.status >= 300 && answer.status <= 399 && answer.headers.location !== undefined; hop += 1) {
        let next: URL;
        try { next = new URL(answer.headers.location, address); } catch { return { outcome: "refused", message: "The OpenAPI server sent this call on to an address that is not a URL. Ask the API's owner for its current address." }; }
        const route = hop >= maximumRedirects ? { refusal: `it is more than ${maximumRedirects} redirects away` } : onward(target, next);
        const unfollowed = (because: string) => ({ outcome: "refused" as const, message: `The OpenAPI server sent this call on to ${next.host}, and Connect did not follow because ${because}. Ask the API's owner for its current https address, then add the source again with it.` });
        if ("refusal" in route) return unfollowed(route.refusal);
        address = next;
        try { answer = await sendOutbound({ url: address.toString(), method: operation.method, headers: address.host === target.host ? headers : withoutCredential, timeoutMs: budget, overallTimeoutMs: budget, maximumBytes: 1024 * 1024, ...route }); }
        catch (error) { if (error instanceof OutboundTransportError && error.refusal !== undefined) return unfollowed(notChecked(error.refusal)); throw error; }
      }
      if (answer.status < 200 || answer.status > 299) return { outcome: "refused", message: `The OpenAPI server returned HTTP ${answer.status}.` };
      const result = parse(answer.body);
      return { outcome: "answered", result: result ?? { contentType: answer.headers["content-type"] ?? "", body: answer.body } };
    } catch { return { outcome: "unreachable", message: "The OpenAPI server did not answer." }; }
  },
});
