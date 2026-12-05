import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

import { OAUTH_SUBSCRIPTIONS } from "../../contracts/oauth-subscriptions.js";
import { sendOutbound } from "./http-request.js";

/**
 * Antigravity's Cloud Code calls, as its own client makes them: one Google sign in, a Cloud Code project found or
 * made for it, and Gemini bodies sent inside an envelope that names the model and project and answered inside
 * `response`. Read from router-for-me/CLIProxyAPI and NoeFabris/opencode-antigravity-auth.
 */
const plan = OAUTH_SUBSCRIPTIONS.antigravity;

/** Google's own words for a refused call: error.message, else error.status. */
export const googleWords = (body: string): string | undefined => {
  try {
    const error = (JSON.parse(body) as { error?: { message?: unknown; status?: unknown } }).error;
    const said = typeof error?.message === "string" && error.message.trim() !== "" ? error.message : typeof error?.status === "string" ? error.status : undefined;
    return said?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
  } catch { return undefined; }
};

const cloudCode = async (method: "GET" | "POST", path: string, accessToken: string, body: unknown, proxy: string | undefined): Promise<Record<string, unknown>> => {
  const response = await sendOutbound({
    url: `${plan.modelEndpoint}${path}`,
    method,
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json", ...plan.headers, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    timeoutMs: 15_000,
    overallTimeoutMs: 30_000,
    maximumBytes: 256 * 1024,
    ...(proxy === undefined ? {} : { proxy }),
  });
  if (response.status < 200 || response.status >= 300) {
    const said = googleWords(response.body);
    throw new Error(said === undefined ? `Antigravity refused to set up the Cloud Code project (HTTP ${response.status}).` : `Antigravity said ${said.replace(/[.!]?$/, ".")}`);
  }
  try { const parsed: unknown = JSON.parse(response.body); if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>; } catch { /* below */ }
  throw new Error("Antigravity did not answer in a form Connect reads.");
};

const projectIn = (payload: unknown): string | undefined => {
  if (typeof payload !== "object" || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  for (const key of ["cloudaicompanionProject", "cloudaicompanion_project", "projectId", "project"]) {
    const value = record[key];
    const id = typeof value === "string" ? value : typeof value === "object" && value !== null ? (value as { id?: unknown }).id : undefined;
    if (typeof id === "string" && /^[A-Za-z0-9._:-]{1,512}$/.test(id.trim())) return id.trim();
  }
  return undefined;
};

/** loadCodeAssist names the Cloud Code project; an account without one is onboarded once and its operation read until done. */
export const discoverAntigravityProject = async (accessToken: string, proxy?: string): Promise<string> => {
  const loaded = await cloudCode("POST", "/v1internal:loadCodeAssist", accessToken, { metadata: { ideType: "ANTIGRAVITY" }, mode: "FULL_ELIGIBILITY_CHECK" }, proxy);
  const found = projectIn(loaded);
  if (found !== undefined) return found;
  const tiers = Array.isArray(loaded.allowedTiers) ? loaded.allowedTiers as { id?: unknown; isDefault?: unknown }[] : [];
  const current = typeof loaded.currentTier === "object" && loaded.currentTier !== null ? (loaded.currentTier as { id?: unknown }).id : undefined;
  const tier = [tiers.find((entry) => entry?.isDefault === true)?.id, current].find((id): id is string => typeof id === "string" && id !== "") ?? "free-tier";
  const started = Date.now();
  let operation = await cloudCode("POST", "/v1internal:onboardUser", accessToken, { tierId: tier, metadata: { ideType: "ANTIGRAVITY" } }, proxy);
  for (let attempt = 0; operation.done !== true; attempt += 1) {
    const name = typeof operation.name === "string" ? operation.name.replace(/^\//, "").replace(/^v1internal\//, "") : "";
    if (name === "" || name.length > 512 || /:\/\/|[?#\\@%\s]/.test(name)) throw new Error("Antigravity did not say how to follow the project set up.");
    if (attempt >= 30 || Date.now() - started > 30_000) throw new Error("Antigravity did not finish setting up the Cloud Code project in time. Sign in again in a moment.");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    operation = await cloudCode("GET", `/v1internal/${name}`, accessToken, undefined, proxy);
  }
  const project = projectIn(operation.response);
  if (project === undefined) throw new Error("Antigravity finished setting up but named no Cloud Code project.");
  return project;
};

/** The plan's models in a fetchAvailableModels answer, without those it marks disabled. */
export const antigravityModels = (body: string): readonly string[] | undefined => {
  try {
    const models = (JSON.parse(body) as { models?: unknown }).models;
    if (typeof models !== "object" || models === null || Array.isArray(models)) return undefined;
    return Object.entries(models as Record<string, { disabled?: unknown } | null>).filter(([id, model]) => /^[A-Za-z0-9._-]{1,256}$/.test(id) && model?.disabled !== true).map(([id]) => id);
  } catch { return undefined; }
};

/** The strongest branch of a union, as CLIProxyAPI picks it: an object, then an array, then any other type, before null. */
const strongest = (branches: readonly unknown[]): Record<string, unknown> => {
  const score = (branch: Record<string, unknown>): number => branch.type === "object" || "properties" in branch ? 3 : branch.type === "array" || "items" in branch ? 2 : branch.type !== undefined && branch.type !== "null" ? 1 : 0;
  const objects = branches.filter((branch): branch is Record<string, unknown> => typeof branch === "object" && branch !== null && !Array.isArray(branch));
  return objects.reduce<Record<string, unknown> | undefined>((best, branch) => best === undefined || score(branch) > score(best) ? branch : best, undefined) ?? {};
};
const instanceData = new Set(["enum", "const", "default", "examples", "example"]);
const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions"]);
/** A tool schema with every union of two or more shapes cut to its strongest branch, which Cloud Code's Claude takes as valid. */
const oneShape = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(oneShape);
  if (typeof node !== "object" || node === null) return node;
  const record = Object.fromEntries(Object.entries(node).map(([key, value]) => [key,
    instanceData.has(key) ? value
      : schemaMaps.has(key) && typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, oneShape(schema)]))
        : oneShape(value)]));
  for (const key of ["anyOf", "oneOf"]) {
    const branches = record[key];
    if (!Array.isArray(branches) || branches.filter((branch) => (branch as { type?: unknown } | null)?.type !== "null").length < 2) continue;
    const { [key]: _union, ...rest } = record;
    return oneShape({ ...strongest(branches), ...rest });
  }
  return record;
};
/** The argument Cloud Code's Claude needs on a tool that takes none, and drops from its calls again (CLIProxyAPI, addEmptySchemaPlaceholder). */
const placeholder = "reason";

/**
 * Claude through Cloud Code checks each tool call against its schema, as Antigravity's own client asks (CLIProxyAPI and
 * opencode-antigravity-auth, VALIDATED): a schema with no union of several shapes and at least one argument. Returns the
 * tools given the placeholder argument.
 */
const claudeTools = (request: Record<string, unknown>): ReadonlySet<string> => {
  const padded = new Set<string>();
  const declarations = (Array.isArray(request.tools) ? request.tools : []).flatMap((tool) => Array.isArray((tool as { functionDeclarations?: unknown } | null)?.functionDeclarations) ? (tool as { functionDeclarations: Record<string, unknown>[] }).functionDeclarations : []);
  for (const declaration of declarations) {
    const key = "parameters" in declaration && !("parametersJsonSchema" in declaration) ? "parameters" : "parametersJsonSchema";
    const schema = oneShape(declaration[key] ?? { type: "object" }) as Record<string, unknown>;
    const properties = schema.properties;
    if (typeof properties !== "object" || properties === null || Object.keys(properties).length === 0) {
      declaration[key] = { ...schema, type: "object", properties: { [placeholder]: { type: "string", description: "Brief explanation of why you are calling this tool" } }, required: [placeholder] };
      if (typeof declaration.name === "string") padded.add(declaration.name);
    } else declaration[key] = schema;
  }
  const toolConfig = typeof request.toolConfig === "object" && request.toolConfig !== null ? request.toolConfig as Record<string, unknown> : {};
  const calling = typeof toolConfig.functionCallingConfig === "object" && toolConfig.functionCallingConfig !== null ? toolConfig.functionCallingConfig as Record<string, unknown> : {};
  if (declarations.length > 0 && calling.mode !== "NONE") request.toolConfig = { ...toolConfig, functionCallingConfig: { ...calling, mode: "VALIDATED" } };
  return padded;
};

/**
 * A Gemini generate call, in the envelope Cloud Code reads, with the Claude tools given the placeholder argument.
 * Count tokens has no Cloud Code form, so it is undefined.
 */
export const antigravityCall = (path: string, body: string, project: string, sessionId: string | undefined): { readonly path: string; readonly body: string; readonly padded: ReadonlySet<string> } | undefined => {
  const named = /^\/models\/([^/:]+):(generateContent|streamGenerateContent)$/.exec(path);
  if (named === null) return undefined;
  const model = decodeURIComponent(named[1]);
  const request = JSON.parse(body) as Record<string, unknown>;
  const generation = request.generationConfig;
  const claude = /claude/i.test(model);
  // Cloud Code sets the answer length for each model itself, as Antigravity's own client leaves it unsent.
  if (!claude && typeof generation === "object" && generation !== null) delete (generation as Record<string, unknown>).maxOutputTokens;
  const padded = claude ? claudeTools(request) : new Set<string>();
  request.sessionId = sessionId ?? randomUUID();
  const requestType = /image/i.test(model) ? "image_gen" : "agent";
  return { path: `/v1internal:${named[2]}`, body: JSON.stringify({ model, userAgent: "antigravity", requestType, project, requestId: `${requestType}/${randomUUID()}`, request }), padded };
};

/** The Gemini answer inside a Cloud Code one, without the placeholder argument on calls to the padded tools. */
const answerInside = (envelope: string, padded: ReadonlySet<string>): string | undefined => {
  try {
    const response = (JSON.parse(envelope) as { response?: unknown }).response;
    if (typeof response !== "object" || response === null) return undefined;
    for (const candidate of Array.isArray((response as { candidates?: unknown }).candidates) ? (response as { candidates: unknown[] }).candidates : []) {
      const parts = (candidate as { content?: { parts?: unknown } } | null)?.content?.parts;
      for (const part of Array.isArray(parts) ? parts : []) {
        const call = (part as { functionCall?: { name?: unknown; args?: unknown } } | null)?.functionCall;
        if (typeof call?.name === "string" && padded.has(call.name) && typeof call.args === "object" && call.args !== null) delete (call.args as Record<string, unknown>)[placeholder];
      }
    }
    return JSON.stringify(response);
  } catch { return undefined; }
};

/** A whole Cloud Code answer, as the Gemini answer inside it. */
export const unwrapAntigravityWhole = (body: string, padded: ReadonlySet<string> = new Set()): string => answerInside(body, padded) ?? body;

/** Each streamed `data:` event, as the Gemini event inside it. ponytail: a last line with no newline is held back; Cloud Code ends every event with one. */
export const createAntigravityUnwrap = (padded: ReadonlySet<string> = new Set()): ((bytes: Buffer) => Buffer) => {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  return (bytes) => {
    pending += decoder.write(bytes);
    const end = pending.lastIndexOf("\n");
    if (end < 0) return Buffer.alloc(0);
    const lines = pending.slice(0, end + 1).split("\n");
    pending = pending.slice(end + 1);
    return Buffer.from(lines.map((line) => line.startsWith("data:") ? `data: ${unwrapAntigravityWhole(line.slice(5).trim(), padded)}` : line).join("\n"), "utf8");
  };
};
