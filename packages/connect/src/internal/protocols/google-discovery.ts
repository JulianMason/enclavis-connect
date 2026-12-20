import { mayCarryCredential, OutboundTransportError, sendOutbound } from "../upstream/http-request.js";
import { callGoogleTool, isGoogleToolRecipe } from "./google-tools.js";
import type { ProtocolAdapter } from "./registry.js";
import { addressRefusal, listedServerRoute, type Route, serverRefused, serverRoute } from "./server-route.js";

// Compute Engine's public Discovery document is about 6.3 MiB. Keep the raw
// generation bounded, but admit that normal first-party document rather than
// silently excluding it from the C2 catalogue corpus.
const maximumDocumentBytes = 8 * 1024 * 1024;
const maximumOperations = 4_096;
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const parse = (value: string): Record<string, unknown> | undefined => { try { return record(JSON.parse(value)); } catch { return undefined; } };

interface Parameter { readonly name: string; readonly location: "path" | "query"; readonly required: boolean; readonly schema: Record<string, unknown> }
interface Operation { readonly key: string; readonly method: Method; readonly endpoint: string; readonly path: string; readonly parameters: readonly Parameter[]; readonly body: boolean; readonly bodyRequired: boolean; readonly label: string; readonly description: string; readonly schema: string }
interface Recipe { readonly schema: "GoogleDiscoveryDeliveryRecipeV1"; readonly operationKey: string; readonly method: Method; readonly endpoint: string; readonly path: string; readonly parameters: readonly Pick<Parameter, "name" | "location" | "required">[]; readonly body: boolean; readonly bodyRequired: boolean }

const jsonSchema = (raw: unknown): Record<string, unknown> => {
  const value = record(raw);
  const type = text(value?.type);
  if (type === "integer") return { type: "integer" };
  if (type === "number") return { type: "number" };
  if (type === "boolean") return { type: "boolean" };
  if (type === "array") return { type: "array", items: jsonSchema(value?.items) };
  return { type: "string" };
};
const recipeFor = (operation: Operation): string => JSON.stringify({ schema: "GoogleDiscoveryDeliveryRecipeV1", operationKey: operation.key, method: operation.method, endpoint: operation.endpoint, path: operation.path, parameters: operation.parameters.map(({ name, location, required }) => ({ name, location, required })), body: operation.body, bodyRequired: operation.bodyRequired } satisfies Recipe);
const recipe = (value: string | undefined, operationKey: string): Recipe | undefined => {
  if (value === undefined || value.length > 65_536) return undefined;
  const item = parse(value);
  if (item?.schema !== "GoogleDiscoveryDeliveryRecipeV1" || item.operationKey !== operationKey || !methods.has(String(item.method)) || typeof item.endpoint !== "string" || typeof item.path !== "string" || !item.path.startsWith("/") || !Array.isArray(item.parameters) || typeof item.body !== "boolean" || typeof item.bodyRequired !== "boolean") return undefined;
  try { new URL(item.endpoint); } catch { return undefined; }
  const parameters = item.parameters.map((raw) => { const entry = record(raw); return typeof entry?.name === "string" && (entry.location === "path" || entry.location === "query") && typeof entry.required === "boolean" ? { name: entry.name, location: entry.location, required: entry.required } : undefined; });
  if (parameters.some((entry) => entry === undefined)) return undefined;
  return { schema: "GoogleDiscoveryDeliveryRecipeV1", operationKey, method: item.method as Method, endpoint: item.endpoint, path: item.path, parameters: parameters as Recipe["parameters"], body: item.body, bodyRequired: item.bodyRequired };
};

export const discoveryDocument = async (source: string): Promise<Record<string, unknown> | undefined> => {
  try { const answer = await sendOutbound({ url: source, method: "GET", headers: { accept: "application/json" }, timeoutMs: 15_000, overallTimeoutMs: 15_000, maximumBytes: maximumDocumentBytes }); return answer.status >= 200 && answer.status <= 299 ? parse(answer.body) : undefined; } catch { return undefined; }
};

const compile = (source: string, value: Record<string, unknown>): readonly Operation[] | undefined => {
  const root = text(value.rootUrl);
  const servicePath = text(value.servicePath) ?? "";
  const title = text(value.title) ?? "Google API";
  if (root === undefined) return undefined;
  let endpoint: string;
  try { endpoint = new URL(servicePath.replace(/^\/+/, ""), root).toString().replace(/\/$/, ""); } catch { return undefined; }
  const all: Operation[] = [];
  const visit = (container: Record<string, unknown>, prefix: string): boolean => {
    const declared = record(container.methods) ?? {};
    for (const [name, raw] of Object.entries(declared)) {
      const method = record(raw); const path = text(method?.path); const httpMethod = text(method?.httpMethod)?.toUpperCase();
      if (path === undefined || httpMethod === undefined || !methods.has(httpMethod) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
      const parameters: Parameter[] = [];
      for (const [parameterName, parameterRaw] of Object.entries(record(method?.parameters) ?? {})) {
        const parameter = record(parameterRaw); const location = text(parameter?.location);
        if ((location !== "path" && location !== "query") || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(parameterName)) return false;
        parameters.push({ name: parameterName, location, required: parameter?.required === true || location === "path", schema: jsonSchema(parameter) });
      }
      const request = record(method?.request); const body = request !== undefined; const bodyRequired = request?.required === true;
      const properties: Record<string, unknown> = {}; const required: string[] = [];
      for (const parameter of parameters) { properties[parameter.name] = parameter.schema; if (parameter.required) required.push(parameter.name); }
      if (body) { properties.body = { type: "object" }; if (bodyRequired) required.push("body"); }
      const key = `${prefix}${name}`;
      all.push({ key, method: httpMethod as Method, endpoint, path: `/${path.replace(/^\/+/, "")}`, parameters, body, bodyRequired, label: text(method?.id) ?? key, description: text(method?.description) ?? `${title}: ${key}`, schema: JSON.stringify({ type: "object", properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false }) });
      if (all.length > maximumOperations) return false;
    }
    for (const [name, raw] of Object.entries(record(container.resources) ?? {})) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !visit(record(raw) ?? {}, `${prefix}${name}.`)) return false;
    return true;
  };
  return visit(value, "") && all.length > 0 && new Set(all.map((operation) => operation.key)).size === all.length ? all : undefined;
};

export const createGoogleDiscoveryProtocolAdapter = (): ProtocolAdapter => ({
  discoverTools: async (source) => {
    const value = await discoveryDocument(source); const operations = value === undefined ? undefined : compile(source, value);
    if (operations === undefined) return undefined;
    const serverLabel = text(value?.title) ?? "Google Discovery"; const protocolVersion = text(value?.revision) ?? "discovery";
    // Every operation shares the one endpoint the document names.
    const route = await listedServerRoute(source, operations[0]!.endpoint);
    if ("refusal" in route) return { serverLabel, protocolVersion, tools: [], refusal: serverRefused(operations[0]!.endpoint, route.refusal) };
    return { serverLabel, protocolVersion, tools: operations.map((operation) => ({ operationKey: operation.key, label: operation.label.slice(0, 128), description: operation.description.slice(0, 2048), inputSchema: operation.schema, deliveryRecipe: recipeFor(operation) })) };
  },
  callTool: async (source, secret, operationKey, deliveryRecipe, input, budgetMs, credentialAudience, context) => {
    if (isGoogleToolRecipe(deliveryRecipe)) return await callGoogleTool(secret, operationKey, deliveryRecipe, input, budgetMs, context?.withdrawn);
    const operation = recipe(deliveryRecipe, operationKey);
    if (operation === undefined) return { outcome: "refused", message: "This Google Discovery catalogue entry has no valid durable delivery recipe; reconnect the source." };
    let route: Route;
    try { route = serverRoute(source, operation.endpoint); } catch { return { outcome: "refused", message: "The Google operation could not form a safe request URL." }; }
    // A recipe stored by an older build is checked again, not trusted.
    if ("refusal" in route) return { outcome: "refused", message: serverRefused(operation.endpoint, route.refusal) };
    if (secret !== undefined && (!mayCarryCredential(operation.endpoint) || ![new URL(source).origin, credentialAudience].includes(new URL(operation.endpoint).origin))) return { outcome: "refused", message: "This Google API endpoint cannot carry the owner's credential safely." };
    if (Object.keys(input).some((key) => key !== "body" && !operation.parameters.some((parameter) => parameter.name === key))) return { outcome: "refused", message: "The Google operation received an undeclared argument." };
    let target: URL;
    try {
      let path = operation.path;
      for (const parameter of operation.parameters.filter((item) => item.location === "path")) { const value = input[parameter.name]; if (value === undefined && parameter.required) return { outcome: "refused", message: "The Google operation is missing a required path argument." }; if (value !== undefined) path = path.replace(`{${parameter.name}}`, encodeURIComponent(String(value))); }
      if (/\{[^}]+\}/.test(path)) return { outcome: "refused", message: "The Google operation has an unresolved path argument." };
      target = new URL(`${operation.endpoint}${path}`);
      for (const parameter of operation.parameters.filter((item) => item.location === "query")) { const value = input[parameter.name]; if (value === undefined && parameter.required) return { outcome: "refused", message: "The Google operation is missing a required query argument." }; if (value !== undefined) target.searchParams.set(parameter.name, String(value)); }
    } catch { return { outcome: "refused", message: "The Google operation could not form a safe request URL." }; }
    const body = operation.body && input.body !== undefined ? JSON.stringify(input.body) : undefined;
    if (operation.bodyRequired && body === undefined) return { outcome: "refused", message: "The Google operation requires a JSON body." };
    try {
      const answer = await sendOutbound({ withdrawn: context?.withdrawn, url: target.toString(), method: operation.method, headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) }, body, timeoutMs: Math.max(1, Math.min(60_000, budgetMs ?? 60_000)), overallTimeoutMs: Math.max(1, Math.min(60_000, budgetMs ?? 60_000)), maximumBytes: 1024 * 1024, ...route });
      if (answer.status < 200 || answer.status > 299) return { outcome: "refused", message: `The Google API returned HTTP ${answer.status}.` };
      const result = parse(answer.body); return result === undefined ? { outcome: "refused", message: "The Google API did not return a JSON object." } : { outcome: "answered", result };
    } catch (error) {
      if (operation.method !== "GET" && error instanceof OutboundTransportError && error.dispatch === "possibly_sent") return { outcome: "uncertain", message: "The Google API change lost its answer." };
      const refused = addressRefusal(error);
      return refused === undefined ? { outcome: "unreachable", message: "The Google API did not answer." } : { outcome: "refused", message: serverRefused(operation.endpoint, refused) };
    }
  },
});
