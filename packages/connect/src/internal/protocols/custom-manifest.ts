import { mayCarryCredential, OutboundTransportError, sendOutbound } from "../upstream/http-request.js";
import type { ProtocolAdapter } from "./registry.js";
import { addressRefusal, listedServerRoute, type Route, serverRefused, serverRoute } from "./server-route.js";

/**
 * A portable manifest is deliberately a small declaration language, rather
 * than a proxy request format.  It can name a finite set of operations at one
 * origin; it cannot accept an agent-written URL, method, or header set.
 */
const maximumManifestBytes = 1024 * 1024;
const maximumOperations = 4096;
const maximumRecipeBytes = 65_536;
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Location = "path" | "query" | "header";

const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const parse = (value: string): Record<string, unknown> | undefined => { try { return record(JSON.parse(value)); } catch { return undefined; } };
const validKey = (value: string): boolean => /^[A-Za-z0-9._:-]{1,256}$/.test(value);

interface Parameter { readonly name: string; readonly location: Location; readonly required: boolean; readonly schema: Record<string, unknown> }
interface Operation { readonly key: string; readonly label: string; readonly description: string; readonly method: Method; readonly path: string; readonly origin: string; readonly parameters: readonly Parameter[]; readonly body: boolean; readonly bodyRequired: boolean; readonly schema: string }
interface Recipe { readonly schema: "CustomManifestDeliveryRecipeV1"; readonly operationKey: string; readonly origin: string; readonly method: Method; readonly path: string; readonly parameters: readonly Pick<Parameter, "name" | "location" | "required">[]; readonly body: boolean; readonly bodyRequired: boolean }

const manifestParameter = (raw: unknown): Parameter | undefined => {
  const item = record(raw); const name = text(item?.name); const location = text(item?.in);
  if (name === undefined || !validKey(name) || (location !== "path" && location !== "query" && location !== "header")) return undefined;
  return { name, location, required: item?.required === true || location === "path", schema: record(item?.schema) ?? { type: "string" } };
};

const recipeFor = (operation: Operation): string => JSON.stringify({ schema: "CustomManifestDeliveryRecipeV1", operationKey: operation.key, origin: operation.origin, method: operation.method, path: operation.path, parameters: operation.parameters.map(({ name, location, required }) => ({ name, location, required })), body: operation.body, bodyRequired: operation.bodyRequired } satisfies Recipe);
const recipe = (value: string | undefined, operationKey: string): Recipe | undefined => {
  if (value === undefined || value.length > maximumRecipeBytes) return undefined;
  const item = parse(value);
  if (item?.schema !== "CustomManifestDeliveryRecipeV1" || item.operationKey !== operationKey || typeof item.origin !== "string" || !methods.has(String(item.method)) || typeof item.path !== "string" || !item.path.startsWith("/") || !Array.isArray(item.parameters) || typeof item.body !== "boolean" || typeof item.bodyRequired !== "boolean") return undefined;
  try { const origin = new URL(item.origin); if (origin.origin !== item.origin || (origin.protocol !== "https:" && origin.protocol !== "http:")) return undefined; } catch { return undefined; }
  const parameters = item.parameters.map((raw) => { const parameter = record(raw); return typeof parameter?.name === "string" && validKey(parameter.name) && (parameter.location === "path" || parameter.location === "query" || parameter.location === "header") && typeof parameter.required === "boolean" ? { name: parameter.name, location: parameter.location, required: parameter.required } as const : undefined; });
  if (parameters.some((entry) => entry === undefined)) return undefined;
  return { schema: "CustomManifestDeliveryRecipeV1", operationKey, origin: item.origin, method: item.method as Method, path: item.path, parameters: parameters as Recipe["parameters"], body: item.body, bodyRequired: item.bodyRequired };
};

const compile = (manifest: Record<string, unknown>): { readonly label: string; readonly version: string; readonly operations: readonly Operation[] } | undefined => {
  if (manifest.schema !== "EnclavisCustomManifestV1") return undefined;
  const origin = text(manifest.origin); const rawOperations = manifest.operations;
  if (origin === undefined || !Array.isArray(rawOperations) || rawOperations.length === 0 || rawOperations.length > maximumOperations) return undefined;
  try { const parsed = new URL(origin); if (parsed.origin !== origin || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return undefined; } catch { return undefined; }
  const operations = rawOperations.map((raw): Operation | undefined => {
    const item = record(raw); const key = text(item?.key); const method = text(item?.method)?.toUpperCase(); const path = text(item?.path);
    if (key === undefined || !validKey(key) || path === undefined || !path.startsWith("/") || path.startsWith("//") || method === undefined || !methods.has(method)) return undefined;
    const parameters = Array.isArray(item?.parameters) ? item.parameters.map(manifestParameter) : [];
    if (parameters.some((parameter) => parameter === undefined) || new Set(parameters.map((parameter) => parameter?.name)).size !== parameters.length) return undefined;
    const body = record(item?.requestBody); const bodyEnabled = body !== undefined;
    const properties: Record<string, unknown> = {}; const required: string[] = [];
    for (const parameter of parameters as Parameter[]) { properties[parameter.name] = parameter.schema; if (parameter.required) required.push(parameter.name); }
    if (bodyEnabled) { properties.body = record(body?.schema) ?? { type: "object" }; if (body?.required === true) required.push("body"); }
    return { key, method: method as Method, path, origin, label: text(item?.label) ?? key, description: text(item?.description) ?? "", parameters: parameters as Parameter[], body: bodyEnabled, bodyRequired: body?.required === true, schema: JSON.stringify({ type: "object", properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false }) };
  });
  if (operations.some((operation) => operation === undefined) || new Set(operations.map((operation) => operation?.key)).size !== operations.length) return undefined;
  return { label: text(manifest.title) ?? "Custom integration", version: text(manifest.version) ?? "1", operations: operations as Operation[] };
};

const sourceManifest = async (source: string): Promise<Record<string, unknown> | undefined> => {
  try { const answer = await sendOutbound({ url: source, method: "GET", headers: { accept: "application/json" }, timeoutMs: 15_000, overallTimeoutMs: 15_000, maximumBytes: maximumManifestBytes }); return answer.status >= 200 && answer.status <= 299 ? parse(answer.body) : undefined; } catch { return undefined; }
};

export const createCustomManifestProtocolAdapter = (): ProtocolAdapter => ({
  discoverTools: async (source) => {
    const manifest = await sourceManifest(source); const compiled = manifest === undefined ? undefined : compile(manifest);
    if (compiled === undefined) return undefined;
    const serverLabel = compiled.label.slice(0, 128); const protocolVersion = compiled.version.slice(0, 128);
    // Every operation shares the one origin the manifest names.
    const route = await listedServerRoute(source, compiled.operations[0]!.origin);
    if ("refusal" in route) return { serverLabel, protocolVersion, tools: [], refusal: serverRefused(compiled.operations[0]!.origin, route.refusal) };
    return { serverLabel, protocolVersion, tools: compiled.operations.map((operation) => ({ operationKey: operation.key, label: operation.label.slice(0, 128), description: operation.description.slice(0, 2048), inputSchema: operation.schema, deliveryRecipe: recipeFor(operation) })) };
  },
  callTool: async (source, secret, operationKey, deliveryRecipe, input, budgetMs, _audience, context) => {
    const operation = recipe(deliveryRecipe, operationKey);
    if (operation === undefined) return { outcome: "refused", message: "This custom-manifest catalogue entry has no valid durable delivery recipe; reconnect the source." };
    let route: Route;
    try { route = serverRoute(source, operation.origin); } catch { return { outcome: "refused", message: "The custom-manifest operation could not form a safe request URL." }; }
    // A recipe stored by an older build is checked again, not trusted.
    if ("refusal" in route) return { outcome: "refused", message: serverRefused(operation.origin, route.refusal) };
    if (secret !== undefined && (!mayCarryCredential(operation.origin) || new URL(operation.origin).origin !== new URL(source).origin)) return { outcome: "refused", message: "This custom-manifest operation cannot carry the owner's credential safely." };
    if (Object.keys(input).some((name) => name !== "body" && !operation.parameters.some((parameter) => parameter.name === name))) return { outcome: "refused", message: "The custom-manifest operation received an undeclared argument." };
    let target: URL;
    try {
      let path = operation.path;
      for (const parameter of operation.parameters.filter((item) => item.location === "path")) { const value = input[parameter.name]; if (value === undefined && parameter.required) return { outcome: "refused", message: `The custom-manifest operation requires path field ${parameter.name}.` }; if (value !== undefined) path = path.replace(`{${parameter.name}}`, encodeURIComponent(String(value))); }
      if (/\{[^}]+\}/.test(path)) return { outcome: "refused", message: "The custom-manifest operation has an unresolved path field." };
      target = new URL(`${operation.origin}${path}`);
      if (target.origin !== operation.origin) return { outcome: "refused", message: "The custom-manifest operation escaped its declared origin." };
      for (const parameter of operation.parameters.filter((item) => item.location === "query")) { const value = input[parameter.name]; if (value === undefined && parameter.required) return { outcome: "refused", message: `The custom-manifest operation requires query field ${parameter.name}.` }; if (value !== undefined) target.searchParams.set(parameter.name, String(value)); }
    } catch { return { outcome: "refused", message: "The custom-manifest operation could not form a safe request URL." }; }
    const headers: Record<string, string> = { accept: "application/json", ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) };
    for (const parameter of operation.parameters.filter((item) => item.location === "header")) { const value = input[parameter.name]; if (value === undefined && parameter.required) return { outcome: "refused", message: `The custom-manifest operation requires header field ${parameter.name}.` }; if (value !== undefined) headers[parameter.name] = String(value); }
    const body = operation.body && input.body !== undefined ? JSON.stringify(input.body) : undefined;
    if (operation.bodyRequired && body === undefined) return { outcome: "refused", message: "The custom-manifest operation requires a JSON body." };
    if (body !== undefined) headers["content-type"] = "application/json";
    try {
      const answer = await sendOutbound({ withdrawn: context?.withdrawn, url: target.toString(), method: operation.method, headers, body, timeoutMs: Math.max(1, Math.min(60_000, budgetMs ?? 60_000)), overallTimeoutMs: Math.max(1, Math.min(60_000, budgetMs ?? 60_000)), maximumBytes: 1024 * 1024, ...route });
      if (answer.status < 200 || answer.status > 299) return { outcome: "refused", message: `The custom-manifest service returned HTTP ${answer.status}.` };
      const result = parse(answer.body);
      return result === undefined ? { outcome: "refused", message: "The custom-manifest service did not return a JSON object." } : { outcome: "answered", result };
    } catch (error) {
      if (operation.method !== "GET" && error instanceof OutboundTransportError && error.dispatch === "possibly_sent") return { outcome: "uncertain", message: "The custom-manifest change lost its answer." };
      const refused = addressRefusal(error);
      return refused === undefined ? { outcome: "unreachable", message: "The custom-manifest service did not answer." } : { outcome: "refused", message: serverRefused(operation.origin, refused) };
    }
  },
});
