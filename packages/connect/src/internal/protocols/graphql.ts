import { mayCarryCredential, OutboundTransportError, sendOutbound } from "../upstream/http-request.js";
import type { ProtocolAdapter } from "./registry.js";

const maximumSchemaBytes = 4 * 1024 * 1024;
const maximumOperations = 4_096;
const maximumRecipeBytes = 65_536;
const scalarTypes = new Set(["String", "ID", "Int", "Float", "Boolean"]);

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const parse = (value: string): Record<string, unknown> | undefined => { try { return record(JSON.parse(value)); } catch { return undefined; } };

interface TypeRef { readonly kind: string; readonly name: string | undefined; readonly ofType: TypeRef | undefined }
interface Argument { readonly name: string; readonly required: boolean; readonly type: TypeRef }
interface Field { readonly name: string; readonly description: string; readonly args: readonly Argument[]; readonly type: TypeRef }
interface Type { readonly kind: string; readonly name: string; readonly fields: readonly Field[] }
interface Operation { readonly key: string; readonly kind: "query" | "mutation"; readonly field: Field; readonly endpoint: string; readonly schema: string; readonly label: string; readonly description: string; readonly query: string }

interface GraphqlDeliveryRecipeV1 {
  readonly schema: "GraphqlDeliveryRecipeV1";
  readonly operationKey: string;
  readonly kind: "query" | "mutation";
  readonly endpoint: string;
  readonly argumentNames: readonly string[];
  readonly requiredArgumentNames: readonly string[];
  readonly query: string;
}

const typeRef = (value: unknown, depth = 0): TypeRef | undefined => {
  if (depth > 16) return undefined;
  const item = record(value);
  const kind = text(item?.kind);
  if (kind === undefined) return undefined;
  const name = typeof item?.name === "string" ? item.name : undefined;
  const nested = item?.ofType === undefined || item.ofType === null ? undefined : typeRef(item.ofType, depth + 1);
  return { kind, name, ofType: nested };
};
const named = (value: TypeRef): string | undefined => value.name ?? (value.ofType === undefined ? undefined : named(value.ofType));
const graphqlType = (value: TypeRef): string => value.kind === "NON_NULL" ? `${value.ofType === undefined ? "Unknown" : graphqlType(value.ofType)}!` : value.kind === "LIST" ? `[${value.ofType === undefined ? "Unknown" : graphqlType(value.ofType)}]` : value.name ?? "Unknown";
const required = (value: TypeRef): boolean => value.kind === "NON_NULL";
const jsonSchema = (value: TypeRef): Record<string, unknown> => {
  if (value.kind === "NON_NULL" && value.ofType !== undefined) return jsonSchema(value.ofType);
  if (value.kind === "LIST") return { type: "array", items: value.ofType === undefined ? {} : jsonSchema(value.ofType) };
  if (value.name === "Int") return { type: "integer" };
  if (value.name === "Float") return { type: "number" };
  if (value.name === "Boolean") return { type: "boolean" };
  return { type: "string" };
};

const field = (value: unknown): Field | undefined => {
  const item = record(value);
  const name = text(item?.name);
  const returnType = typeRef(item?.type);
  if (name === undefined || returnType === undefined || !Array.isArray(item?.args)) return undefined;
  const args: Argument[] = [];
  for (const raw of item.args) {
    const argument = record(raw);
    const argumentName = text(argument?.name);
    const argumentType = typeRef(argument?.type);
    if (argumentName === undefined || argumentType === undefined) return undefined;
    args.push({ name: argumentName, required: required(argumentType), type: argumentType });
  }
  return { name, description: text(item.description) ?? "", args, type: returnType };
};

const schemaTypes = (schema: Record<string, unknown>): Map<string, Type> | undefined => {
  if (!Array.isArray(schema.types)) return undefined;
  const types = new Map<string, Type>();
  for (const raw of schema.types) {
    const item = record(raw);
    const name = text(item?.name);
    const kind = text(item?.kind);
    if (name === undefined || kind === undefined || !Array.isArray(item?.fields)) continue;
    const fields = item.fields.map(field);
    if (fields.some((entry) => entry === undefined)) return undefined;
    types.set(name, { name, kind, fields: fields as Field[] });
  }
  return types;
};

const selection = (ref: TypeRef, types: ReadonlyMap<string, Type>): string => {
  const name = named(ref);
  // A public endpoint can cap introspection before a non-null list reaches its
  // named item type.  It is still a composite-shaped result, so ask only for
  // `__typename`: that makes a bounded, read-only canary valid without
  // inventing fields or exceeding the endpoint's introspection depth limit.
  if (name === undefined) return ref.kind === "NON_NULL" || ref.kind === "LIST" ? "{ __typename }" : "";
  if (scalarTypes.has(name)) return "";
  const type = types.get(name);
  if (type === undefined || type.fields.length === 0) return "";
  const leaves = type.fields.filter((candidate) => candidate.args.length === 0 && scalarTypes.has(named(candidate.type) ?? "")).map((candidate) => candidate.name);
  return `{ ${leaves.length === 0 ? "__typename" : leaves.join(" ")} }`;
};

const recipeFor = (operation: Operation): string => JSON.stringify({
  schema: "GraphqlDeliveryRecipeV1", operationKey: operation.key, kind: operation.kind, endpoint: operation.endpoint,
  argumentNames: operation.field.args.map((argument) => argument.name), requiredArgumentNames: operation.field.args.filter((argument) => argument.required).map((argument) => argument.name), query: operation.query,
} satisfies GraphqlDeliveryRecipeV1);

const recipe = (value: string | undefined, operationKey: string): GraphqlDeliveryRecipeV1 | undefined => {
  if (value === undefined || value.length > maximumRecipeBytes) return undefined;
  const parsed = parse(value);
  if (parsed?.schema !== "GraphqlDeliveryRecipeV1" || parsed.operationKey !== operationKey || (parsed.kind !== "query" && parsed.kind !== "mutation") || typeof parsed.endpoint !== "string" || typeof parsed.query !== "string" || !Array.isArray(parsed.argumentNames) || !Array.isArray(parsed.requiredArgumentNames) || !parsed.argumentNames.every((name) => typeof name === "string") || !parsed.requiredArgumentNames.every((name) => typeof name === "string")) return undefined;
  try { new URL(parsed.endpoint); } catch { return undefined; }
  return parsed as unknown as GraphqlDeliveryRecipeV1;
};

// The argument branch sets the query depth, so a return type may take one more
// `ofType` level at the same depth and reach the item of `[Item!]!`. A deeper
// wrapper is rendered as a bounded `__typename` selection rather than making
// source discovery fail or emitting an invalid selection-less composite query.
const introspection = `query EnclavisConnectIntrospection { __schema { queryType { name } mutationType { name } types { kind name fields { name description args { name type { kind name ofType { kind name ofType { kind name } } } } type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } } } }`;

const fetchSchema = async (source: string, secret: string | undefined): Promise<Record<string, unknown> | undefined> => {
  if (secret !== undefined && !mayCarryCredential(source)) return undefined;
  try {
    const answer = await sendOutbound({ url: source, method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) }, body: JSON.stringify({ query: introspection, operationName: "EnclavisConnectIntrospection" }), timeoutMs: 15_000, overallTimeoutMs: 15_000, maximumBytes: maximumSchemaBytes });
    return answer.status >= 200 && answer.status <= 299 ? parse(answer.body) : undefined;
  } catch { return undefined; }
};

/** "query book" and "mutation addBook" read "Query book" and "Mutation add book", as the call log names them. */
const said = (words: string): string => { const spaced = words.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_+/g, " ").toLowerCase(); return `${spaced.charAt(0).toUpperCase()}${spaced.slice(1)}`; };

const operations = (source: string, response: Record<string, unknown>): readonly Operation[] | undefined => {
  const schema = record(record(response.data)?.__schema);
  if (schema === undefined) return undefined;
  const types = schemaTypes(schema);
  const roots: Array<{ readonly kind: "query" | "mutation"; readonly root: string | undefined }> = [
    { kind: "query", root: text(record(schema.queryType)?.name) },
    { kind: "mutation", root: text(record(schema.mutationType)?.name) },
  ];
  const found: Operation[] = [];
  for (const root of roots) {
    const type = root.root === undefined ? undefined : types?.get(root.root);
    if (type === undefined) continue;
    for (const current of type.fields) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(current.name)) return undefined;
      const key = `${root.kind}.${current.name}`;
      const properties: Record<string, unknown> = {};
      const requiredArguments: string[] = [];
      for (const argument of current.args) { properties[argument.name] = jsonSchema(argument.type); if (argument.required) requiredArguments.push(argument.name); }
      const variables = current.args.map((argument) => `$${argument.name}: ${graphqlType(argument.type)}`).join(", ");
      const passes = current.args.map((argument) => `${argument.name}: $${argument.name}`).join(", ");
      const query = `${root.kind} ${current.name.charAt(0).toUpperCase()}${current.name.slice(1)}${variables.length === 0 ? "" : `(${variables})`} { ${current.name}${passes.length === 0 ? "" : `(${passes})`}${selection(current.type, types ?? new Map()) ? ` ${selection(current.type, types ?? new Map())}` : ""} }`;
      found.push({ key, kind: root.kind, field: current, endpoint: source, schema: JSON.stringify({ type: "object", properties, ...(requiredArguments.length === 0 ? {} : { required: requiredArguments }), additionalProperties: false }), label: said(`${root.kind} ${current.name}`), description: current.description || `GraphQL ${root.kind} ${current.name}`, query });
      if (found.length > maximumOperations) return undefined;
    }
  }
  return found.length === 0 ? undefined : found;
};

export const createGraphqlProtocolAdapter = (): ProtocolAdapter => ({
  discoverTools: async (source, secret) => {
    const document = await fetchSchema(source, secret);
    const found = document === undefined ? undefined : operations(source, document);
    if (found === undefined) return undefined;
    return { serverLabel: "GraphQL", protocolVersion: "introspection", tools: found.map((operation) => ({ operationKey: operation.key, label: operation.label.slice(0, 128), description: operation.description.slice(0, 2048), inputSchema: operation.schema, deliveryRecipe: recipeFor(operation) })) };
  },
  callTool: async (source, secret, operationKey, deliveryRecipe, input, budgetMs, _audience, context) => {
    const operation = recipe(deliveryRecipe, operationKey);
    if (operation === undefined) return { outcome: "refused", message: "This GraphQL catalogue entry has no valid durable delivery recipe; reconnect the source." };
    if (operation.endpoint !== source || (secret !== undefined && !mayCarryCredential(operation.endpoint))) return { outcome: "refused", message: "This GraphQL endpoint cannot carry the owner's credential safely." };
    if (Object.keys(input).some((key) => !operation.argumentNames.includes(key))) return { outcome: "refused", message: "The GraphQL operation received an undeclared argument." };
    if (operation.requiredArgumentNames.some((name) => input[name] === undefined)) return { outcome: "refused", message: "The GraphQL operation is missing a required argument." };
    try {
      const answer = await sendOutbound({ withdrawn: context?.withdrawn, url: operation.endpoint, method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) }, body: JSON.stringify({ query: operation.query, variables: Object.keys(input).length === 0 ? undefined : input }), timeoutMs: Math.max(1, Math.min(60_000, budgetMs ?? 60_000)), overallTimeoutMs: Math.max(1, Math.min(60_000, budgetMs ?? 60_000)), maximumBytes: 1024 * 1024 });
      const response = parse(answer.body);
      if (answer.status >= 400 && answer.status < 500) return { outcome: "refused", message: `The GraphQL endpoint returned HTTP ${answer.status}.`, ...(answer.status === 401 ? { unauthorized: true as const } : {}) };
      if (answer.status < 200 || answer.status > 299 || response === undefined) return { outcome: "uncertain", message: "The GraphQL endpoint did not return a complete JSON response." };
      if (Array.isArray(response.errors) && response.errors.length > 0) return operation.kind === "query" ? { outcome: "refused", message: "The GraphQL endpoint refused this query." } : { outcome: "uncertain", message: "The GraphQL mutation returned errors after dispatch." };
      const data = record(response.data);
      return data === undefined ? { outcome: "refused", message: "The GraphQL endpoint did not return an object result." } : { outcome: "answered", result: data };
    } catch (error) {
      if (operation.kind !== "query" && error instanceof OutboundTransportError && error.dispatch === "possibly_sent") return { outcome: "uncertain", message: "The GraphQL mutation lost its answer." };
      return { outcome: "unreachable", message: "The GraphQL endpoint did not answer." };
    }
  },
});
