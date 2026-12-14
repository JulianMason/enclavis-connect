import { load } from "js-yaml";
import { routeOperationLabel } from "../../contracts/operation-label.js";
import { loopbackHost } from "../agents/adapters/local-address.js";
import { mayCarryCredential, OutboundTransportError, sendOutbound } from "../upstream/http-request.js";
import { bodyMediaOf, encodeBody, multipartFiles, type BodyMedia } from "./openapi-body.js";
import { fromSwagger2 } from "./openapi-swagger.js";
import type { ProtocolAdapter } from "./registry.js";
import { addressRefusal, listedServerRoute, onward, type Route, serverRefused, serverRoute } from "./server-route.js";

// OpenAPI 3.2 adds query, for the QUERY method.
const methods = new Set<string>(["get", "put", "post", "delete", "patch", "head", "options", "query"]);
type OpenApiMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS" | "QUERY";
type Location = "path" | "query" | "header" | "cookie" | "querystring";
const locations = new Set<unknown>(["path", "query", "header", "cookie", "querystring"]);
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
/** The servers a `servers` list names, first one first. A path or an operation may name its own. */
const serversOf = (value: unknown): readonly string[] | undefined => {
  const named = Array.isArray(value) ? value.map((entry) => text(record(entry)?.url)).filter((url): url is string => url !== undefined) : [];
  return named.length === 0 ? undefined : named;
};
const maximumServers = 8;

interface Parameter {
  readonly name: string;
  readonly location: Location;
  readonly required: boolean;
  readonly schema: Record<string, unknown>;
}

interface Operation {
  readonly key: string;
  readonly method: OpenApiMethod;
  readonly path: string;
  readonly server: string;
  /** Other servers the description names for this operation; the owner may choose one for the source. */
  readonly others: readonly string[];
  readonly label: string;
  readonly description: string;
  readonly schema: string;
  readonly parameters: readonly Parameter[];
  readonly acceptsBody: boolean;
  readonly bodyRequired: boolean;
  readonly bodyMedia: BodyMedia;
  readonly files: readonly string[];
}

/** The immutable, secret-free delivery contract stored beside the catalogue row. */
interface OpenApiDeliveryRecipeV1 {
  readonly schema: "OpenApiDeliveryRecipeV1";
  readonly operationKey: string;
  readonly method: OpenApiMethod;
  readonly path: string;
  readonly server: string;
  /** Other servers the description names; absent when it names one, so a recipe an older build stored reads the same. */
  readonly others?: readonly string[];
  readonly parameters: readonly Pick<Parameter, "name" | "location" | "required">[];
  readonly acceptsBody: boolean;
  readonly bodyRequired: boolean;
  /** Absent for JSON, so a recipe an older build stored reads the same. */
  readonly bodyMedia?: BodyMedia;
  readonly files?: readonly string[];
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
  return Object.fromEntries(Object.entries(object).map(([key, member]) => [key, key === "$ref" ? undefined : Array.isArray(member) ? member.map((item) => record(item) ? localSchema(document, item, depth + 1, context) : item) : record(member) ? localSchema(document, member, depth + 1, context) : member]).filter((entry): entry is [string, unknown] => entry[1] !== undefined));
};

/* An operation's parameters and body share one context, so every #/$defs/ reference finds its schema at the root of the input. */
const parameter = (document: Record<string, unknown>, value: unknown, context: SchemaContext): Parameter | undefined => {
  const entry = localComponent(document, value, "parameters");
  const name = text(entry?.name);
  const location = text(entry?.in);
  if (name === undefined || !locations.has(location)) return undefined;
  // A querystring parameter (OpenAPI 3.2) is the whole query, described by its content as an object of fields.
  const schema = location === "querystring" ? record(Object.values(record(entry?.content) ?? {})[0])?.schema ?? { type: "object" } : entry?.schema;
  return { name, location: location as Location, required: entry?.required === true || location === "path", schema: schema === undefined ? {} : localSchema(document, schema, 0, context) };
};

const requestBody = (document: Record<string, unknown>, value: unknown, context: SchemaContext): { readonly accepts: boolean; readonly required: boolean; readonly schema: Record<string, unknown>; readonly media: BodyMedia; readonly files: readonly string[] } => {
  const body = localComponent(document, value, "requestBodies");
  const chosen = bodyMediaOf(record(body?.content));
  if (chosen === undefined) return { accepts: false, required: false, schema: {}, media: "json", files: [] };
  const schema = chosen.entry.schema === undefined ? {} : localSchema(document, chosen.entry.schema, 0, context);
  const multipart = chosen.media === "multipart" ? multipartFiles(schema, context.defs) : { files: [], schema };
  return { accepts: true, required: body?.required === true, schema: multipart.schema, media: chosen.media, files: multipart.files };
};

const recipeFor = (operation: Operation): string => JSON.stringify({
  schema: "OpenApiDeliveryRecipeV1",
  operationKey: operation.key,
  method: operation.method,
  path: operation.path,
  server: operation.server,
  ...(operation.others.length === 0 ? {} : { others: operation.others }),
  parameters: operation.parameters.map(({ name, location, required }) => ({ name, location, required })),
  acceptsBody: operation.acceptsBody,
  bodyRequired: operation.bodyRequired,
  ...(operation.bodyMedia === "json" ? {} : { bodyMedia: operation.bodyMedia }),
  ...(operation.files.length === 0 ? {} : { files: operation.files }),
} satisfies OpenApiDeliveryRecipeV1);

const recipe = (value: string | undefined, operationKey: string): OpenApiDeliveryRecipeV1 | undefined => {
  if (value === undefined || value.length > 65_536) return undefined;
  let parsed: Record<string, unknown> | undefined;
  try { parsed = record(JSON.parse(value)); } catch { return undefined; }
  if (parsed?.schema !== "OpenApiDeliveryRecipeV1" || parsed.operationKey !== operationKey || typeof parsed.path !== "string" || !parsed.path.startsWith("/") || typeof parsed.server !== "string" || !methods.has(String(parsed.method).toLowerCase()) || typeof parsed.acceptsBody !== "boolean" || typeof parsed.bodyRequired !== "boolean" || !Array.isArray(parsed.parameters)) return undefined;
  try { new URL(parsed.server); } catch { return undefined; }
  const parameters = parsed.parameters.map((entry) => {
    const item = record(entry);
    if (typeof item?.name !== "string" || item.name.length === 0 || !locations.has(item.location) || typeof item.required !== "boolean") return undefined;
    return { name: item.name, location: item.location as Location, required: item.required } as const;
  });
  if (parameters.some((entry) => entry === undefined)) return undefined;
  const bodyMedia = parsed.bodyMedia ?? "json";
  const files = parsed.files ?? [];
  const others = parsed.others ?? [];
  if (!Array.isArray(others) || others.some((server) => typeof server !== "string" || !URL.canParse(server))) return undefined;
  if ((bodyMedia !== "json" && bodyMedia !== "form" && bodyMedia !== "multipart") || !Array.isArray(files) || files.some((name) => typeof name !== "string")) return undefined;
  return { schema: "OpenApiDeliveryRecipeV1", operationKey, method: String(parsed.method).toUpperCase() as OpenApiMethod, path: parsed.path, server: parsed.server, ...(others.length === 0 ? {} : { others: others as string[] }), parameters: parameters as OpenApiDeliveryRecipeV1["parameters"], acceptsBody: parsed.acceptsBody, bodyRequired: parsed.bodyRequired, bodyMedia, files: files as string[] };
};

const read = (source: string, document: Record<string, unknown>): readonly Operation[] | undefined => {
  const version = text(document.openapi);
  if (version === undefined || !/^3\.[012]\./.test(version)) return undefined;
  const paths = record(document.paths);
  if (paths === undefined) return undefined;
  const documentServers = serversOf(document.servers);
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
    const pathServers = serversOf(pathItem.servers) ?? documentServers;
    for (const [method, raw] of Object.entries(pathItem)) {
      if (!methods.has(method.toLowerCase())) continue;
      const operation = record(raw);
      if (operation === undefined) return undefined;
      const named = serversOf(operation.servers) ?? pathServers;
      const server = named === undefined ? undefined : serverAt(named[0]!);
      if (server === undefined) return undefined;
      const others = [...new Set((named ?? []).slice(1).map(serverAt).filter((url): url is string => url !== undefined && url !== server))];
      const key = text(operation.operationId) ?? `${method.toLowerCase()}:${path}`;
      if (!operationKeyPattern.test(key)) return undefined;
      const context: SchemaContext = { defs: {}, visiting: new Set() };
      const parameters = [...pathParameters, ...(Array.isArray(operation.parameters) ? operation.parameters : [])].map((value) => parameter(document, value, context));
      if (parameters.some((entry) => entry === undefined)) return undefined;
      const resolvedParameters = parameters as Parameter[];
      const body = requestBody(document, operation.requestBody, context);
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const entry of resolvedParameters) { properties[entry.name] = entry.schema; if (entry.required) required.push(entry.name); }
      if (body.accepts) { properties.body = body.schema; if (body.required) required.push("body"); }
      operations.push({ key, method: method.toUpperCase() as OpenApiMethod, path, server, others, label: text(operation.summary) ?? routeOperationLabel(key) ?? key, description: text(operation.description) ?? "", schema: JSON.stringify({ type: "object", properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false, ...(Object.keys(context.defs).length === 0 ? {} : { $defs: context.defs }) }), parameters: resolvedParameters, acceptsBody: body.accepts, bodyRequired: body.required, bodyMedia: body.media, files: body.files });
      if (operations.length > maximumOperations) return undefined;
    }
  }
  const keys = new Set(operations.map((operation) => operation.key));
  return keys.size === operations.length && operations.length > 0 ? operations : undefined;
};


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
/* A cookie value carries no space, quote, comma, semicolon or backslash, so any of those, and any other text, is percent encoded. */
const cookieText = (value: string): string => value.replace(/[^\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]/gu, (character) => encodeURIComponent(character));
const keyOverPlainHttp = (origin: string): string => `Connect will not send your key to ${origin} over plain http. Ask the API's owner for its https address, then add the source again with it.`;

const sourceDocument = async (source: string): Promise<Record<string, unknown> | undefined> => {
  try {
    const answer = await sendOutbound({ url: source, method: "GET", headers: { accept: "application/json, application/yaml, text/yaml" }, timeoutMs: 15_000, overallTimeoutMs: 15_000, maximumBytes: maximumSpecBytes });
    return answer.status >= 200 && answer.status <= 299 ? parse(answer.body) : undefined;
  } catch { return undefined; }
};

/** The first reference to another file, which Connect never fetches. */
const externalReference = (document: Record<string, unknown>): string | undefined => {
  const pending: unknown[] = [document];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) { pending.push(...value); continue; }
    const object = record(value);
    if (object === undefined) continue;
    if (typeof object.$ref === "string" && !object.$ref.startsWith("#")) return object.$ref;
    pending.push(...Object.values(object));
  }
  return undefined;
};
/** Why Connect will not call `server` for this source, or undefined. A key goes only to the host it is bound to: the source's own, or its sign in's audience. */
export const serverCallRefusal = (source: string, server: string, keyed: boolean, credentialAudience: string | undefined): string | undefined => {
  let route: Route;
  let bound: boolean;
  try {
    const origin = new URL(server).origin;
    bound = origin === new URL(source).origin || credentialAudience !== undefined && origin === new URL(credentialAudience).origin;
    route = serverRoute(source, server);
  } catch { return "This OpenAPI server cannot carry the owner's credential safely."; }
  // A recipe stored by an older build is checked again, not trusted.
  if ("refusal" in route) return serverRefused(server, route.refusal);
  if (keyed && !mayCarryCredential(server)) return keyOverPlainHttp(new URL(server).origin);
  return keyed && !bound ? "This OpenAPI server cannot carry the owner's credential safely." : undefined;
};

/** The servers a source's stored recipes name, so an owner's choice is one of them. */
export const namedServers = (recipes: readonly string[]): ReadonlySet<string> => new Set(recipes.flatMap((stored) => {
  try { const parsed = record(JSON.parse(stored)); return parsed?.schema === "OpenApiDeliveryRecipeV1" ? [parsed.server, ...(Array.isArray(parsed.others) ? parsed.others : [])].filter((server): server is string => typeof server === "string") : []; } catch { return []; }
}));
const otherServers = (operation: { readonly server: string; readonly others?: readonly string[] }): string => (operation.others ?? []).length === 0 ? "" : ` Connect calls ${operation.server}. Other servers this API names: ${operation.others!.join(", ")}.`;

/** A tool's description naming the server it calls: the owner's choice where this operation names it, else its first. */
export const describedWithServer = (description: string, operationKey: string, deliveryRecipe: string, chosen: string | undefined): string => {
  const stored = chosen === undefined ? undefined : recipe(deliveryRecipe, operationKey);
  if (stored === undefined || chosen === undefined || stored.others?.includes(chosen) !== true) return description;
  const written = otherServers(stored).trimStart();
  if (!description.endsWith(written)) return description;
  const now = otherServers({ server: chosen, others: [stored.server, ...stored.others.filter((server) => server !== chosen)] });
  return `${description.slice(0, description.length - written.length).trimEnd().slice(0, 2048 - now.length)}${now}`.trim();
};

export const createOpenApiProtocolAdapter = (): ProtocolAdapter => ({
  discoverTools: async (source, secret) => {
    const given = await sourceDocument(source);
    if (given === undefined) return undefined;
    const serverLabel = text(record(given.info)?.title) ?? "OpenAPI";
    const protocolVersion = text(given.openapi) ?? text(given.swagger) ?? "";
    const outside = externalReference(given);
    if (outside !== undefined) return { serverLabel, protocolVersion, tools: [], refusal: `This API description points to ${outside.slice(0, 200)}, a part kept in another file. Connect reads only the one file you gave and never fetches others, so it did not add this source. Ask the API's owner for the description as one file.` };
    const document = given.swagger === "2.0" ? fromSwagger2(given, source) : given;
    const operations = read(source, document);
    if (operations === undefined) return undefined;
    const named = [...new Set(operations.map((operation) => operation.server))];
    if (named.length > maximumServers) return { serverLabel, protocolVersion, tools: [], refusal: `This API description names ${named.length} servers, and Connect reads at most ${maximumServers} for one source. Ask the API's owner for a description with fewer servers, or add each part as its own source.` };
    const secured = new Map(await Promise.all(named.map(async (server) => [server, await secureServer(server, source)] as const)));
    for (const server of new Set(secured.values())) {
      const route = await listedServerRoute(source, server);
      if ("refusal" in route) return { serverLabel, protocolVersion, tools: [], refusal: serverRefused(server, route.refusal) };
    }
    // A key for a server that only speaks plain http could never be sent.
    const plain = [...secured.values()].find((server) => secret !== undefined && !mayCarryCredential(server));
    if (plain !== undefined) return { serverLabel, protocolVersion, tools: [], refusal: keyOverPlainHttp(new URL(plain).origin) };
    return { serverLabel, protocolVersion, tools: operations.map((found) => {
      const operation = { ...found, server: secured.get(found.server)! };
      const servers = otherServers(operation);
      return { operationKey: operation.key, label: operation.label.slice(0, 128), description: `${operation.description.slice(0, 2048 - servers.length)}${servers}`.trim(), inputSchema: operation.schema, deliveryRecipe: recipeFor(operation) };
    }) };
  },
  callTool: async (source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience, context) => {
    const stored = recipe(deliveryRecipe, operationKey);
    if (stored === undefined) return { outcome: "refused", message: "This OpenAPI catalogue entry has no valid durable delivery recipe; reconnect the source." };
    // The owner's chosen server, where this operation's description names it; otherwise its first.
    const operation = context?.server !== undefined && stored.others?.includes(context.server) === true ? { ...stored, server: context.server } : stored;
    const refusal = serverCallRefusal(source, operation.server, secret !== undefined, credentialAudience);
    if (refusal !== undefined) return { outcome: "refused", message: refusal };
    const first = serverRoute(source, operation.server) as Exclude<Route, { readonly refusal: string }>;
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
      for (const parameter of operation.parameters.filter((entry) => entry.location === "querystring")) {
        const value = input[parameter.name];
        if (value === undefined && parameter.required) return { outcome: "refused", message: `The OpenAPI operation requires query field ${parameter.name}.` };
        if (value === undefined) continue;
        const fields = record(value);
        if (fields === undefined) return { outcome: "refused", message: `The OpenAPI operation takes ${parameter.name} as an object of query fields.` };
        target.search = new URLSearchParams(Object.entries(fields).map(([name, field]) => [name, typeof field === "string" ? field : JSON.stringify(field)])).toString();
      }
    } catch { return { outcome: "refused", message: "The OpenAPI operation could not form a safe request URL." }; }
    try {
      const headers: Record<string, string> = { accept: "application/json, text/plain;q=0.9, */*;q=0.1", ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) };
      for (const parameter of operation.parameters.filter((entry) => entry.location === "header")) {
        const value = input[parameter.name];
        if (value === undefined && parameter.required) return { outcome: "refused", message: `The OpenAPI operation requires header field ${parameter.name}.` };
        if (value !== undefined) headers[parameter.name] = String(value);
      }
      const cookies: string[] = [];
      for (const parameter of operation.parameters.filter((entry) => entry.location === "cookie")) {
        const value = input[parameter.name];
        if (value === undefined && parameter.required) return { outcome: "refused", message: `The OpenAPI operation requires cookie field ${parameter.name}.` };
        if (value !== undefined) cookies.push(`${cookieText(parameter.name)}=${cookieText(String(value))}`);
      }
      if (cookies.length > 0) headers.cookie = cookies.join("; ");
      const media = operation.bodyMedia ?? "json";
      const encoded = operation.acceptsBody && input.body !== undefined ? encodeBody(media, input.body, operation.files ?? [], context?.readArtifact) : undefined;
      if (operation.bodyRequired && encoded === undefined) return { outcome: "refused", message: `The OpenAPI operation requires ${media === "json" ? "a JSON body" : "a body of form fields"}.` };
      if (encoded !== undefined && "refused" in encoded) return { outcome: "refused", message: encoded.refused };
      const body = encoded?.body;
      if (encoded !== undefined) headers["content-type"] = encoded.type;
      const withoutCredential = Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "authorization"));
      const budget = Math.max(1, Math.min(60_000, budgetMs ?? 60_000));
      // A read may follow a redirect a few hops, over https only. The key goes
      // only to the host the owner connected; any other host gets the call
      // without it.
      let address = target;
      let answer: Awaited<ReturnType<typeof sendOutbound>>;
      try { answer = await sendOutbound({ withdrawn: context?.withdrawn, url: address.toString(), method: operation.method, headers, body, timeoutMs: budget, overallTimeoutMs: budget, maximumBytes: 1024 * 1024, ...first }); }
      catch (error) { const refused = addressRefusal(error); if (refused !== undefined) return { outcome: "refused", message: serverRefused(operation.server, refused) }; throw error; }
      for (let hop = 0; (operation.method === "GET" || operation.method === "HEAD") && answer.status >= 300 && answer.status <= 399 && answer.headers.location !== undefined; hop += 1) {
        let next: URL;
        try { next = new URL(answer.headers.location, address); } catch { return { outcome: "refused", message: "The OpenAPI server sent this call on to an address that is not a URL. Ask the API's owner for its current address." }; }
        const route = hop >= maximumRedirects ? { refusal: `it is more than ${maximumRedirects} redirects away` } : onward(target, next);
        const unfollowed = (because: string) => ({ outcome: "refused" as const, message: `The OpenAPI server sent this call on to ${next.host}, and Connect did not follow because ${because}. Ask the API's owner for its current https address, then add the source again with it.` });
        if ("refusal" in route) return unfollowed(route.refusal);
        address = next;
        if (context?.withdrawn?.()) return { outcome: "refused", message: "The schedule stopped before the redirect." };
        try { answer = await sendOutbound({ withdrawn: context?.withdrawn, url: address.toString(), method: operation.method, headers: address.host === target.host ? headers : withoutCredential, timeoutMs: budget, overallTimeoutMs: budget, maximumBytes: 1024 * 1024, ...route }); }
        catch (error) { const refused = addressRefusal(error); if (refused !== undefined) return unfollowed(refused); throw error; }
      }
      if (answer.status < 200 || answer.status > 299) return { outcome: "refused", message: `The OpenAPI server returned HTTP ${answer.status}.`, ...(answer.status === 401 ? { unauthorized: true as const } : {}) };
      // An image or audio answer comes back as an MCP content block, so the harness sees or hears it.
      if (answer.media !== undefined) { const mimeType = answer.headers["content-type"]!.split(";")[0]!.trim().toLowerCase(); return { outcome: "answered", result: { content: [{ type: mimeType.split("/")[0], data: answer.media.toString("base64"), mimeType }] } }; }
      const result = parse(answer.body);
      return { outcome: "answered", result: result ?? { contentType: answer.headers["content-type"] ?? "", body: answer.body } };
    } catch (error) {
      if (operation.method !== "GET" && operation.method !== "HEAD" && error instanceof OutboundTransportError && error.dispatch === "possibly_sent") return { outcome: "uncertain", message: "The OpenAPI change lost its answer." };
      return { outcome: "unreachable", message: "The OpenAPI server did not answer." };
    }
  },
});
