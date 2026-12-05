/* The owner's rules for one model connection's upstream calls: extra headers and body field rules.
   Headers that carry a credential, name the host or frame the request are Connect's alone, so a
   rule may not name them, and Connect's own headers are written after a rule's in any case. */
import type { ModelConnectionRulesV1, ModelConnectionRulesViewV1 } from "../../contracts/types.js";

type JsonObject = Record<string, unknown>;
type PayloadRule = NonNullable<ModelConnectionRulesV1["payload"]>[number];
type ErrorRule = NonNullable<ModelConnectionRulesV1["errors"]>[number];
/** A rule reads success and client error answers; server errors and limits already move a call on. */
const ruledStatus = (status: unknown): boolean => Number.isSafeInteger(status) && (status as number) >= 200 && (status as number) <= 499;

const maximumRulesBytes = 65_536;
const headerName = /^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/;
const refusedHeaders = new Set([
  "host", "authorization", "proxy-authorization", "cookie", "x-api-key", "x-goog-api-key", "content-length", "content-type",
  "accept", "accept-encoding", "transfer-encoding", "connection", "upgrade", "te", "trailer", "keep-alive", "expect", "forwarded", "via",
]);
const fieldPath = /^[A-Za-z0-9_-]{1,128}(\.[A-Za-z0-9_-]{1,128}){0,15}$/;
const refusedSegments = new Set(["__proto__", "constructor", "prototype"]);
/** The upstream name and whether to stream are Connect's to set, so a rule may not move them. */
const ownedRoots = new Set(["model", "stream"]);

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const goodPath = (path: unknown): path is string =>
  typeof path === "string" && fieldPath.test(path) && !ownedRoots.has(path.split(".")[0]) && !path.split(".").some((segment) => refusedSegments.has(segment));
const goodFields = (fields: unknown): fields is JsonObject => isObject(fields) && Object.keys(fields).length > 0 && Object.keys(fields).every(goodPath);

/** The rules an edit asks for, checked, with a null header value standing for the saved one. Undefined when any part is refused. */
export const checkedConnectionRules = (value: unknown, saved: ModelConnectionRulesV1 | undefined): ModelConnectionRulesV1 | undefined => {
  if (!isObject(value) || Object.keys(value).some((key) => !["headers", "payload", "errors", "quotaFallbackModel", "concurrency"].includes(key))) return undefined;
  let headers: Record<string, string> | undefined;
  if (value.headers !== undefined) {
    if (!isObject(value.headers)) return undefined;
    headers = {};
    for (const [name, given] of Object.entries(value.headers)) {
      const lower = name.toLowerCase();
      const kept = given === null ? saved?.headers?.[lower] : given;
      if (!headerName.test(lower) || refusedHeaders.has(lower) || lower.startsWith("sec-") || lower.startsWith("proxy-") || lower in headers) return undefined;
      if (typeof kept !== "string" || kept.length > 4096 || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(kept)) return undefined;
      headers[lower] = kept;
    }
  }
  let payload: PayloadRule[] | undefined;
  if (value.payload !== undefined) {
    if (!Array.isArray(value.payload)) return undefined;
    payload = [];
    for (const rule of value.payload as unknown[]) {
      if (!isObject(rule) || Object.keys(rule).some((key) => !["models", "default", "override", "filter"].includes(key))) return undefined;
      const { models, default: defaults, override, filter } = rule;
      if (!Array.isArray(models) || models.length === 0 || !models.every((model) => typeof model === "string" && model.length >= 1 && model.length <= 256 && !/[\u0000-\u001f\u007f]/.test(model))) return undefined;
      if (defaults !== undefined && !goodFields(defaults) || override !== undefined && !goodFields(override)) return undefined;
      if (filter !== undefined && (!Array.isArray(filter) || filter.length === 0 || !filter.every(goodPath))) return undefined;
      if (defaults === undefined && override === undefined && filter === undefined) return undefined;
      payload.push({ models: models as string[], ...(defaults === undefined ? {} : { default: defaults }), ...(override === undefined ? {} : { override }), ...(filter === undefined ? {} : { filter: filter as string[] }) });
    }
  }
  let errors: ErrorRule[] | undefined;
  if (value.errors !== undefined) {
    if (!Array.isArray(value.errors)) return undefined;
    errors = [];
    for (const rule of value.errors as unknown[]) {
      if (!isObject(rule) || Object.keys(rule).some((key) => !["statuses", "match", "treatAs"].includes(key))) return undefined;
      const { statuses, match, treatAs } = rule;
      if (typeof match !== "string" || match.length === 0 || match.length > 512 || /[\u0000-\u001f\u007f]/.test(match) || treatAs !== "retry" && treatAs !== "quota") return undefined;
      if (statuses !== undefined && (!Array.isArray(statuses) || statuses.length === 0 || new Set(statuses).size !== statuses.length || !statuses.every(ruledStatus))) return undefined;
      errors.push({ match, treatAs, ...(statuses === undefined ? {} : { statuses: statuses as number[] }) });
    }
  }
  const fallback = value.quotaFallbackModel;
  if (fallback !== undefined && (typeof fallback !== "string" || fallback.length === 0 || fallback.length > 256 || /[\u0000-\u001f\u007f]/.test(fallback))) return undefined;
  const concurrency = value.concurrency;
  if (concurrency !== undefined && (!isObject(concurrency) || Object.keys(concurrency).some((key) => key !== "limit" && key !== "waitSeconds")
    || !Number.isSafeInteger(concurrency.limit) || (concurrency.limit as number) < 1
    || !Number.isSafeInteger(concurrency.waitSeconds) || (concurrency.waitSeconds as number) < 0 || (concurrency.waitSeconds as number) > 3600)) return undefined;
  const rules: ModelConnectionRulesV1 = {
    ...(headers === undefined || Object.keys(headers).length === 0 ? {} : { headers }),
    ...(payload === undefined || payload.length === 0 ? {} : { payload }),
    ...(errors === undefined || errors.length === 0 ? {} : { errors }),
    ...(fallback === undefined ? {} : { quotaFallbackModel: fallback }),
    ...(concurrency === undefined ? {} : { concurrency: { limit: concurrency.limit as number, waitSeconds: concurrency.waitSeconds as number } }),
  };
  const size = Buffer.byteLength(JSON.stringify(rules));
  return Object.keys(rules).length === 0 || size > maximumRulesBytes ? undefined : rules;
};

/** The rules as a screen or plan may show them: header names, never values. */
export const connectionRulesView = ({ headers, ...rest }: ModelConnectionRulesV1): ModelConnectionRulesViewV1 => ({ ...rest, ...(headers === undefined ? {} : { headerNames: Object.keys(headers) }) });

/** The rule headers a call carries. Every saved value is a string; a null stands only in an edit. */
export const connectionRuleHeaders = (rules: ModelConnectionRulesV1 | undefined): Readonly<Record<string, string>> => (rules?.headers ?? {}) as Readonly<Record<string, string>>;

const matches = (pattern: string, model: string): boolean =>
  new RegExp(`^${pattern.split("*").map((part) => part.replace(/[\\^$.|?+()[\]{}]/g, "\\$&")).join(".*")}$`, "s").test(model);

const parentOf = (body: JsonObject, path: string, create: boolean): [JsonObject, string] | undefined => {
  const segments = path.split(".");
  let at = body;
  for (const segment of segments.slice(0, -1)) {
    if (at[segment] === undefined && create) at[segment] = {};
    const next = at[segment];
    if (!isObject(next)) return undefined;
    at = next;
  }
  return [at, segments[segments.length - 1]];
};

/**
 * The body with each matching rule applied, in order: defaults fill what is missing, overrides set,
 * filters remove. The model is the upstream name in the body, or in the path for Gemini's own form.
 * A body that is not a JSON object, or names no model, goes as it came.
 */
export const ruledBody = (rules: ModelConnectionRulesV1 | undefined, body: string, path: string): string => {
  if (rules?.payload === undefined) return body;
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return body; }
  if (!isObject(parsed)) return body;
  const model = typeof parsed.model === "string" ? parsed.model : /\/models\/([^/:]+)/.exec(path)?.[1];
  if (model === undefined) return body;
  let changed = false;
  for (const rule of rules.payload) {
    if (!rule.models.some((pattern) => matches(pattern, model))) continue;
    for (const [field, value] of Object.entries(rule.default ?? {})) {
      const place = parentOf(parsed, field, true);
      if (place !== undefined && place[0][place[1]] === undefined) { place[0][place[1]] = value; changed = true; }
    }
    for (const [field, value] of Object.entries(rule.override ?? {})) {
      const place = parentOf(parsed, field, true);
      if (place !== undefined) { place[0][place[1]] = value; changed = true; }
    }
    for (const field of rule.filter ?? []) {
      const place = parentOf(parsed, field, false);
      if (place !== undefined && Object.hasOwn(place[0], place[1])) { delete place[0][place[1]]; changed = true; }
    }
  }
  return changed ? JSON.stringify(parsed) : body;
};

/**
 * The answer an owner's error rule turns an upstream answer into: a 429 in Connect's words, coded so
 * the hold reads it as the rule says. Undefined when no rule matches. The first matching rule wins.
 */
export const ruledFailure = (rules: ModelConnectionRulesV1 | undefined, status: number, body: string): string | undefined => {
  if (rules?.errors === undefined) return undefined;
  const text = body.toLowerCase();
  const rule = rules.errors.find((each) => (each.statuses?.includes(status) ?? (status >= 200 && status <= 299 || status >= 400 && status <= 499)) && text.includes(each.match.toLowerCase()));
  if (rule === undefined) return undefined;
  const code = rule.treatAs === "quota" ? "insufficient_quota" : "rate_limit_exceeded";
  const message = rule.treatAs === "quota"
    ? "The provider's answer matched your rule for running out of quota, so Connect holds this connection and tries the next one."
    : "The provider's answer matched your rule for a failure worth trying again, so Connect holds this model and tries the next one.";
  return JSON.stringify({ error: { type: code, code, message } });
};
