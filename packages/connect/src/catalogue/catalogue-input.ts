/** What an agent hands the local catalogue, checked before the catalogue acts on it. */
import { createHash, timingSafeEqual } from "node:crypto";
import * as AjvModule from "ajv/dist/2020.js";
import * as FormatsModule from "ajv-formats";
import type { ResourceAddressV1, SearchQueryV1 } from "../contracts/types.js";

interface SearchCursorV1 {
  readonly schema: "SearchCursorV1";
  readonly revision: number;
  readonly text: string;
  readonly resourceKind: SearchQueryV1["resourceKind"];
  readonly sourceLabel?: string;
  readonly offset: number;
}
export type MutableSearchQueryV1 = { -readonly [Key in keyof SearchQueryV1]: SearchQueryV1[Key] };

export const cursorPayload = (value: SearchCursorV1): string => Buffer.from(JSON.stringify(value)).toString("base64url");
export const cursorSignature = (key: Buffer, payload: string): Buffer => createHash("sha256").update(key).update(payload).digest();

export const parseCursor = (value: string, key: Buffer): SearchCursorV1 | undefined => {
  const [payload, received] = value.split(".");
  if (payload === undefined || received === undefined || value.split(".").length !== 2) return undefined;
  let signature: Buffer;
  let decoded: unknown;
  try {
    signature = Buffer.from(received, "base64url");
    decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
  } catch { return undefined; }
  const expected = cursorSignature(key, payload);
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected) || typeof decoded !== "object" || decoded === null) return undefined;
  const candidate = decoded as Partial<SearchCursorV1>;
  const revision = candidate.revision;
  const offset = candidate.offset;
  if (candidate.schema !== "SearchCursorV1" || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || typeof candidate.text !== "string" || (candidate.resourceKind !== undefined && candidate.resourceKind !== "model" && candidate.resourceKind !== "tool") || (candidate.sourceLabel !== undefined && typeof candidate.sourceLabel !== "string") || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return undefined;
  return candidate as SearchCursorV1;
};

export const parsedSchema = (value: string): Readonly<Record<string, unknown>> => {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

type InputValidator = ((input: unknown) => boolean) & { errors?: readonly { readonly instancePath: string; readonly message?: string; readonly params?: Readonly<Record<string, unknown>> }[] | null };
const inputValidators = new Map<string, InputValidator>();
const maximumCachedValidators = 128;
const ajvConstructor = AjvModule.default as unknown as new (options: { allErrors: boolean; strict: boolean }) => { compile(value: Readonly<Record<string, unknown>>): InputValidator };
const ajv = new ajvConstructor({ allErrors: false, strict: false });
(FormatsModule.default as unknown as (value: unknown) => void)(ajv);

const conductorInputAjv = new ajvConstructor({ allErrors: false, strict: false });
const conductorSearchQueryValidator = conductorInputAjv.compile({
  type: "object",
  properties: {
    text: { type: "string" },
    resourceKind: { enum: ["model", "tool"] },
    sourceLabel: { type: "string" },
    cursor: { type: "string" },
  },
});
const conductorResourceAddressValidator = conductorInputAjv.compile({
  type: "object",
  required: ["schema", "authorityId", "connectionId", "connectionGeneration", "resourceKind", "operationKey"],
  properties: {
    schema: { const: "ResourceAddressV1" },
    authorityId: { enum: ["local", "enclavis"] },
    connectionId: { type: "string", minLength: 1 },
    connectionGeneration: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    resourceKind: { enum: ["model", "tool"] },
    operationKey: { type: "string", minLength: 1 },
  },
});
export const decodeConductorSearchQuery = (record: Readonly<Record<string, unknown>> | undefined): SearchQueryV1 | undefined => {
  if (record === undefined) return undefined;
  /* As at the MCP search tool, a program's empty or null filter means no filter. */
  const canonical = Object.fromEntries(Object.entries(record).filter(([, value]) => value !== "" && value !== null));
  if (!conductorSearchQueryValidator(canonical)) return undefined;
  const query: MutableSearchQueryV1 = {};
  if (canonical.text !== undefined) query.text = String(canonical.text);
  if (canonical.resourceKind === "model" || canonical.resourceKind === "tool") query.resourceKind = canonical.resourceKind;
  if (canonical.sourceLabel !== undefined) query.sourceLabel = String(canonical.sourceLabel);
  if (canonical.cursor !== undefined) query.cursor = String(canonical.cursor);
  return query;
};
export const decodeConductorResourceAddress = (record: Readonly<Record<string, unknown>> | undefined): ResourceAddressV1 | undefined => {
  if (record === undefined) return undefined;
  const canonical = { ...record };
  if (!conductorResourceAddressValidator(canonical)) return undefined;
  return {
    schema: "ResourceAddressV1",
    authorityId: canonical.authorityId === "local" ? "local" : "enclavis",
    connectionId: String(canonical.connectionId),
    connectionGeneration: Number(canonical.connectionGeneration),
    resourceKind: canonical.resourceKind === "model" ? "model" : "tool",
    operationKey: String(canonical.operationKey),
  };
};

export const prepareInput = (input: Readonly<Record<string, unknown>>, schema: string): string | undefined => {
  try {
    const contract = parsedSchema(schema);
    if (contract.type !== "object") return "the tool input schema is not an object schema";
    const key = createHash("sha256").update(schema).digest("hex");
    const cached = inputValidators.get(key);
    const validate = cached ?? ajv.compile(contract);
    if (cached !== undefined) inputValidators.delete(key);
    inputValidators.set(key, validate);
    while (inputValidators.size > maximumCachedValidators) inputValidators.delete(inputValidators.keys().next().value as string);
    if (validate(input)) return undefined;
    // Name where the input went wrong and the keys the tool expects, from the schema only, never echoing a value.
    const error = validate.errors?.[0];
    const where = error === undefined ? "" : `${error.instancePath === "" ? "the input" : error.instancePath}${typeof error.params?.missingProperty === "string" ? ` needs ${error.params.missingProperty}` : typeof error.params?.additionalProperty === "string" ? ` does not take ${error.params.additionalProperty}` : ` ${error.message ?? "is not valid"}`}`;
    const properties = typeof contract.properties === "object" && contract.properties !== null ? Object.keys(contract.properties).slice(0, 40) : [];
    const required = Array.isArray(contract.required) ? contract.required.filter((key): key is string => typeof key === "string") : [];
    return ["the tool input does not match the declared schema", where, properties.length === 0 ? "" : `expected keys: ${properties.map((key) => required.includes(key) ? `${key} (required)` : key).join(", ")}`].filter(Boolean).join("; ").slice(0, 1000);
  } catch { return "the tool input schema could not be validated"; }
};
